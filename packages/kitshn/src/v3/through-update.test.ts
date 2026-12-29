// A deploy that loses an answer because kitshn updates itself. `kitshn` here keeps its answers by request ID, as the
// kernel does, so each test counts what really happened.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { opClient } from "./client.ts";
import { fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";
import { AWAY_MS, throughUpdate } from "./through-update.ts";

const PAGE = "<html><title>Web server is down</title>key=s3cret</html>";
const html = (status: number): Reply => ({ json: PAGE, status, headers: { "content-type": "text/html" } });
const busy: Reply = {
  json: "kitshn starts again, perhaps for an update.",
  status: 503,
  headers: { "content-type": "text/plain", "retry-after": "5" },
};
const dropped: Reply = { json: null, drop: true };
const nameOf = (call: Recorded) => call.path.replace("/op/", "");

let dir: string;
let server: FakeKitshn;
let err: string[];
let out: string[];
let waited: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-update-"));
  [err, out, waited] = [[], [], 0];
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server?.close();
});

const io = () => ({
  env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", GITHUB_REPOSITORY: "o/app" },
  cwd: dir,
  out: (line: string) => void out.push(line),
  err: (line: string) => void err.push(line),
  write: () => {},
  sleep: async (ms: number) => void (waited += ms),
});
/** The client of a command, below its approvals. */
const client = () =>
  throughUpdate({
    client: opClient(server.url, async () => ({
      "cf-access-client-id": "a",
      "cf-access-client-secret": "b",
    })),
    io: io(),
  }).client;

describe("one call", () => {
  it.each([
    ["HTTP 500", { json: "", status: 500, headers: { "content-type": "text/plain" } }],
    ["HTTP 503", busy],
    ["HTTP 520", html(520)],
    ["HTTP 526", html(526)],
    ["the connection broke", dropped],
  ])(
    "goes out again with the same request ID after %s, and says so without what the answer held",
    async (why, reply) => {
      let first = true;
      server = await fakeKitshn(() => {
        if (!first) return run({ state: "confirmed" });
        first = false;
        return reply;
      });
      expect(await client().call("release.activate", { cardId: "docs" })).toEqual({
        ok: true,
        data: { state: "confirmed" },
      });
      const ids = server.calls.map((call) => call.headers["x-kitshn-request-id"]);
      expect([ids.length, new Set(ids).size, waited]).toEqual([2, 1, 1000]);
      expect(err).toEqual([
        `kitshn: release.activate got no answer (${why}). kitshn may be updating itself. Waiting up to 60 seconds for it.`,
        "kitshn: kitshn answers again, so this goes on.",
      ]);
    },
  );

  it.each<[string, Reply]>([
    ["a refusal", refuse("The approved release changed.")],
    [
      "an op error with 500",
      { json: { ok: false, error: { code: "internal", message: "It failed." } }, status: 500 },
    ],
    ["a 403 of Access", { json: "no", status: 403, headers: { "content-type": "text/plain" } }],
    ["a 429", { json: "slow down", status: 429, headers: { "content-type": "text/plain" } }],
  ])("goes out once when kitshn answers with %s", async (_, reply) => {
    server = await fakeKitshn(() => reply);
    await client()
      .call("release.activate", {})
      .catch(() => {});
    expect([server.calls.length, waited, err]).toEqual([1, 0, []]);
  });

  const plain = { cardId: "app", command: ["run"] };
  it.each([
    ["ports.set", plain, "committed", true],
    ["service.apply", plain, "committed", true],
    // The deploy then sets the Actions up by itself or not, and only the answer says which.
    ["service.apply", { ...plain, actions: {} }, "committed", false],
    ["service.apply", plain, "unknown", false],
    ["exec.run", plain, "committed", false],
  ])("counts %s with %o as done after the receipt says %s: %s", async (name, input, outcome, done) => {
    let first = true;
    server = await fakeKitshn((call) => {
      if (nameOf(call) === "command.status")
        return first ? refuse("No receipt.", "not-found") : run({ op: name, outcome, result: null });
      if (!first) return refuse("It may already have run.");
      first = false;
      return dropped;
    });
    const answer = await client().call(name, input);
    expect(answer.ok).toBe(done);
    if (!done) expect(answer).toMatchObject({ error: { message: "It may already have run." } });
    expect(server.calls.filter((call) => nameOf(call) === name)).toHaveLength(2);
  });

  it("does not wait for an address where nothing ever answered", async () => {
    server = await fakeKitshn(() => run({}));
    const { url } = server;
    await server.close();
    server = { ...server, url };
    await expect(client().call("deploy.context", {})).rejects.toThrow();
    expect([waited, err]).toEqual([0, []]);
  });

  it("waits a minute for the whole command, not for each call, and holds nothing of a page in its error", async () => {
    server = await fakeKitshn(() => html(522));
    const { call } = client();
    const failed = await Promise.all(
      ["a.html", "b.html", "c.html"].map((path) =>
        call("release.upload", { path }, { body: new Blob(["x"]) }).catch((error: Error) => error.message),
      ),
    );
    // The time that the tries took counts too.
    expect(waited).toBeGreaterThan(AWAY_MS - 3000);
    expect(waited).toBeLessThanOrEqual(AWAY_MS);
    const whole = waited;
    for (const message of failed) {
      expect(message).toContain("release.upload got no answer from kitshn (HTTP 522)");
      expect(message).toContain("may still be updating");
      expect(message).toContain("run the same command again");
      expect(message).not.toContain("s3cret");
    }
    const before = server.calls.length;
    await expect(call("release.activate", {})).rejects.toThrow("got no answer");
    // One more try, and no more waiting.
    expect([server.calls.length, waited]).toEqual([before + 1, whole]);
  });
});

