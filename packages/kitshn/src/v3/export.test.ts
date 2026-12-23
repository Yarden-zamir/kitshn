import { afterEach, expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import { EXIT } from "./common.ts";
import type { LoginStore } from "./login.ts";

/** `kitshn export` against a stand-in for kitshn and for the browser. */

const ORIGIN = "https://kitshn.example.com";
const jwt = (aud: string) =>
  [{}, { exp: Math.floor(Date.now() / 1000) + 600, email: "me@example.com", aud }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".") + ".sig";
const LOGIN = jwt("kitshn");
const PASSKEY = jwt("passkey");
const NAME = "2026-12-22T03-00-00-000Z-asked.json";
const FILE = '{"form":1}\n';

afterEach(() => vi.unstubAllGlobals());

const ok = (data: object, status = 200) => Response.json({ ok: true, data }, { status });
const refuse = (code: string, message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status: 403 });

async function run(
  routes: Record<string, () => Response> = {},
  io: { stdoutTTY?: boolean; env?: Record<string, string>; argv?: string[] } = {},
) {
  const calls: { path: string; token: string | null; input: unknown }[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const written: Uint8Array[] = [];
  const writes = vi.fn();
  const login: LoginStore = {
    read: async (origin) =>
      origin === ORIGIN ? { kitshn: LOGIN, sessions: null, passkey: jwt("an-older-passkey") } : null,
    write: writes,
  };
  const all: Record<string, () => Response> = {
    "/api/passkey/cli": () =>
      ok({ id: "h1", pollToken: "p1", userCode: "ABCD-EFGH", url: `${ORIGIN}/op/passkey/cli?code=h1` }, 201),
    "/api/passkey/cli/poll": () => ok({ status: "approved", token: PASSKEY }),
    "/op/passkey/copies.make": () => ok({ name: NAME, at: 1, bytes: FILE.length, reason: "asked" }),
    "/op/passkey/copies.read": () =>
      new Response(FILE, { headers: { "content-disposition": `attachment; filename="${NAME}"` } }),
    ...routes,
  };
  const code = await runCli(io.argv ?? ["export"], {
    env: { KITSHN_SERVER: ORIGIN, ...io.env },
    cwd: "/",
    out: (line) => err.push(`stdout: ${line}`),
    err: (line) => err.push(line),
    write: (chunk) => void written.push(chunk.slice()),
    ...(io.stdoutTTY === undefined ? {} : { stdoutTTY: io.stdoutTTY }),
    login,
    openUrl: (url) => void opened.push(url),
    sleep: async () => {},
    fetch: (async (input: URL, init: RequestInit) => {
      const path = new URL(input).pathname;
      const token = new Headers(init.headers).get("cf-access-token");
      calls.push({ path, token, input: JSON.parse(init.body as string) });
      return all[path]!();
    }) as unknown as typeof fetch,
  });
  return { code, calls, err: err.join("\n"), opened, file: Buffer.concat(written).toString(), writes };
}

it("asks for a passkey in the browser and writes the file to stdout", async () => {
  const { code, calls, err, opened, file, writes } = await run();
  expect(code).toBe(EXIT.ok);
  expect(file).toBe(FILE);
  expect(opened).toEqual([`${ORIGIN}/op/passkey/cli?code=h1`]);
  expect(calls).toEqual([
    { path: "/api/passkey/cli", token: LOGIN, input: {} },
    { path: "/api/passkey/cli/poll", token: LOGIN, input: { id: "h1", pollToken: "p1" } },
    { path: "/op/passkey/copies.make", token: PASSKEY, input: {} },
    { path: "/op/passkey/copies.read", token: PASSKEY, input: { name: NAME } },
  ]);
  // Nothing on this computer can use this passkey again.
  expect(writes).not.toHaveBeenCalled();
  expect(err).toContain("keep that key in another place");
  expect(err).not.toContain("stdout:");
});

it("writes nothing onto a terminal, and asks for nothing either", async () => {
  const { code, calls, err, file } = await run({}, { stdoutTTY: true });
  expect(code).toBe(EXIT.failed);
  expect(err).toContain("kitshn export > kitshn.json");
  expect(calls).toEqual([]);
  expect(file).toBe("");
});

it("takes no service token in place of a person", async () => {
  const { code, calls, err } = await run({}, { env: { KITSHN_TOKEN: "id:secret" } });
  expect(code).toBe(EXIT.failed);
  expect(err).toContain("only an owner in person can export kitshn");
  expect(calls).toEqual([]);
});

it("says why kitshn refuses, and leaves stdout empty", async () => {
  const message = "Only an owner of kitshn does this, in person. Nobody can share or approve it.";
  for (const path of ["/op/passkey/copies.make", "/op/passkey/copies.read"]) {
    const { code, err, file } = await run({ [path]: () => refuse("refused", message) });
    expect(code).toBe(EXIT.failed);
    expect(err).toContain(message);
    expect(file).toBe("");
  }
});

it("fails when a part of the file is missing", async () => {
  const { code, err } = await run({
    "/op/passkey/copies.make": () => ok({ name: NAME, at: 1, bytes: FILE.length + 1, reason: "asked" }),
  });
  expect(code).toBe(EXIT.failed);
  expect(err).toContain("not complete");
});
