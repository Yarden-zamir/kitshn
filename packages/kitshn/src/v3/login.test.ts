import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cloudflaredLogin,
  fileStore,
  KeychainUnavailable,
  systemStore,
  type Keychain,
  type LoginTokens,
} from "./login.ts";

const jwt = (exp: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + exp })).toString("base64url")}.s`;
const origin = "https://kit.example.com";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "kitshn-login-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("fileStore", () => {
  it("keeps the tokens in a 0600 file, and reads a broken file as no login", async () => {
    const file = join(dir, "kitshn", "login.json");
    const store = fileStore(file);
    const tokens: LoginTokens = { kitshn: jwt(3600), sessions: null, passkey: null };
    expect(await store.write(origin, tokens)).toBe(file);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await store.read(origin)).toEqual(tokens);
    writeFileSync(file, "{ not json");
    expect(await store.read(origin)).toBeNull();
    await store.write(origin, tokens);
    expect(await store.read(origin)).toEqual(tokens);
  });
});

describe("systemStore", () => {
  /** A keychain that holds one login and takes a new one only when `takes`. */
  const keychain = (held: LoginTokens, takes: boolean): Keychain => ({
    name: "the test keychain",
    get: async (account) =>
      held[account.slice(account.indexOf("#") + 1) as "kitshn" | "passkey" | "sessions"],
    set: async () => takes,
  });

  it("writes to the file when the keychain refuses, and reads that newer login over the one in the keychain", async () => {
    const older: LoginTokens = { kitshn: jwt(600), sessions: null, passkey: null };
    const newer: LoginTokens = { kitshn: jwt(3600), sessions: jwt(3600), passkey: null };
    const store = systemStore({ XDG_CONFIG_HOME: dir }, keychain(older, false));
    expect(await store.write(origin, newer)).toBe(join(dir, "kitshn", "login.json"));
    expect(await store.read(origin)).toEqual(newer);
  });

  it("reads a newer login in the keychain over an older one in the file", async () => {
    const older: LoginTokens = { kitshn: jwt(600), sessions: null, passkey: null };
    const newer: LoginTokens = { kitshn: jwt(3600), sessions: jwt(3600), passkey: null };
    await fileStore(join(dir, "kitshn", "login.json")).write(origin, older);
    const store = systemStore({ XDG_CONFIG_HOME: dir }, keychain(newer, true));
    expect(await store.read(origin)).toEqual(newer);
    expect(await store.write(origin, newer)).toBe("the test keychain");
  });

  it("says that a locked keychain does not answer, unless the file holds a login that still works", async () => {
    const locked: Keychain = {
      name: "the test keychain",
      get: async () => {
        throw new KeychainUnavailable("security failed (exit 36)");
      },
      set: async () => false,
    };
    const store = systemStore({ XDG_CONFIG_HOME: dir }, locked);
    const says = /^the test keychain does not answer.*Unlock it.*\n {2}kitshn login$/;
    await expect(store.read(origin)).rejects.toThrow(says);
    await store.write(origin, { kitshn: jwt(-60), sessions: null, passkey: null });
    await expect(store.read(origin)).rejects.toThrow(says);
    const live: LoginTokens = { kitshn: jwt(3600), sessions: null, passkey: null };
    expect(await store.write(origin, live)).toBe(join(dir, "kitshn", "login.json"));
    expect(await store.read(origin)).toEqual(live);
  });
});

describe.skipIf(process.platform === "win32")("cloudflaredLogin", () => {
  /** A fake cloudflared that runs `body` as a shell script. */
  const fake = (body: string) => {
    const file = join(dir, "cloudflared");
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  it("runs the cloudflared that it is given and answers its token", async () => {
    const token = jwt(3600);
    const binary = fake(`[ "$1 $2 $3 $4" = "access login --no-verbose --auto-close" ] && echo ${token}`);
    expect(await cloudflaredLogin("https://kit.example.com/", binary)).toBe(token);
  });

  it("names the next command when cloudflared fails, cannot run, or the sign-in takes too long", async () => {
    await expect(cloudflaredLogin("https://kit.example.com/", fake("exit 4"))).rejects.toThrow(
      "cloudflared could not sign you in to https://kit.example.com/ (exit 4). Finish the sign-in in the browser window, then try again:\n  kitshn login",
    );
    await expect(cloudflaredLogin("https://kit.example.com/", join(dir, "missing"))).rejects.toThrow(
      "export KITSHN_CLOUDFLARED=/path/to/cloudflared",
    );
    await expect(cloudflaredLogin("https://kit.example.com/", fake("exec sleep 5"), 50)).rejects.toThrow(
      "no browser sign-in to https://kit.example.com/ within 0 s. Try again:\n  kitshn login",
    );
  });
});

it.each([true, false])(
  "keeps the verified login and Access token together (keychain available %s)",
  async (available) => {
    let held: LoginTokens = { kitshn: jwt(3600), sessions: null, passkey: null };
    const keychain: Keychain = {
      name: "memory",
      get: async (name) => (name.endsWith("#kitshn") ? held.kitshn : null),
      set: async (_, values) => {
        if (available) held = values;
        return available;
      },
    };
    const store = systemStore({ XDG_CONFIG_HOME: dir }, keychain);
    const tokens: LoginTokens = {
      kitshn: jwt(600),
      sessions: null,
      passkey: null,
      identity: {
        handle: "a".repeat(43),
        person: {
          kind: "person",
          origin,
          installation: "installation",
          member: "me",
          email: "me@example.com",
        },
        expiresAt: Date.now() + 600000,
      },
    };
    await store.write(origin, tokens);
    expect(await store.read(origin)).toEqual(tokens);
  },
);
