// What a visitor gets when something goes wrong behind the tunnel gate. `cloudflared` holds one connection for many
// requests. When it closes without one byte of an answer, the visitor sees a 502 and the log says only "EOF".
import { once } from "node:events";
import { type Socket, connect, createServer } from "node:net";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as apphost from "./apphost.ts";
import { ACCESS_TOKEN_HEADER, AccessTable, GrantTable } from "./grants.ts";
import { C, owner, tempFolder, until } from "./testkit.ts";
import { tunnelGate } from "./tunnel-gate.ts";

const cardId = C("app");
const hostname = "app.example.com";
const team = "team.example.com";
const OK = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });

/** An app that answers the head of each request with `answer`, and the gate before it. */
async function setup(
  answer: (socket: Socket, head: string) => void,
  table: object = { public: true },
  path?: string,
) {
  const app = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (data) => {
      const text = data.toString("latin1");
      if (/^(GET|POST) /.test(text)) answer(socket, text);
    });
  });
  app.listen(path === undefined ? { port: 0, host: "127.0.0.1" } : { path });
  await once(app, "listening");
  onTestFinished(() => void app.close());
  const { port } = app.address() as { port: number };
  const grants = new GrantTable();
  const access = new AccessTable();
  const set = (rows: object[] = [], more: object = table) =>
    grants.replace([{ cardId, public: false, tunnelHosts: [hostname], rows, ...more } as never], "h");
  set();
  const lines: string[] = [];
  const service = path === undefined ? { kind: "port" as const, port } : { kind: "unix" as const, path };
  const gate = await tunnelGate(
    grants,
    access,
    () => [{ plugin: "compose", kind: "tunnel", cardId, hostname, service }],
    0,
    () => jwks,
    undefined,
    (line: string) => void lines.push(line),
  );
  onTestFinished(() => gate.stop());
  return { access, app, grants, lines, set, open: () => caller(gate.port) };
}

/** One connection, as `cloudflared` holds it. */
function caller(port: number) {
  const socket = connect(port, "127.0.0.1").on("error", () => {});
  onTestFinished(() => void socket.destroy());
  let text = "";
  socket.on("data", (data) => (text += data.toString("latin1")));
  const send = (head: string, body = "") => {
    text = "";
    const length = body === "" ? "" : `content-length: ${body.length}\r\n`;
    socket.write(`${head}\r\nhost: ${hostname}\r\n${length}\r\n${body}`);
  };
  /** The status, or what became of the connection without one. */
  const status = async () => {
    await until(() => text.includes("\r\n\r\n") || socket.destroyed, "an answer", 3000);
    return Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0) || "no answer";
  };
  const post = async (body = "hello") => (send("POST /x HTTP/1.1", body), status());
  return { socket, send, status, post, text: () => text };
}

const upgrade = "GET /ws HTTP/1.1\r\nconnection: upgrade\r\nupgrade: websocket";

describe("a request through the tunnel gate", () => {
  it.each<[string, string, number]>([
    ["ends after the head", "HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n", 200],
    ["sends more than it said", OK + "more", 200],
    ["sends a body with a 204", "HTTP/1.1 204 No Content\r\ncontent-length: 2\r\n\r\nok", 204],
    ["ends before the answer", "", 502],
    ["sends no HTTP", "hello\r\n\r\n", 502],
  ])("gets an answer when the app %s", async (_, answer, status) => {
    const { open } = await setup((socket) => {
      socket.write(answer);
      setTimeout(() => socket.end(), 20);
    });
    expect(await open().post()).toBe(status);
  });

  it("gets the whole answer when the app sends more than it said, and the connection stays", async () => {
    const { open, lines } = await setup((socket) => socket.write(OK + "more"));
    const { post, text } = open();
    for (let i = 0; i < 3; i++) {
      expect(await post()).toBe(200);
      await until(() => text().endsWith("\r\n\r\nok"), "the body");
    }
    expect(lines).toEqual([]);
  });

  it("gets the head of an answer before its body", async () => {
    const { open } = await setup((socket) =>
      socket.write(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n",
      ),
    );
    expect(await open().post()).toBe(200);
  });

  it("gets an answer when the app closes the connection that it used before", async () => {
    const seen = new Set<Socket>();
    // An app closes a connection that rests, and the next request is on its way already.
    const { open } = await setup((socket) => {
      if (seen.has(socket)) return void socket.destroy();
      seen.add(socket);
      socket.write(OK);
    });
    const { post } = open();
    expect([await post(), await post(), await post()]).toEqual([200, 200, 200]);
  });

  it("goes on after an answer that came before the end of its body", async () => {
    const { open } = await setup((socket) => socket.write(OK));
    const { post } = open();
    expect([await post("x".repeat(3_000_000)), await post()]).toEqual([200, 200]);
  });

  it("gets an answer when the gate refuses its upgrade, or the app does not run", async () => {
    const { app, open, set, lines } = await setup(() => {});
    set([], { public: false });
    const refused = open();
    refused.send(upgrade);
    expect(await refused.status()).toBe(403);
    set();
    app.close();
    await once(app, "close");
    const gone = open();
    gone.send(upgrade);
    expect(await gone.status()).toBe(502);
    expect(await gone.post().catch(() => "closed")).not.toBe(200);
    expect(lines.join("\n")).toContain("ECONNREFUSED");
  });
});

