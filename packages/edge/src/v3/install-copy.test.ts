import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { stampRelease } from "../../scripts/release.ts";
import { LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";
import type { ReturnedCopy } from "@kitshn/core/client";

/** A copy comes back through the installer, from the file to Resume, with the real script, Worker and bucket. */

const COPY = join(import.meta.dirname, "../../test/copies/form-1-schema-21-f8881d64.txt");
/** The key and the secret of the stored copy (`test/copy.ts`, `test/installation.ts`). */
const KEY = "recovery-key-with-at-least-32-characters";
const SECRET = "s3cret-of-the-shop";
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

describe("a copy in another Cloudflare account", { timeout: 180_000 }, () => {
  it("comes back closed after a wrong key and the right one, and Resume lets everybody in", async () => {
    await account();
    const wrong = await cloudflare.install({
      KITSHN_IMPORT: COPY,
      KITSHN_STORES_KEY: "another-key-with-at-least-32-characters",
    });
    expect(wrong.status, wrong.text).toBe(1);
    expect(wrong.text).toContain("the recovery key does not belong to this copy");
    expect(wrong.text).toContain("nobody gets in");
    // It is no new kitshn that a first visitor could own.
    expect(await status()).toEqual({ state: "failed", code: "seal" });
    for (const path of ["/", "/api/state", "/join/exchange", "/install"])
      expect((await cloudflare.as(ANA, path)).status, path).toBe(503);

    const right = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_STORES_KEY: KEY });
    expect(right.status, right.text).toBe(0);
    expect(right.text).toContain("kitshn came back closed. Only ana@example.com gets in");
    expect(right.text).not.toContain(KEY);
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
    const again = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_STORES_KEY: KEY });
    expect(again.status, again.text).toBe(0);
    expect(again.text).toContain("this copy came back already");
    expect(await files()).toEqual([]);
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
    expect(cloudflare.variable("KITSHN_STORES_KEY")!.length).toBeGreaterThanOrEqual(32);
    const list = (await op(ANA, "copies.returned")).data!["returned"] as ReturnedCopy;
    expect(list).toMatchObject({ checked: false, secrets: [{ cardId: "vault", keys: ["TOKEN"] }] });
    await resume();
    expect((await op(ANA, "secrets.read", { cardId: "vault", key: "TOKEN" })).error?.code).toBe("not-found");
  });
});

describe("a kitshn with data", { timeout: 240_000 }, () => {
  it("replaces it with its own copy only when somebody says so, and a later update leaves everything as it is", async () => {
    await account();
    await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_STORES_KEY: KEY });
    await resume();
    const { name } = (await op(ANA, "copies.make", {}, true)).data as { name: string };
    const file = join(release.dir, "own.json");
    writeFileSync(file, await (await cloudflare.as(ANA, "/op/passkey/copies.read", { name }, true)).text());
    expect((await op(ANA, "room.create", { name: "Later", parentRoomId: null })).ok).toBe(true);
    const rooms = async () =>
      ((await (await cloudflare.as(ANA, "/api/state")).json()) as { rooms: { name: string }[] }).rooms.map(
        (room) => room.name,
      );
    expect(await rooms()).toContain("Later");

    const writes = cloudflare.writes.length;
    const refused = await cloudflare.install({ KITSHN_IMPORT: file });
    expect(refused.status).toBe(1);
    expect(refused.text).toContain("this kitshn holds data");
    const foreign = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_IMPORT_REPLACE: "1" });
    expect(foreign.text, foreign.text).toContain("this copy came back already");
    expect(await rooms()).toContain("Later");
    expect(cloudflare.writes.slice(writes).some((write) => write.includes("/r2/"))).toBe(false);

    const replaced = await cloudflare.install({ KITSHN_IMPORT: file, KITSHN_IMPORT_REPLACE: "1" });
    expect(replaced.status, replaced.text).toBe(0);
    expect(replaced.text).toContain("this update cannot go back by itself, because a copy comes back");
    expect(await rooms()).not.toContain("Later");
    const list = (await op(ANA, "copies.returned")).data!["returned"] as ReturnedCopy;
    expect(list.before).toMatch(/-return\.json$/);
    await resume();

    // An update without the file keeps the request, and kitshn does not run it again.
    expect((await op(ANA, "room.create", { name: "After", parentRoomId: null })).ok).toBe(true);
    const update = await cloudflare.install({});
    expect(update.status, update.text).toBe(0);
    expect(cloudflare.variable("KITSHN_IMPORT")).toContain("deploys/kitshn-import-");
    expect(await rooms()).toContain("After");
  });
});

it("two runs at the same time bring one copy back", { timeout: 180_000 }, async () => {
  await account();
  const env = { KITSHN_IMPORT: COPY, KITSHN_STORES_KEY: KEY };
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
    const run = await cloudflare.install({ KITSHN_IMPORT: COPY, KITSHN_STORES_KEY: KEY });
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
      KITSHN_STORES_KEY: "another-key-with-at-least-32-characters",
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

describe("the file", { timeout: 60_000 }, () => {
  const text = readFileSync(COPY, "utf8");
  it.each([
    ["nothing", "KITSHN_IMPORT names no readable file", null],
    ["a part", "is no whole copy of a kitshn", text.slice(0, -200)],
    ["another JSON file", "is no whole copy of a kitshn", "{}"],
    ["a newer form", "comes from a newer kitshn", text.replace('{"form":1', '{"form":2')],
    ["no seal", "has no seal", text.replace(/,"seal":"[^"]*"/, "")],
  ])("stops the installer before any change: %s", async (_, message, content) => {
    await account();
    const file = join(release.dir, "file.json");
    if (content === null) rmSync(file, { force: true });
    else writeFileSync(file, content);
    const run = await cloudflare.install({ KITSHN_IMPORT: file, KITSHN_STORES_KEY: KEY });
    expect(run.status).toBe(1);
    expect(run.text).toContain(message);
    expect(cloudflare.writes).toEqual([]);
  });

  it.each([
    [{ KITSHN_IMPORT: COPY, KITSHN_STORES_KEY: KEY, KITSHN_IMPORT_WITHOUT_KEY: "1" }, "leave it out"],
    [{ KITSHN_IMPORT: COPY, KITSHN_IMPORT_REPLACE: "yes" }, "KITSHN_IMPORT_REPLACE to 0 or 1"],
    [{ KITSHN_IMPORT_REPLACE: "1" }, "need KITSHN_IMPORT"],
  ])("stops for settings that contradict each other %#", async (env, message) => {
    await account();
    const run = await cloudflare.install(env);
    expect(run.status).toBe(1);
    expect(run.text).toContain(message);
    expect(cloudflare.writes).toEqual([]);
  });
});
