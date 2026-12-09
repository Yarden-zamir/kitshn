import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_SSH_AGENT_FRAME,
  SSH_AGENT,
  SshReader,
  base64Of,
  bytesOfBase64,
  concatBytes,
  describeSignPayload,
  ed25519KeyBlob,
  fingerprintOf,
  frame,
  identitiesAnswer,
  parseIdentitiesAnswer,
  parsePublicKeyLine,
  parseRequest,
  parseSignResponse,
  publicKeyLine,
  signFlagsProblem,
  signRequest,
  signResponse,
  sshString,
  takeFrames,
  uint32,
  utf8,
} from "./ssh-agent.ts";
import { keyBlobOf, managedKeyPath, readManagedKey, signEd25519, writeManagedKey } from "./ssh-key.ts";

const keyA = ed25519KeyBlob(new Uint8Array(32).fill(1));
const keyB = ed25519KeyBlob(new Uint8Array(32).fill(2));

function login(keyBlob: Uint8Array, user: string | Uint8Array = "git", method = "publickey") {
  return concatBytes(
    sshString(new Uint8Array(32).fill(9)),
    Uint8Array.of(50),
    sshString(user),
    sshString("ssh-connection"),
    sshString(method),
    Uint8Array.of(1),
    sshString("ssh-ed25519"),
    sshString(keyBlob),
    ...(method === "publickey" ? [] : [sshString(keyB)]),
  );
}

const sshsig = (namespace: string, hash = "sha512", length = 64) =>
  concatBytes(
    utf8("SSHSIG"),
    sshString(namespace),
    sshString(""),
    sshString(hash),
    sshString(new Uint8Array(length)),
  );

describe("agent wire framing", () => {
  it("splits a stream into whole messages and keeps the rest", () => {
    const one = frame(Uint8Array.of(SSH_AGENT.REQUEST_IDENTITIES));
    const two = frame(signRequest(keyA, utf8("hi"), 0));
    const stream = concatBytes(one, two);
    const { messages, rest } = takeFrames(stream.subarray(0, stream.byteLength - 3));
    expect(messages).toEqual([Uint8Array.of(11)]);
    expect(takeFrames(concatBytes(rest, stream.subarray(stream.byteLength - 3))).messages).toHaveLength(1);
  });

  it("refuses empty and oversized messages before buffering them", () => {
    expect(() => takeFrames(uint32(0))).toThrow("out of bounds");
    expect(() => takeFrames(uint32(MAX_SSH_AGENT_FRAME + 1))).toThrow("out of bounds");
  });

  it("parses the two requests and refuses every other type", () => {
    expect(parseRequest(Uint8Array.of(11))).toEqual({ type: "identities" });
    expect(parseRequest(signRequest(keyA, utf8("data"), 4))).toEqual({
      type: "sign",
      keyBlob: keyA,
      data: utf8("data"),
      flags: 4,
    });
    for (const code of [17, 18, 19, 20, 22, 23, 25, 27])
      expect(parseRequest(Uint8Array.of(code)).type).toBe("refused");
    expect(() => parseRequest(concatBytes(Uint8Array.of(13), sshString(keyA)))).toThrow("ends early");
    expect(() => parseRequest(concatBytes(signRequest(keyA, utf8("x"), 0), Uint8Array.of(0)))).toThrow(
      "after its end",
    );
  });

  it("round-trips key lists and signatures", () => {
    const listed = [
      { keyBlob: keyA, comment: "a" },
      { keyBlob: keyB, comment: "" },
    ];
    expect(parseIdentitiesAnswer(identitiesAnswer(listed))).toEqual(listed);
    expect(parseSignResponse(signResponse(utf8("sig")))).toEqual(utf8("sig"));
    expect(() => parseSignResponse(Uint8Array.of(SSH_AGENT.FAILURE))).toThrow("no signature");
    expect(() => parseIdentitiesAnswer(concatBytes(Uint8Array.of(12), uint32(1_000_000)))).toThrow(
      "more keys",
    );
  });
});

