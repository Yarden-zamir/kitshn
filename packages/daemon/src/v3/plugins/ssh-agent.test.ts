import { createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import {
  SSH_IDENTITIES_OP,
  SSH_SIGN_OP,
  SshReader,
  base64Of,
  bytesOfBase64,
  concatBytes,
  describeSignPayload,
  ed25519Signature,
  failureMessage,
  fingerprintOf,
  frame,
  identitiesAnswer,
  parseRequest,
  signResponse,
  sshString,
  takeFrames,
  utf8,
} from "kitshn/ssh-agent";
import { keyBlobOf, writeManagedKey } from "kitshn/ssh-key";
import { afterEach, describe, expect, it } from "vitest";
import { PluginHost } from "../plugin.ts";
import { C, owner, tempFolder } from "../testkit.ts";
import { sshAgentEnv, sshAgentPlugin, upstreamProblem } from "./ssh-agent.ts";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function host(data: string, extra: { upstream?: string; allow?: string[]; allowRaw?: boolean } = {}) {
  const logs: string[] = [];
  const plugin = sshAgentPlugin({
    data,
    upstream: extra.upstream ?? null,
    allow: extra.allow === undefined ? null : new Set(extra.allow),
    ...(extra.allowRaw === undefined ? {} : { allowRaw: extra.allowRaw }),
    ownSockets: [join(data, "plugins.sock")],
    log: (line) => void logs.push(line),
    upstreamTimeoutMs: 2000,
  });
  const plugins = new PluginHost([plugin]);
  const call = (op: string, input: Record<string, unknown>) =>
    plugins.call(op, { cardId: C("m1"), caller: owner, input: { cardId: "m1", ...input } });
  return { call, logs, plugin };
}

/** A login request that signs `keyBlob`, as OpenSSH builds it. */
const loginData = (keyBlob: Uint8Array, user = "deploy") =>
  concatBytes(
    sshString(new Uint8Array(32).fill(7)),
    Uint8Array.of(50),
    sshString(user),
    sshString("ssh-connection"),
    sshString("publickey"),
    Uint8Array.of(1),
    sshString("ssh-ed25519"),
    sshString(keyBlob),
  );

/** The sign input of `data` by `keyBlob`, with the words that the bytes say. */
async function signInput(keyBlob: Uint8Array, data: Uint8Array) {
  return {
    fingerprint: await fingerprintOf(keyBlob),
    keyBlob: base64Of(keyBlob),
    data: base64Of(data),
    flags: 0,
    ...(await describeSignPayload(data, keyBlob)),
  };
}

/** Whether `signature` is an OpenSSH Ed25519 signature of `data` by `publicKey`. */
function verifies(publicKey: KeyObject, data: Uint8Array, signature: string) {
  const reader = new SshReader(bytesOfBase64(signature));
  expect(reader.text()).toBe("ssh-ed25519");
  const raw = reader.string();
  reader.end();
  return verify(null, data, publicKey, raw);
}

/** A mock upstream agent on a Unix socket that holds `keys` and signs with them. */
async function upstreamAgent(folder: string, keys: readonly KeyObject[]) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, "agent.sock");
  const requests: number[] = [];
  const server = createServer((socket) => {
    let buffer: Uint8Array = new Uint8Array(0);
    socket.on("data", (chunk: Uint8Array) => {
      const { messages, rest } = takeFrames(concatBytes(buffer, chunk));
      buffer = rest;
      for (const message of messages) {
        const request = parseRequest(message);
        requests.push(message[0]!);
        if (request.type === "identities")
          socket.write(
            frame(identitiesAnswer(keys.map((key, n) => ({ keyBlob: keyBlobOf(key), comment: `up-${n}` })))),
          );
        else if (request.type === "sign") {
          const key = keys.find((candidate) => base64Of(keyBlobOf(candidate)) === base64Of(request.keyBlob));
          socket.write(
            frame(
              key === undefined
                ? failureMessage()
                : signResponse(ed25519Signature(new Uint8Array(sign(null, request.data, key)))),
            ),
          );
        } else socket.write(frame(failureMessage()));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, requests };
}

describe("ssh-agent plugin", () => {
  it("lists and signs with the managed key, and the signature verifies", async () => {
    const data = tempFolder();
    const managed = writeManagedKey(data, "home key", false);
    const { call, logs } = host(data);
    const listed = (await call(SSH_IDENTITIES_OP, {})) as { identities: Record<string, string>[] };
    expect(listed.identities).toEqual([
      {
        keyBlob: base64Of(managed.keyBlob),
        comment: "home key",
        fingerprint: await fingerprintOf(managed.keyBlob),
      },
    ]);
    const payload = loginData(managed.keyBlob);
    const answer = (await call(SSH_SIGN_OP, await signInput(managed.keyBlob, payload))) as {
      signature: string;
    };
    expect(verifies(createPublicKey(managed.privateKey), payload, answer.signature)).toBe(true);
    expect(logs.at(-1)).toContain("SSH login as deploy");
  });

  it("refuses a call whose words disagree with its bytes", async () => {
    const data = tempFolder();
    const { keyBlob } = writeManagedKey(data, "", false);
    const { call } = host(data);
    const payload = loginData(keyBlob);
    const good = await signInput(keyBlob, payload);
    const other = keyBlobOf(generateKeyPairSync("ed25519").privateKey);
    for (const [input, reason] of [
      [{ ...good, purpose: "sshsig" }, "invalid: the data signs ssh-auth"],
      [{ ...good, summary: "SSHSIG git" }, "invalid: the data signs ssh-auth"],
      [{ ...good, fingerprint: await fingerprintOf(other) }, "the fingerprint is not the one"],
      [{ ...good, flags: 2 }, "an ssh-ed25519 key takes no flags"],
      [{ ...good, flags: -1 }, "no non-negative integer"],
      [{ ...good, flags: 0.5 }, "no non-negative integer"],
      [{ ...good, data: base64Of(new Uint8Array(64 * 1024 + 1)) }, "more than 65536 bytes"],
      [{ ...good, data: `${good.data}\n` }, "no canonical base64"],
      // A login for another key under this key: the login names a key that the approver did not see.
      [
        await signInput(keyBlob, loginData(keyBlob)).then((i) => ({
          ...i,
          data: base64Of(loginData(other)),
        })),
        "another key",
      ],
    ] as const)
      await expect(call(SSH_SIGN_OP, input), reason).rejects.toThrow(reason);
  });

  it("forwards to an upstream agent, filtered by the allowlist", async () => {
    const data = tempFolder();
    const [a, b] = [generateKeyPairSync("ed25519").privateKey, generateKeyPairSync("ed25519").privateKey];
    const upstream = await upstreamAgent(join(tempFolder(), "agent"), [a, b]);
    const allowed = await fingerprintOf(keyBlobOf(b));
    const { call } = host(data, { upstream: upstream.path, allow: [allowed] });
    const listed = (await call(SSH_IDENTITIES_OP, {})) as { identities: Record<string, string>[] };
    expect(listed.identities.map((identity) => [identity.fingerprint, identity.comment])).toEqual([
      [allowed, "up-1"],
    ]);
    const message = concatBytes(
      utf8("SSHSIG"),
      sshString("git"),
      sshString(""),
      sshString("sha512"),
      sshString(new Uint8Array(64)),
    );
    const answer = (await call(SSH_SIGN_OP, await signInput(keyBlobOf(b), message))) as { signature: string };
    expect(verifies(createPublicKey(b), message, answer.signature)).toBe(true);
    await expect(call(SSH_SIGN_OP, await signInput(keyBlobOf(a), message))).rejects.toThrow(
      "offers no SSH key SHA256:",
    );
  });

  it("offers no keys and says how to add one when no source is on", async () => {
    const data = tempFolder();
    const { call } = host(data);
    expect(await call(SSH_IDENTITIES_OP, {})).toEqual({ identities: [] });
    const keyBlob = keyBlobOf(generateKeyPairSync("ed25519").privateKey);
    await expect(call(SSH_SIGN_OP, await signInput(keyBlob, loginData(keyBlob)))).rejects.toThrow(
      "run kitshn ssh-agent init",
    );
  });

  it("never takes a socket of the daemon or of kitshn ssh-agent as the upstream", async () => {
    const folder = tempFolder();
    const cli = join(folder, "kitshn-ssh-agent-abc", "agent.sock");
    expect(upstreamProblem(join(folder, "plugins.sock"), [join(folder, "plugins.sock")])).toContain("daemon");
    expect(upstreamProblem(cli, [])).toContain("loop");
    expect(upstreamProblem(join(folder, "agent.sock"), [])).toBeNull();
    const { call, logs } = host(folder, { upstream: join(folder, "plugins.sock") });
    expect(await call(SSH_IDENTITIES_OP, {})).toEqual({ identities: [] });
    expect(logs[0]).toContain("offers no upstream keys");
    rmSync(folder, { recursive: true, force: true });
  });

  it("reads the upstream, allowlist (fail-closed on blank), and allowRaw from the environment, and requires control on sign", async () => {
    expect(sshAgentEnv({})).toEqual({ upstream: null, allow: null, allowRaw: false });
    expect(sshAgentEnv({ KITSHN_SSH_AGENT_ALLOW: " , " })).toEqual({
      upstream: null,
      allow: new Set(),
      allowRaw: false,
    });
    expect(
      sshAgentEnv({
        KITSHN_SSH_AGENT_UPSTREAM: "/run/agent",
        KITSHN_SSH_AGENT_ALLOW: " SHA256:a, ,SHA256:b",
        KITSHN_SSH_AGENT_ALLOW_RAW: "1",
      }),
    ).toEqual({ upstream: "/run/agent", allow: new Set(["SHA256:a", "SHA256:b"]), allowRaw: true });

    const data = tempFolder();
    const { keyBlob, privateKey } = writeManagedKey(data, "box", false);
    const closed = host(data);
    expect(closed.plugin.ops[SSH_SIGN_OP]?.level).toBe("control");
    await expect(closed.call(SSH_SIGN_OP, await signInput(keyBlob, utf8("blind")))).rejects.toThrow(
      "raw SSH signing is disabled",
    );
    const open = host(data, { allowRaw: true });
    const rawSig = (await open.call(SSH_SIGN_OP, await signInput(keyBlob, utf8("blind")))) as {
      signature: string;
    };
    expect(verifies(createPublicKey(privateKey), utf8("blind"), rawSig.signature)).toBe(true);
  });
});