/** A kitshn with one Site, one Worker app and one new app. `cut` loses the answer of the first call of a step. */
async function kitshn(cut: {
  readonly step: string;
  readonly when: "before" | "after";
  readonly reply: Reply;
}) {
  const kept = new Map<string, Reply>();
  const did: Record<string, number> = {};
  let state = "staging";
  let cutting = true;
  const act = (call: Recorded): Reply => {
    const name = nameOf(call);
    const release = { revision: "rev-1", placeId: "place-edge" };
    switch (name) {
      case "deploy.context":
        return run({
          zone: "example.com",
          zones: ["example.com"],
          rooms: [],
          members: [],
          stores: {},
          plugins: {},
          trustedOwners: [],
        });
      case "subscriptions.list":
        return run({ subscriptions: [] });
      case "release.deploy":
        return run({ ...release, state });
      case "release.upload":
        return run({ path: (call.input as { path: string }).path });
      case "release.activate":
        if (state !== "confirmed") did[name] = (did[name] ?? 0) + 1;
        state = "confirmed";
        return run({ ...release, state });
      default: {
        did[name] = (did[name] ?? 0) + 1;
        if (name === "cf-app.deploy") return run({ script: "api", observedVersion: "v1" });
        return run({ cardId: "app-new" });
      }
    }
  };
  server = await fakeKitshn((call) => {
    const lose = cutting && nameOf(call) === cut.step;
    if (lose) cutting = false;
    if (lose && cut.when === "before") return cut.reply;
    const id = String(call.headers["x-kitshn-request-id"]);
    // The steps of a release keep no receipt.
    const reply = (!nameOf(call).startsWith("release.") && kept.get(id)) || act(call);
    kept.set(id, reply);
    return lose ? cut.reply : reply;
  });
  return did;
}
const write = (files: Record<string, string>) => {
  mkdirSync(join(dir, "dist"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
};
const recipe = (apps: string) =>
  `import { defineApps, site, cfApp } from "kitshn";\nexport default defineApps(${apps});\n`;

describe.each(["before", "after"] as const)("a deploy whose answer gets lost %s the work", (when) => {
  it.each(["deploy.context", "release.deploy", "release.upload", "release.activate", "subscriptions.list"])(
    "of a Site ends green, and goes live once: %s",
    async (step) => {
      write({
        "kitshn.recipe.ts": recipe(`{ docs: site({ card: "docs", output: "dist" }) }`),
        "dist/index.html": "hi",
      });
      const did = await kitshn({ step, when, reply: busy });
      expect(await runCli(["deploy"], io()), err.join("\n")).toBe(EXIT.ok);
      expect(did["release.activate"]).toBe(1);
      expect(err.join("\n")).toContain(`${step} got no answer`);
      expect(waited).toBe(1000);
    },
  );

  it.each(["deploy.ensure_card", "cf-app.deploy"])(
    "of a new Worker app does each step once: %s",
    async (step) => {
      write({
        "kitshn.recipe.ts": recipe(`{ api: cfApp({ main: "worker.js", compatibilityDate: "2026-01-01" }) }`),
        "worker.js": "export default {}",
      });
      const did = await kitshn({ step, when, reply: dropped });
      const env = { ...io().env, GITHUB_ACTIONS: "true" };
      expect(await runCli(["deploy"], { ...io(), env }), err.join("\n")).toBe(EXIT.ok);
      expect([did["deploy.ensure_card"], did["cf-app.deploy"]]).toEqual([1, 1]);
    },
  );
});
