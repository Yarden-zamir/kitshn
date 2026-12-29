// The real CLI deploys an edge Site against a fake kitshn whose answers take time.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { opClient, type OpClient, TransientHttpError } from "./client.ts";
import {
  UPLOAD_ATTEMPTS as SITE_UPLOAD_ATTEMPTS,
  UPLOAD_CONCURRENCY as SITE_UPLOAD_CONCURRENCY,
} from "@kitshn/core/publish";
import { uploadSiteFiles } from "./site-upload.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

let dir: string;
let server: FakeKitshn;
let err: string[];
let sleeps: number[];
/** Each event in order: an upload that starts or ends, and activation. */
let timeline: string[];
let inFlight: number;
let maxInFlight: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-site-upload-"));
  err = [];
  sleeps = [];
  timeline = [];
  inFlight = 0;
  maxInFlight = 0;
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server?.close();
});

const CONTEXT = {
  zone: "example.com",
  zones: ["example.com"],
  rooms: [],
  members: [{ id: "everyone", name: "everyone" }],
  stores: {},
  plugins: {},
  trustedOwners: ["7"],
};

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function site(count: number) {
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write(
    "kitshn.recipe.ts",
    `import { defineApps, site } from "kitshn";\nexport default defineApps({ docs: site({ card: "docs", output: "dist" }) });\n`,
  );
  const paths = Array.from({ length: count }, (_, index) => `assets/${String(index).padStart(3, "0")}.txt`);
  for (const path of paths) write(`dist/${path}`, `body of ${path}`);
  return paths;
}

const pathOf = (call: Recorded) => (call.input as { path: string }).path;
const uploads = () => server.calls.filter((call) => call.path === "/op/release.upload");
const attemptsOf = (path: string) => uploads().filter((call) => pathOf(call) === path).length;
const activated = () => server.calls.some((call) => call.path === "/op/release.activate");

/**
 * Deploys with `upload` answering each `release.upload` after simulated latency. The fake records how many uploads are
 * in flight at once and when each one ends relative to activation.
 */