describe("keys", () => {
  it("formats and parses public key lines and fingerprints them as OpenSSH does", async () => {
    const line = publicKeyLine(keyA, "me@home");
    expect(line).toBe(`ssh-ed25519 ${base64Of(keyA)} me@home`);
    expect(parsePublicKeyLine(`${line}\n`)).toEqual({ keyBlob: keyA, comment: "me@home" });
    expect(() => parsePublicKeyLine(`ssh-rsa ${base64Of(keyA)}`)).toThrow("does not match");
    const digest = createHash("sha256").update(keyA).digest("base64").replaceAll("=", "");
    expect(await fingerprintOf(keyA)).toBe(`SHA256:${digest}`);
  });

  it("takes only canonical base64", () => {
    expect(bytesOfBase64(base64Of(utf8("abc")))).toEqual(utf8("abc"));
    for (const text of ["YWJj\n", "YWJ", "!!!!", "YWJjZA"]) expect(() => bytesOfBase64(text)).toThrow();
  });

  it("writes a managed Ed25519 key whose OpenSSH signatures verify", () => {
    const data = mkdtempSync(join(tmpdir(), "kitshn-key-"));
    const written = writeManagedKey(data, "box", false);
    expect(statSync(managedKeyPath(data)).mode & 0o777).toBe(0o600);
    expect(statSync(join(data, "ssh-agent")).mode & 0o777).toBe(0o700);
    expect(() => writeManagedKey(data, "box", false)).toThrow("--force");
    const read = readManagedKey(data)!;
    expect(read.keyBlob).toEqual(written.keyBlob);
    expect(read.comment).toBe("box");
    const message = utf8("hello");
    const reader = new SshReader(signEd25519(read.privateKey, message));
    expect(reader.text()).toBe("ssh-ed25519");
    expect(verify(null, message, createPublicKey(read.privateKey), reader.string())).toBe(true);
    expect(writeManagedKey(data, "new", true).keyBlob).not.toEqual(written.keyBlob);
    expect(keyBlobOf(generateKeyPairSync("ed25519").privateKey).byteLength).toBe(51);
  });
});

describe("describeSignPayload", () => {
  it("names a login and its user", () => {
    expect(describeSignPayload(login(keyA, "deploy"), keyA)).toEqual({
      purpose: "ssh-auth",
      summary: "SSH login as deploy",
    });
    expect(describeSignPayload(login(keyA, "root", "publickey-hostbound-v00@openssh.com"), keyA)).toEqual({
      purpose: "ssh-auth",
      summary: "SSH login as root",
    });
  });

  it("refuses a login that names another key than the one asked", () => {
    expect(() => describeSignPayload(login(keyB), keyA)).toThrow("another key");
  });

  it("names an SSHSIG message by its namespace", () => {
    expect(describeSignPayload(sshsig("git"), keyA)).toEqual({ purpose: "sshsig", summary: "SSHSIG git" });
    expect(describeSignPayload(sshsig("file", "sha256", 32), keyA).summary).toBe("SSHSIG file");
    // A hash of the wrong length is no SSHSIG message.
    expect(describeSignPayload(sshsig("git", "sha512", 32), keyA).purpose).toBe("raw");
  });

  it("shows control, invisible and bidi characters as ? so an Ask cannot be disguised", () => {
    expect(describeSignPayload(login(keyA, "root‮​x\nGranted"), keyA).summary).toBe(
      "SSH login as root??x?Granted",
    );
    expect(describeSignPayload(sshsig("git\u0007⁦"), keyA).summary).toBe("SSHSIG git??");
    expect(describeSignPayload(login(keyA, "a".repeat(100)), keyA).summary).toBe(
      `SSH login as ${"a".repeat(64)}…`,
    );
    expect(describeSignPayload(login(keyA, Uint8Array.of(0xff, 0x41)), keyA).summary).toBe("SSH login as �A");
  });

  it("calls anything else raw and refuses empty or oversized data", () => {
    expect(describeSignPayload(utf8("hello"), keyA)).toEqual({
      purpose: "raw",
      summary: "raw payload (5 bytes)",
    });
    expect(() => describeSignPayload(new Uint8Array(0), keyA)).toThrow("empty");
    expect(() => describeSignPayload(new Uint8Array(64 * 1024 + 1), keyA)).toThrow("over 65536");
  });
});

describe("signFlagsProblem", () => {
  it("takes the SHA-2 flags only for RSA keys", () => {
    expect(signFlagsProblem("ssh-ed25519", 0)).toBeNull();
    expect(signFlagsProblem("ssh-ed25519", 2)).toContain("takes no flags");
    expect(signFlagsProblem("ssh-rsa", 4)).toBeNull();
    expect(signFlagsProblem("ssh-rsa", 6)).toContain("0, 2 or 4");
    expect(signFlagsProblem("ssh-rsa", -2)).toContain("non-negative");
  });
});
