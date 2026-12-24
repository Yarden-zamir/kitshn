import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { stampRelease } from "../../scripts/release.ts";
import { LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";
import { COPIES_PATH, type ReturnedCopy } from "@kitshn/core/client";

/** A copy comes back through the installer, from the file to Resume, with the real script, Worker and bucket. */

const COPY = join(import.meta.dirname, "../../test/copies/form-1-schema-21-f8881d64.txt");
/** The key and the secret of the stored copy (`test/copy.ts`, `test/installation.ts`). */
const KEY = "recovery-key-with-at-least-32-characters";
const SECRET = "s3cret-of-the-shop";
/** What the daemon does with the copies. Its types need those of Bun, which this package does not load. */
const DAEMON = join(import.meta.dirname, "../../../daemon/src/v3/copies.ts");
interface Daemon {
  copyKeeper(options: object): { ready(): void; idle(): Promise<void>; report(): object | undefined };
}
const release = releaseFolder();

beforeAll(() => {
  const config = join(release.dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "kitshn",
      main: join(import.meta.dirname, "worker.ts"),
      compatibility_date: "2026-10-20",
      compatibility_flags: ["nodejs_compat"],
    }),
  );
  execFileSync(
    "pnpm",
    ["exec", "wrangler", "deploy", "--dry-run", "--outdir", release.bundle, "-c", config],
    {
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    },
  );
  writeFileSync(join(release.bundle, "assets.json"), "{}");
  stampRelease(release.bundle, release.tarball, "bbbbbbbbbbbb", "aaaaaaaaaaaa");
}, 120_000);
afterAll(() => rmSync(release.dir, { recursive: true, force: true }));

let cloudflare: LocalCloudflare;
afterEach(() => cloudflare.stop());
const account = async (id?: string) => (cloudflare = await new LocalCloudflare(release.tarball, id).start());

const status = async () => (await cloudflare.visit("/join/import-status")).json();
const op = async (email: string, name: string, input: object = {}, passkey = false) =>
  (await (await cloudflare.as(email, `/op/${passkey ? "passkey/" : ""}${name}`, input, passkey)).json()) as {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
const files = async () =>
  (await (await cloudflare.bucket()).list({ prefix: "deploys/" })).objects.map(({ key }) => key);
const ANA = "ana@example.com";
const resume = () => op(ANA, "pause.set", { paused: false }, true);
/** The key that kitshn made for itself. No run of the installer may change it. */
const kitshnKey = () => cloudflare.variable("KITSHN_STORES_KEY")!;

describe("a copy in another Cloudflare account", { timeout: 180_000 }, () => {
  it("comes back closed after a wrong key and the right one, and Resume lets everybody in", async () => {
    await account();
    const wrong = await cloudflare.install({
      KITSHN_IMPORT: COPY,
      KITSHN_IMPORT_KEY: "another-key-with-at-least-32-characters",
    });
    expect(wrong.status, wrong.text).toBe(1);
    expect(wrong.text).toContain("the recovery key does not belong to this copy");
    expect(wrong.text).toContain("nobody gets in");
    // It is no new kitshn that a first visitor could own.
    expect(await status()).toEqual({ state: "failed", code: "seal" });
    for (const path of ["/", "/api/state", "/join/exchange", "/install"])
      expect((await cloudflare.as(ANA, path)).status, path).toBe(503);

    const right = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY });
    expect(right.status, right.text).toBe(0);
    expect(right.text).toContain("kitshn came back closed. Only ana@example.com gets in");
    expect(right.text).not.toContain(KEY);
    expect(kitshnKey()).not.toBe(KEY);
    expect(right.text).toContain("took the recovery key of the copy out of the Worker again");
    expect(cloudflare.variable("KITSHN_IMPORT_KEY")).toBeUndefined();
    expect(await status()).toEqual({ state: "done", code: null });
    await expect.poll(files).toEqual([]);

    expect((await cloudflare.as("bob@example.com", "/api/state")).status).toBe(403);
    expect(await (await cloudflare.as(ANA, "/api/state")).json()).toMatchObject({
      returned: "waits",
      pauseMode: "lockdown",
    });
    const list = (await op(ANA, "copies.returned")).data!["returned"] as ReturnedCopy;
    expect(list.from.sameAccount).toBe(false);
    expect(list.machines.map(({ state }) => state)).toEqual(["connect-again", "connect-again"]);
    expect((await op(ANA, "pause.set", { paused: false })).error?.code).toBe("passkey");
    expect(await resume()).toMatchObject({ ok: true });
    expect((await cloudflare.as("bob@example.com", "/api/state")).status).toBe(200);
    expect((await op(ANA, "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
      value: SECRET,
    });

    // The same command once more is an ordinary update.
    const again = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY });
    expect(again.status, again.text).toBe(0);
    expect(again.text).toContain("this copy came back already");
    await expect.poll(files).toEqual([]);
    expect((await cloudflare.as("bob@example.com", "/api/state")).status).toBe(200);
  });

  it("comes back without its key only when somebody says so, and never as a new kitshn", async () => {
    await account();
    const asked = await cloudflare.install({ KITSHN_IMPORT: COPY });
    expect(asked.status).toBe(1);
    expect(asked.text).toContain("a copy needs its recovery key");
    expect(asked.text).toContain("every secret needs a new value");
    expect(cloudflare.writes.filter((write) => !write.endsWith("/telemetry/query"))).toEqual([]);
    const lost = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_IMPORT_WITHOUT_KEY: "1" });
    expect(lost.status, lost.text).toBe(0);
    expect(lost.text).toContain("Every secret needs a new value");
    expect(kitshnKey().length).toBeGreaterThanOrEqual(32);
    const list = (await op(ANA, "copies.returned")).data!["returned"] as ReturnedCopy;
    expect(list).toMatchObject({ checked: false, secrets: [{ cardId: "vault", keys: ["TOKEN"] }] });
    await resume();
    expect((await op(ANA, "secrets.read", { cardId: "vault", key: "TOKEN" })).error?.code).toBe("not-found");
  });
});