async function deploy(upload: (call: Recorded, attempt: number) => Reply | Promise<Reply>) {
  const seen = new Map<string, number>();
  server = await fakeKitshn(async (call) => {
    if (call.path === "/op/release.deploy")
      return run({ revision: "rev-1", placeId: "place-edge", state: "staging" });
    if (call.path === "/op/release.activate") {
      timeline.push("activate");
      return run({ revision: "rev-1", placeId: "place-edge", state: "confirmed" });
    }
    if (call.path === "/op/release.upload") {
      const path = pathOf(call);
      const attempt = (seen.get(path) ?? 0) + 1;
      seen.set(path, attempt);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      timeline.push(`start ${path}`);
      try {
        await later(2 + (path.charCodeAt(path.length - 5) % 7));
        return await upload(call, attempt);
      } finally {
        inFlight--;
        timeline.push(`end ${path}`);
      }
    }
    if (call.path === "/op/subscriptions.list") return run({ subscriptions: [] });
    if (call.path === "/op/deploy.context") return run(CONTEXT);
    return run({ changeId: "c1" });
  });
  const code = await runCli(["deploy"], {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", GITHUB_REPOSITORY: "o/kitshn-v3" },
    cwd: dir,
    out: () => {},
    err: (line) => err.push(line),
    write: () => {},
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  // Every upload the CLI started had ended when it returned.
  expect(inFlight).toBe(0);
  return code;
}

const ok = (call: Recorded) => run({ path: pathOf(call) });
const unavailable: Reply = { json: "upstream", status: 502, headers: { "content-type": "text/plain" } };
const limited: Reply = { json: "slow down", status: 429, headers: { "content-type": "text/plain" } };
const internal: Reply = {
  json: { ok: false, error: { code: "internal", message: "The op failed inside kitshn." } },
  status: 500,
};
const dropped: Reply = { json: null, drop: true };

describe("edge Site upload", () => {
  it("does not retry a credential lookup failure", async () => {
    const paths = site(1);
    let calls = 0;
    const client = opClient("https://example.com", async () => {
      calls++;
      throw new TypeError("credentials unavailable");
    });
    await expect(
      uploadSiteFiles({
        client,
        paths,
        ref: { cardId: "docs", revision: "rev-1" },
        folder: join(dir, "dist"),
        sleep: async () => {},
        note: () => {},
      }),
    ).rejects.toThrow("credentials unavailable");
    expect(calls).toBe(1);
  });

  it("uploads hundreds of files with bounded parallelism and activates after the last one", async () => {
    const paths = site(300);
    expect(await deploy(ok)).toBe(EXIT.ok);
    expect(uploads().map(pathOf).sort()).toEqual(paths);
    for (const call of uploads()) expect(call.body.toString()).toBe(`body of ${pathOf(call)}`);
    expect(maxInFlight).toBe(SITE_UPLOAD_CONCURRENCY);
    expect(timeline.indexOf("activate")).toBe(timeline.length - 1);
    expect(sleeps).toEqual([]);
  });

  it("retries transient failures of one file and then activates", async () => {
    const paths = site(40);
    const flaky = new Map<string, Reply[]>([
      [paths[0]!, [unavailable]],
      [paths[5]!, [dropped, internal]],
      [paths[17]!, [limited, unavailable, dropped]],
    ]);
    const code = await deploy((call, attempt) => flaky.get(pathOf(call))?.[attempt - 1] ?? ok(call));
    expect(code).toBe(EXIT.ok);
    expect(attemptsOf(paths[0]!)).toBe(2);
    expect(attemptsOf(paths[5]!)).toBe(3);
    expect(attemptsOf(paths[17]!)).toBe(SITE_UPLOAD_ATTEMPTS);
    expect(uploads()).toHaveLength(40 + 1 + 2 + 3);
    // kitshn answered these two. For an answer that got lost, the whole deploy waits (through-update.ts).
    expect(sleeps.filter((ms) => ms < 1000)).toEqual([250, 250]);
    for (const [path, why] of [
      [paths[5], "The op failed inside kitshn."],
      [paths[17], "HTTP 429"],
    ])
      expect(err.find((line) => line.includes(`The upload of ${path} failed`))).toContain(why);
    expect(timeline.indexOf("activate")).toBe(timeline.length - 1);
  });

  it("gives up after the attempt limit and never activates", async () => {
    const paths = site(30);
    const code = await deploy((call) => (pathOf(call) === paths[3] ? limited : ok(call)));
    expect(code).toBe(EXIT.failed);
    expect(attemptsOf(paths[3]!)).toBe(SITE_UPLOAD_ATTEMPTS);
    expect(err.join("\n")).toContain(
      `The upload of ${paths[3]} failed after ${SITE_UPLOAD_ATTEMPTS} attempts (release.upload: kitshn answered HTTP 429`,
    );
    expect(activated()).toBe(false);
  });

  it.each([
    ["a denial", refuse("You cannot deploy here.")],
    ["a changed release", refuse("The release, authority or predecessor changed. Plan a new release.")],
    ["an invalid upload", refuse("Send one declared file with its body.", "invalid")],
    ["a pause", refuse("kitshn is paused.", "paused")],
    [
      "an HTTP answer with no op result",
      { json: "login", status: 403, headers: { "content-type": "text/html" } },
    ],
  ] as const)(
    "stops on %s without retrying, drains uploads in flight and never activates",
    async (_, reply) => {
      const paths = site(200);
      const code = await deploy((call) => (pathOf(call) === paths[20] ? reply : ok(call)));
      expect(code).toBe(EXIT.failed);
      expect(attemptsOf(paths[20]!)).toBe(1);
      expect(sleeps).toEqual([]);
      // At most the uploads already in flight started after the failure was seen.
      const failedAt = timeline.indexOf(`end ${paths[20]}`);
      const startedAfter = timeline.slice(failedAt).filter((event) => event.startsWith("start ")).length;
      expect(startedAfter).toBeLessThan(SITE_UPLOAD_CONCURRENCY);
      expect(uploads().length).toBeLessThan(paths.length);
      expect(activated()).toBe(false);
    },
  );

  it("exits 3 on an Ask and does not repeat the upload", async () => {
    const paths = site(12);
    const code = await deploy((call) => (pathOf(call) === paths[2] ? ask("ask-upload") : ok(call)));
    expect(code).toBe(EXIT.asked);
    expect(attemptsOf(paths[2]!)).toBe(1);
    expect(err.join("\n")).toContain(`${server.url}/ask/ask-upload`);
    expect(activated()).toBe(false);
  });

  it("does not retry a transient failure after another file failed", async () => {
    const paths = site(2);
    const refused = Promise.withResolvers<void>();
    const calls: string[] = [];
    const client = {
      server: "https://example.com",
      call: async (_name: string, input: unknown) => {
        const { path } = input as { path: string };
        calls.push(path);
        if (path === paths[0]) {
          refused.resolve();
          return { ok: false, error: { code: "refused", message: "You cannot deploy here." } };
        }
        await refused.promise;
        // The upload handles the refusal in microtasks, so it knows of it before the next task.
        await new Promise((resolve) => setImmediate(resolve));
        throw new TransientHttpError("kitshn answered HTTP 502");
      },
    } as OpClient;
    await expect(
      uploadSiteFiles({
        client,
        paths,
        ref: { cardId: "docs", revision: "rev-1" },
        folder: join(dir, "dist"),
        sleep: async (ms) => void sleeps.push(ms),
        note: (line) => err.push(line),
      }),
    ).rejects.toThrow("You cannot deploy here.");
    expect(calls.sort()).toEqual(paths);
    expect(sleeps).toEqual([]);
    expect(err).toEqual([]);
  });
});

it("leaves a machine Site to its bundle Session", async () => {
  site(3);
  server = await fakeKitshn((call) => {
    if (call.path === "/op/release.deploy")
      return run({ revision: "rev-1", placeId: "laptop", state: "staging" });
    if (call.path === "/op/release.bundle") return refuse("The machine is offline.", "offline");
    if (call.path === "/op/subscriptions.list") return run({ subscriptions: [] });
    if (call.path === "/op/deploy.context") return run(CONTEXT);
    return run({ changeId: "c1" });
  });
  const code = await runCli(["deploy"], {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", GITHUB_REPOSITORY: "o/kitshn-v3" },
    cwd: dir,
    out: () => {},
    err: (line) => err.push(line),
    write: () => {},
  });
  expect(code).toBe(EXIT.failed);
  expect(server.calls.some((call) => call.path === "/op/release.bundle")).toBe(true);
  expect(uploads()).toHaveLength(0);
  expect(activated()).toBe(false);
});
