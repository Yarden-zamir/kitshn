import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileStore, systemStore, type Keychain, type LoginTokens } from "./login.ts";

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
    get: async (account) => held[account.slice(account.indexOf("#") + 1) as keyof LoginTokens],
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
});