describe("a kitshn with data", { timeout: 240_000 }, () => {
  it("replaces it with its own copy only when somebody says so, and a later update leaves everything as it is", async () => {
    await account();
    await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY });
    await resume();
    const { name, bytes } = (await op(ANA, "copies.make", {}, true)).data as { name: string; bytes: number };
    const download = () => cloudflare.as(ANA, "/op/passkey/copies.read", { name }, true);
    // The file that a chosen machine keeps, written by its daemon.
    const stored = await (await cloudflare.bucket()).head(`installation-copies/${name}`);
    const installation = "11111111-1111-4111-8111-111111111111";
    const keeper = ((await import(DAEMON)) as Daemon).copyKeeper({
      identity: { server: "https://kit.example.com", clientId: "c", clientSecret: "s" },
      root: join(release.dir, "kitshn-copies"),
      log: () => {},
      onReport: () => {},
      fetch: async (url: URL) =>
        url.pathname === COPIES_PATH
          ? Response.json({
              installation,
              copies: [{ name, bytes, sha256: stored!.customMetadata!["sha256"] }],
            })
          : new Response((await download()).body as never),
    });
    keeper.ready();
    await keeper.idle();
    expect(keeper.report()).toMatchObject({ newest: name, problem: null });
    const file = join(release.dir, "kitshn-copies", installation, name);
    expect(readFileSync(file)).toEqual(Buffer.from(await (await download()).arrayBuffer()));
    expect((await op(ANA, "room.create", { name: "Later", parentRoomId: null })).ok).toBe(true);
    const rooms = async () =>
      ((await (await cloudflare.as(ANA, "/api/state")).json()) as { rooms: { name: string }[] }).rooms.map(
        (room) => room.name,
      );
    expect(await rooms()).toContain("Later");

    const made = kitshnKey();
    const refused = await cloudflare.install({ KITSHN_IMPORT: file, KITSHN_IMPORT_KEY: made });
    expect(refused.status).toBe(1);
    expect(refused.text).toContain("this kitshn holds data");
    expect(refused.text).toContain("nothing of your data changed");
    const env = { KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY, KITSHN_IMPORT_REPLACE: "1" };
    expect((await cloudflare.install(env)).text).toContain("this copy came back already");
    expect(await rooms()).toContain("Later");

    // Its own copy needs no key.
    const replaced = await cloudflare.install({ KITSHN_IMPORT: file, KITSHN_IMPORT_REPLACE: "1" }, "\n");
    expect(replaced.status, replaced.text).toBe(0);
    expect(replaced.text).toContain("this update cannot go back by itself, because a copy comes back");
    expect(await rooms()).not.toContain("Later");
    const list = (await op(ANA, "copies.returned")).data!["returned"] as ReturnedCopy;
    expect(list.before).toMatch(/-return\.json$/);
    await resume();

    // The next update forgets the request, and every secret is still there.
    expect((await op(ANA, "room.create", { name: "After", parentRoomId: null })).ok).toBe(true);
    const update = await cloudflare.install({});
    expect(update.status, update.text).toBe(0);
    expect(cloudflare.variable("KITSHN_IMPORT")).toBeUndefined();
    expect(await rooms()).toContain("After");
    expect(kitshnKey()).toBe(made);
    expect((await op(ANA, "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
      value: SECRET,
    });
  });
});