describe("an open request when the logins of its card change", () => {
  const now = Math.floor(Date.now() / 1000);
  const plain = { aud: "app", passkey: false };
  const proof = { ...plain, passkeyAfter: now - 100, passkeyBefore: now };
  const person = (needsPasskey = false) => ({
    ...owner,
    externalId: "ann@x.io",
    level: "view",
    needsPasskey,
  });
  const start = async (needsPasskey = false, { path = "/x", seconds = 300 } = {}) => {
    let ended = 0;
    let finish = () => {};
    const made = await setup((socket) => {
      socket.once("close", () => (ended += 1));
      finish = () => void socket.write(OK);
    }, {});
    made.set([person(needsPasskey)]);
    const logins = (audience: object, more: string[] = []) => {
      const paths = ["/guest", ...more].map((each) => ({ hostname, path: each, aud: "app" }));
      made.access.replace(team, [{ cardId, audiences: [audience as never], paths }]);
    };
    logins(proof);
    const token = await new SignJWT({ email: "ann@x.io" })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(`https://${team}`)
      .setAudience("app")
      .setIssuedAt(now - 10)
      .setExpirationTime(Math.floor(Date.now() / 1000) + seconds)
      .sign(privateKey);
    const client = made.open();
    client.send(`GET ${path} HTTP/1.1\r\n${ACCESS_TOKEN_HEADER}: ${token}`);
    await Bun.sleep(100);
    return { ...made, client, logins, finish: () => finish(), ended: () => ended };
  };

  // The kernel keeps the proof of passkey logins in memory. After each start it first sends a policy without it.
  it("goes on when the proof of passkeys goes and comes back, and its visitor needs none", async () => {
    const { client, logins, finish } = await start();
    logins(plain);
    logins(proof);
    await Bun.sleep(50);
    finish();
    expect(await client.status()).toBe(200);
  });

  it.each<[string, boolean, object]>([
    ["signed out everywhere", false, { ...proof, signedOutAt: now }],
    ["has a login of another application", false, { ...proof, aud: "other" }],
    ["needs a passkey, and nobody can prove it", true, plain],
    ["needs a passkey, and the login is too old", true, { ...proof, passkeyAfter: now - 5 }],
  ])("ends at once with an answer when its visitor %s", async (_, needsPasskey, audience) => {
    const { client, logins, ended, lines } = await start(needsPasskey);
    expect(ended()).toBe(0);
    logins(audience);
    expect(await client.status()).toBe(403);
    await until(() => ended() === 1, "the end of the request to the app", 1000);
    expect(lines).toHaveLength(1);
  });

  it.each(["/x", "/guest"])("goes on at %s only while its login did not end", async (path) => {
    for (const [seconds, status] of [
      [300, 200],
      [1, 403],
    ] as const) {
      const { client, logins, finish } = await start(false, { path, seconds });
      await Bun.sleep(seconds === 1 ? 1100 : 0);
      logins(proof, ["/another"]);
      await Bun.sleep(50);
      finish();
      expect(await client.status()).toBe(status);
    }
  });

  it("ends at once with an answer when its visitor lost the card, and the connection stays", async () => {
    const { client, logins, set, ended } = await start();
    // One policy changes both tables, one after the other.
    logins({ ...proof, signedOutAt: now });
    set([]);
    expect(await client.status()).toBe(403);
    await until(() => ended() === 1, "the end of the request to the app", 1000);
    expect(await client.post()).toBe(403);
  });
});

it.skipIf(process.platform === "win32")(
  "sends nothing to an app whose visitor lost it while the gate connects",
  async () => {
    const heads: string[] = [];
    const { open, set } = await setup(
      (socket, head) => (heads.push(head), void socket.write(OK)),
      { public: true },
      join(tempFolder(), "app.sock"),
    );
    const client = open();
    expect(await client.post()).toBe(200);
    // The check of the socket file takes a moment, and the access ends in it.
    const real = apphost.connectSafeUnixSocket;
    const spy = vi.spyOn(apphost, "connectSafeUnixSocket").mockImplementation(async (path) => {
      set([], { public: false });
      return real(path);
    });
    onTestFinished(() => spy.mockRestore());
    expect(await client.post()).toBe(403);
    await Bun.sleep(100);
    expect(heads).toHaveLength(1);
  },
);

it("logs why a request got no answer of its app, a few times a minute and without an address", async () => {
  const { open, lines } = await setup((socket) => void socket.destroy());
  const { post } = open();
  for (let i = 0; i < 20; i++) expect(await post()).toBe(502);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.length).toBeLessThanOrEqual(5);
  expect(lines[0]).toMatch(/^tunnel gate: POST to an app of compose: .+/);
  expect(lines.join()).not.toMatch(/example|127\.0|\/x/);
});