it("two runs at the same time bring one copy back", { timeout: 180_000 }, async () => {
  await account();
  const env = { KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY };
  const runs = await Promise.all([cloudflare.install(env), cloudflare.install(env)]);
  expect(
    runs.map((run) => run.status),
    runs.map((run) => run.text).join("\n---\n"),
  ).toContain(0);
  for (const { status, text } of runs)
    if (status !== 0)
      expect(text).toMatch(
        /another run installed another version meanwhile|changed during setup|application_already_exists/,
      );
  expect(await status()).toEqual({ state: "done", code: null });
  expect(((await op(ANA, "copies.returned")).data!["returned"] as ReturnedCopy).owners).toHaveLength(1);
  expect((await resume()).ok).toBe(true);
});

it(
  "a run whose version somebody replaced says so, and does not wait for it",
  { timeout: 120_000 },
  async () => {
    await account();
    cloudflare.overtaken = true;
    const run = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY });
    expect(run.status).toBe(1);
    expect(run.text).toContain("another run installed another version meanwhile");
    expect(run.text).not.toContain("stays shut");
  },
);

it(
  "a copy that the bucket did not keep long enough needs another run, and none starts a new kitshn",
  { timeout: 180_000 },
  async () => {
    await account();
    await cloudflare.install({
      KITSHN_IMPORT: COPY,
      KITSHN_IMPORT_KEY: "another-key-with-at-least-32-characters",
    });
    for (const file of await files()) await (await cloudflare.bucket()).delete(file);
    // Without the file, an ordinary run still waits for it.
    const later = await cloudflare.install({});
    expect(later.status, later.text).toBe(1);
    expect(later.text).toContain("the file is not in the bucket any more");
    const fresh = await cloudflare.install({ KITSHN_IMPORT: "none" });
    expect(fresh.status, fresh.text).toBe(0);
    expect(await status()).toEqual({ state: "empty", code: null });
    expect((await cloudflare.as(ANA, "/api/state")).status).toBe(200);
  },
);

describe("what is there before the copy", { timeout: 240_000 }, () => {
  const env = { KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY };

  it("goes on after a run that stopped between the upload and its address, also from another account", async () => {
    await account();
    cloudflare.refusesAddress = true;
    const first = await cloudflare.install(env);
    expect(first.status, first.text).toBe(1);
    expect(cloudflare.variable("KITSHN_IMPORT")).toContain("deploys/kitshn-import-");
    const made = kitshnKey();
    cloudflare.refusesAddress = false;
    const second = await cloudflare.install(env);
    expect(second.status, second.text).toBe(0);
    expect(await status()).toEqual({ state: "done", code: null });
    expect(kitshnKey()).toBe(made);
  });

  it("goes on after an ordinary run that stopped before its address", async () => {
    await account();
    cloudflare.refusesAddress = true;
    expect((await cloudflare.install({})).status).toBe(1);
    const made = kitshnKey();
    cloudflare.refusesAddress = false;
    const run = await cloudflare.install(env);
    expect(run.status, run.text).toBe(0);
    expect(kitshnKey()).toBe(made);
  });

  it("changes neither the data nor the key of a kitshn that does not answer at that moment", async () => {
    await account();
    await cloudflare.install(env);
    await resume();
    const made = kitshnKey();
    const other = join(release.dir, "other.json");
    writeFileSync(other, readFileSync(COPY, "utf8").replace(/"seal":"[^"]*"/, `"seal":"${"a".repeat(64)}"`));
    for (const [file, message] of [
      [COPY, "this copy came back already"],
      [other, "this kitshn holds data"],
    ] as const) {
      cloudflare.silent = true;
      cloudflare.beforeUpload = async () => void (cloudflare.silent = false);
      const run = await cloudflare.install({
        KITSHN_IMPORT: file,
        KITSHN_IMPORT_KEY: "another-key-with-at-least-32-characters",
      });
      expect(run.text).toContain(message);
      expect(kitshnKey()).toBe(made);
      expect((await op(ANA, "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
        value: SECRET,
      });
    }
  });

  it("comes back into a kitshn in which somebody only looked at the empty map", async () => {
    await account();
    expect((await cloudflare.install({})).status).toBe(0);
    const made = kitshnKey();
    const state = (await (await cloudflare.as(ANA, "/api/state")).json()) as { members: unknown[] };
    expect(state.members.length).toBeGreaterThan(0);
    expect(await status()).toEqual({ state: "empty", code: null });
    const run = await cloudflare.install(env);
    expect(run.status, run.text).toBe(0);
    expect(kitshnKey()).toBe(made);
    expect(((await op(ANA, "copies.returned")).data!["returned"] as ReturnedCopy).before).toMatch(
      /-return\.json$/,
    );
    await resume();
    expect((await op(ANA, "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
      value: SECRET,
    });
  });

  it("changes nothing when somebody changed something just before the copy", async () => {
    await account();
    await cloudflare.install({});
    const made = kitshnKey();
    cloudflare.beforeUpload = () => op(ANA, "room.create", { name: "Just now", parentRoomId: null });
    const run = await cloudflare.install(env);
    expect(run.status, run.text).toBe(1);
    expect(run.text).toContain("this kitshn holds data");
    expect(run.text).toContain("nothing of your data changed");
    expect(kitshnKey()).toBe(made);
    expect(await (await cloudflare.as(ANA, "/api/state")).text()).toContain("Just now");
  });

  it("says when the key of the copy stays in the Worker, and the next update takes it out", async () => {
    await account();
    cloudflare.keepsSecrets = true;
    const run = await cloudflare.install(env);
    expect(run.status, run.text).toBe(0);
    expect(run.text).toContain("the Worker still has the secret KITSHN_IMPORT_KEY");
    expect(run.text).toContain("/production/settings");
    await resume();
    cloudflare.keepsSecrets = false;
    const update = await cloudflare.install({});
    expect(update.status, update.text).toBe(0);
    expect(cloudflare.variable("KITSHN_IMPORT_KEY")).toBeUndefined();
    expect((await op(ANA, "secrets.read", { cardId: "vault", key: "TOKEN" })).data).toEqual({
      value: SECRET,
    });
    const writes = cloudflare.writes.length;
    expect((await cloudflare.install({})).text).not.toContain("KITSHN_IMPORT_KEY");
    expect(cloudflare.writes.slice(writes)).not.toContainEqual(expect.stringContaining("/secrets/"));
  });

  it("asks for the key on the terminal without showing it", async () => {
    await account();
    const lost = await cloudflare.install({ KITSHN_IMPORT: COPY }, "\n");
    expect(lost.status).toBe(1);
    expect(lost.text).toContain("every secret needs a new value");
    const short = await cloudflare.install({ KITSHN_IMPORT: COPY }, "short\n");
    expect(short.text).toContain("at least 32 characters");
    for (const plain of [false, true]) {
      Object.assign(cloudflare, { repeats: KEY, repeatsPlain: plain });
      const refused = await cloudflare.install({ KITSHN_IMPORT: COPY }, `${KEY}\n`);
      expect(refused.text).toContain(`${plain ? "<p>" : "10021: "}bad binding ***`);
      expect(refused.text).not.toContain(KEY);
    }
    const run = await cloudflare.install({ KITSHN_IMPORT: COPY }, `${KEY}\n`);
    expect(run.status, run.text).toBe(0);
    expect(run.text).toContain("Recovery key of the kitshn that made this copy (hidden");
    expect(run.text).not.toContain(KEY);
    // It hides the line and then puts the terminal back.
    expect(readFileSync(cloudflare.modes, "utf8").split("\n")).toEqual(["-g", "-echo", "saved", ""]);
  });

  it("asks for a missing token first, and shows neither", async () => {
    await account();
    const nobody = await cloudflare.install({ CLOUDFLARE_API_TOKEN: "" });
    expect(nobody.status).toBe(1);
    expect(nobody.text).toContain("set CLOUDFLARE_API_TOKEN");
    const typed = `typed-token\n${KEY}\n`;
    const run = await cloudflare.install({ KITSHN_IMPORT: COPY, CLOUDFLARE_API_TOKEN: "" }, typed);
    expect(run.status, run.text).toBe(0);
    expect(run.text).toContain("Cloudflare account API token (hidden): ");
    expect(run.text).not.toContain("typed-token");
    expect(run.text).not.toContain(KEY);
    expect(readFileSync(cloudflare.modes, "utf8").split("\n")).toEqual([
      "-g",
      "-echo",
      "saved",
      "-echo",
      "saved",
      "",
    ]);
    expect(await status()).toEqual({ state: "done", code: null });
  });

  it("asks nothing about a copy in an ordinary update", async () => {
    await account();
    await cloudflare.install({});
    cloudflare.asked.length = 0;
    expect((await cloudflare.install({})).status).toBe(0);
    expect(cloudflare.asked).toContain("/deploy/check");
    expect(cloudflare.asked).not.toContain("/join/import-status");
  });
});

describe("the file", { timeout: 60_000 }, () => {
  const text = readFileSync(COPY, "utf8");
  it.each<[string, string | RegExp, string | null]>([
    ["nothing", "KITSHN_IMPORT names no readable file", null],
    ["a part", "is no whole copy of a kitshn", text.slice(0, -200)],
    ["another JSON file", "is no whole copy of a kitshn", "{}"],
    ["a newer form", "comes from a newer kitshn", text.replace('{"form":1', '{"form":2')],
    [
      "an old schema",
      /from before 18 December 2026, and .*\n1\. .*:\n {2}curl .*edge-7cd5d3534c44\/kitshn-install\.sh .*\n2\. Open the map once, then run this setup again without KITSHN_IMPORT\./,
      text.replace('"schema":21', '"schema":18'),
    ],
    ["no schema", "is no whole copy of a kitshn", text.replace('"schema":21,', "")],
    ["no seal", "has no seal", text.replace(/,"seal":"[^"]*"/, "")],
  ])("stops the installer before any change: %s", async (_, message, content) => {
    await account();
    const file = join(release.dir, "file.json");
    if (content === null) rmSync(file, { force: true });
    else writeFileSync(file, content);
    const run = await cloudflare.install({ KITSHN_IMPORT: file, KITSHN_IMPORT_KEY: KEY });
    expect(run.status).toBe(1);
    expect(run.text).toMatch(message);
    expect(cloudflare.writes).toEqual([]);
  });

  it.each([
    [{ KITSHN_IMPORT: COPY, KITSHN_IMPORT_KEY: KEY, KITSHN_IMPORT_WITHOUT_KEY: "1" }, "leave it out"],
    [
      { KITSHN_IMPORT: COPY, KITSHN_IMPORT_REPLACE: "1", KITSHN_IMPORT_WITHOUT_KEY: "1" },
      "it replaces no data",
    ],
    [{ KITSHN_IMPORT: COPY, KITSHN_IMPORT_REPLACE: "yes" }, "KITSHN_IMPORT_REPLACE to 0 or 1"],
    [
      { KITSHN_IMPORT: COPY, KITSHN_STORES_KEY: "k".repeat(32), KITSHN_SET_STORES_KEY: "1" },
      "locks every secret",
    ],
    [{ KITSHN_IMPORT_REPLACE: "1" }, "need KITSHN_IMPORT"],
  ])("stops for settings that contradict each other %#", async (env, message) => {
    await account();
    const run = await cloudflare.install(env);
    expect(run.status).toBe(1);
    expect(run.text).toContain(message);
    expect(cloudflare.writes).toEqual([]);
  });
});
