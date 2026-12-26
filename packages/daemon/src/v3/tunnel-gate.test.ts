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
import { MachinePolicy } from "./policy.ts";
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
      if (/^(GET|POST|HEAD|OPTIONS) /.test(text)) answer(socket, text);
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
    // The body of the answer before can still arrive in front of it.
    return Number(/HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0) || "no answer";
  };
  const post = async (body = "hello") => (send("POST /x HTTP/1.1", body), status());
  return { socket, send, status, post, text: () => text };
}

const now = Math.floor(Date.now() / 1000);
const plain = { aud: "app", passkey: false };
const proof = { ...plain, passkeyAfter: now - 100, passkeyBefore: now };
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
    // The next one can come before the answer is out.
    await Promise.resolve();
    set([], { public: false, lanPort: 1 });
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

const get = "GET /x HTTP/1.1";
const pause = () => Bun.sleep(80);
it("a clean close before upgrade gets a refusal", async () => {
  const { open } = await setup((s) => s.end());
  const c = open();
  c.send(upgrade);
  expect(await c.status()).toBe(502);
});

it.each([
  ["HEAD", "200 OK\r\nContent-Length: 500", "HEAD /x HTTP/1.1", 200],
  ["204", "204 No Content", get, 204],
  ["304", "304 Not Modified\r\nContent-Length: 500", get, 304],
  ["close delimited", "200 OK\r\nConnection: close\r\nX-Example: hello\r\n\r\nexample", get, 200],
] as const)("a %s response then another on the same socket", async (name, head, method, status) => {
  let first = true;
  const { open } = await setup((s) => {
    if (!first) return void s.write(OK);
    first = false;
    s.end("HTTP/1.1 " + head + (name === "close delimited" ? "" : "\r\n\r\n"));
  });
  const c = open();
  c.send(method);
  expect(await c.status()).toBe(status);
  await pause();
  if (name === "close delimited") expect(c.text()).toContain("example");
  else expect(c.text().split("\r\n\r\n")[1]).toEqual("");
  expect(c.socket.destroyed).toBe(false);
  c.send(get);
  expect(await c.status()).toBe(200);
  await pause();
  expect(c.text().split("\r\n\r\n")[1]).toEqual("ok");
});

it("the app's connection-specific response fields stay on its connection", async () => {
  const { open } = await setup((s) =>
    s.end(
      "HTTP/1.1 200 OK\r\nConnection: close, X-Local\r\nX-Local: hop\r\nKeep-Alive: timeout=1\r\nContent-Length: 2\r\n\r\nok",
    ),
  );
  const c = open();
  c.send(get);
  expect(await c.status()).toBe(200);
  expect(c.text().toLowerCase()).not.toContain("x-local:");
});

it("100, one final, then another request", async () => {
  let count = 0;
  const { open } = await setup((s, head) => {
    if (++count > 1) return void s.write(OK);
    if (head.toLowerCase().includes("expect:")) s.write("HTTP/1.1 100 Continue\r\n\r\n");
    if (head.endsWith("abc")) s.write(OK);
    else s.once("data", () => s.write(OK));
  });
  const c = open();
  c.send("POST /x HTTP/1.1\r\nExpect: 100-continue\r\nContent-Length: 3");
  expect(await c.status()).toBe(100);
  c.socket.write("abc");
  await until(() => c.text().endsWith("ok"), "the final body");
  expect(c.text().match(/HTTP\/1.1 \d+/g)).toEqual(["HTTP/1.1 100", "HTTP/1.1 200"]);
  expect(await c.post()).toBe(200);
});

it("an early refusal during a large upload, then another request", async () => {
  let n = 0;
  const { open } = await setup((s) =>
    n++
      ? s.write(OK)
      : s.end("HTTP/1.1 413 Content Too Large\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbad"),
  );
  const c = open();
  c.send("POST /x HTTP/1.1\r\nContent-Length: 3000000");
  c.socket.write("a".repeat(65536));
  expect(await c.status()).toBe(413);
  await pause();
  expect(c.text().endsWith("bad")).toBe(true);
  c.socket.write("b".repeat(3000000 - 65536));
  expect(await c.post()).toBe(200);
});

it("a large upload and large response are complete", async () => {
  const body = "q".repeat(4_194_304);
  let received = 0;
  const { open } = await setup((s, head) => {
    const collect = (data: string | Buffer) => {
      received += data.length;
      if (received === body.length)
        s.end("HTTP/1.1 200 OK\r\nContent-Length: " + body.length + "\r\n\r\n" + body);
    };
    collect(head.split("\r\n\r\n")[1] ?? "");
    s.on("data", collect);
  });
  const c = open();
  expect(await c.post(body)).toBe(200);
  await until(() => c.text().length >= body.length, "body");
  expect(c.text().split("\r\n\r\n")[1]?.length).toBe(body.length);
  expect(received).toBe(body.length);
});

it("the visitor leaves before the head", async () => {
  let started = false,
    closed = false;
  const { open } = await setup((s) => {
    started = true;
    s.on("close", () => (closed = true));
  });
  const c = open();
  c.send(get);
  await until(() => started);
  c.socket.destroy();
  await until(() => closed, "app closed");
});

it("a unix connect that fails during a policy change sends just one answer", async () => {
  const { open, set, lines } = await setup(() => {}, { public: true }, join(tempFolder(), "app.sock"));
  const spy = vi.spyOn(apphost, "connectSafeUnixSocket").mockImplementation(async () => {
    set([], { public: false });
    throw new Error("gone");
  });
  onTestFinished(() => spy.mockRestore());
  const c = open();
  c.send(get);
  expect(await c.status()).toBe(403);
  await pause();
  expect(c.text().match(/HTTP\/1.1 \d+/g)).toEqual(["HTTP/1.1 403"]);
  expect(lines).toHaveLength(1);
  expect(c.socket.destroyed).toBe(false);
});

const shared = {
  ...plain,
  passkeyFor: { emails: ["other@example.com"], after: now - 60 },
  passkeyBefore: now,
};
const row = {
  ...owner,
  verifier: "person" as const,
  externalId: "ann@x.io",
  level: "view",
  needsPasskey: false,
};
const signed = (aud: string) =>
  new SignJWT({ email: row.externalId })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer("https://" + team)
    .setAudience(aud)
    .setIssuedAt(now - 10)
    .setExpirationTime(now + 600)
    .sign(privateKey);

for (const kind of ["waiting", "sse", "upgrade"] as const) {
  describe(kind, () => {
    const start = async (isPublic = false, path = false) => {
      let active: Socket | undefined;
      let ended = false;
      const gate = await setup(
        (s) => {
          active = s;
          s.once("close", () => (ended = true));
          if (kind === "sse")
            s.write(
              "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n9\r\ndata: a\n\n\r\n",
            );
          if (kind === "upgrade")
            s.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
        },
        { public: isPublic },
      );
      gate.set([row]);
      const current = kind === "upgrade" ? "/ws" : "/x";
      const change = (
        a: object = plain,
        t = team,
        p: string | null | undefined = path ? "guest" : undefined,
      ) => {
        const paths = p === undefined ? [] : [{ hostname, path: current, aud: p }];
        gate.access.replace(t, [{ cardId, audiences: [a as never], paths }]);
      };
      change();
      const c = gate.open();
      c.send(
        (kind === "upgrade" ? upgrade : get) +
          "\r\n" +
          ACCESS_TOKEN_HEADER +
          ": " +
          (await signed(path ? "guest" : "app")),
      );
      await until(() => !!active, "app request");
      if (kind !== "waiting") expect(await c.status()).toBe(kind === "sse" ? 200 : 101);
      const stopped = async () => {
        await pause();
        expect(ended).toBe(true);
        if (kind === "waiting") expect(c.text()).toMatch(/^HTTP\/1.1 (403|503)/);
        else expect(c.socket.destroyed).toBe(true);
      };
      return { ...gate, c, change, stopped, live: () => !ended, active: active! };
    };
    for (const action of [
      "signed-out",
      "new-team",
      "removed-app",
      "deleted-card",
      "lost-share",
      "passkey",
      "lease",
      "path-added",
      "proof-change",
      "public-sign-out",
      "public-lockdown",
    ]) {
      it(action, async () => {
        const g = await start(action === "public-lockdown");
        if (action === "public-sign-out") g.set([row], { public: true });
        switch (action) {
          case "signed-out":
          case "public-sign-out":
            g.change({ ...plain, signedOutAt: now });
            break;
          case "new-team":
            g.change(plain, "other.example.com");
            break;
          case "removed-app":
            g.change({ ...plain, aud: "other" });
            break;
          case "deleted-card":
            g.access.replace(team, []);
            break;
          case "lost-share":
            g.set([]);
            break;
          case "passkey":
            g.set([{ ...row, needsPasskey: true }]);
            break;
          case "lease":
            g.grants.authority = () => false;
            g.access.replace(null, []);
            g.grants.replace([], "");
            break;
          case "path-added":
            g.change(plain, team, "guest");
            break;
          case "public-lockdown":
            g.set([], { public: false });
            break;
          case "proof-change":
            g.change(shared);
            g.change(plain);
            await pause();
            expect(g.live()).toBe(true);
            if (kind === "sse") {
              g.active.write("9\r\ndata: b\n\n\r\n");
              await until(() => g.c.text().includes("data: b"));
            }
            return;
        }
        await g.stopped();
        if (action === "lease" && kind === "waiting") expect(g.c.text()).toContain("503");
      });
    }
    if (kind !== "upgrade")
      for (const action of ["changed", "gone", "new-team", "sign-out"]) {
        it("path " + action, async () => {
          const g = await start(false, true);
          if (action === "changed") g.change(plain, team, "other");
          if (action === "gone") g.access.replace(team, [{ cardId, audiences: [plain] }]);
          if (action === "sign-out") g.change({ ...plain, signedOutAt: now });
          if (action === "new-team") g.change(plain, "other.example.com");
          // K-1623: such a login belongs to an application outside of kitshn, and so does its end.
          if (action !== "sign-out") return g.stopped();
          await pause();
          expect(g.live()).toBe(true);
        });
      }
  });
}

it("gate errors share the log budget", async () => {
  const { open, lines, grants } = await setup(() => {});
  grants.authority = () => {
    throw new Error("internal error");
  };
  for (let i = 0; i < 9; i++) expect(await open().post()).toBe(502);
  expect(lines.length).toBeLessThanOrEqual(5);
});

it("a Unix connection fails after a later request has started", async () => {
  let finish = () => {};
  const { open, set } = await setup(
    (s) => {
      finish = () => void s.write(OK);
    },
    { public: true },
    join(tempFolder(), "app.sock"),
  );
  let reject!: () => void;
  const spy = vi.spyOn(apphost, "connectSafeUnixSocket").mockImplementationOnce(async () => {
    set([], { public: false });
    return new Promise<Socket>((_, fail) => {
      reject = () => fail(new Error("gone"));
    });
  });
  onTestFinished(() => spy.mockRestore());
  const c = open();
  c.send(get);
  expect(await c.status()).toBe(403);
  set();
  c.send(get);
  await pause();
  reject();
  await pause();
  finish();
  expect(await c.status()).toBe(200);
});

it("a private request remains valid as its share no longer needs proof", async () => {
  let active: Socket | undefined;
  const { grants, access, open } = await setup((s) => {
    active = s;
  }, {});
  const p = new MachinePolicy({
    grants,
    access,
    reach: { authority: () => true, replace() {} },
    close() {},
    sync: async () => {},
    log() {},
  });
  onTestFinished(() => p.clear());
  const apply = async (revision: number, needsPasskey: boolean) => {
    const issuedAt = Date.now();
    const a = needsPasskey ? { ...plain, passkeyAfter: now - 100, passkeyBefore: now } : plain;
    const view = {
      tables: [
        {
          cardId,
          public: false,
          tunnelHosts: [hostname],
          rows: [{ ...row, level: "view" as const, needsPasskey }],
        },
      ],
      places: [],
      peers: [],
      revoked: [],
    };
    expect(
      await p.apply(
        {
          issuedAt,
          revision,
          expiresAt: issuedAt + 30000,
          cards: [{ cardId, audiences: [a] }],
          teamDomain: team,
          peers: [],
          revoked: [],
          transitions: [],
        },
        view,
      ),
    ).toBe(true);
  };
  await apply(1, true);
  const c = open();
  const req = get + "\r\n" + ACCESS_TOKEN_HEADER + ": " + (await signed("app"));
  c.send(req);
  await until(() => !!active);
  const first = active!;
  await apply(2, false);
  const second = open();
  second.send(req);
  await until(() => active !== first);
  active!.write(OK);
  expect(await second.status()).toBe(200);
  if (!first.destroyed) first.write(OK);
  expect(await c.status()).toBe(200);
});

it("a signed-in stream on a private card made public ends at global sign-out", async () => {
  let app: Socket | undefined;
  const { grants, access, open, set } = await setup((s) => {
    app = s;
    s.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  }, {});
  set([row]);
  access.replace(team, [{ cardId, audiences: [plain] }]);
  const c = open();
  c.send(upgrade + "\r\n" + ACCESS_TOKEN_HEADER + ": " + (await signed("app")));
  expect(await c.status()).toBe(101);
  set([row], { public: true });
  expect(grants.get(cardId)?.public).toBe(true);
  access.replace(team, [{ cardId, audiences: [{ ...plain, signedOutAt: now }] }]);
  await pause();
  expect(app!.destroyed).toBe(true);
});

it("an answer that the visitor still reads ends with the access, also when the app sent all of it", async () => {
  const size = 40_000_000;
  const { open, set } = await setup((s) =>
    s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${size}\r\n\r\n${"x".repeat(size)}`),
  );
  const c = open();
  c.send(get);
  expect(await c.status()).toBe(200);
  c.socket.pause();
  await pause();
  set([], { public: false });
  c.socket.resume();
  await until(() => c.socket.destroyed, "the end of the connection");
  expect(c.text().length).toBeLessThan(size);
});

it("an incomplete long answer ends without another status", async () => {
  const { open, lines } = await setup((s) => {
    s.write("HTTP/1.1 200 OK\r\nContent-Length: 200\r\n\r\nfirst");
    setTimeout(() => s.end(), 30);
  });
  const c = open();
  c.send(get);
  expect(await c.status()).toBe(200);
  await until(() => c.socket.destroyed, "end of truncated answer");
  expect(c.text().match(/HTTP\/1.1 \d+/g)).toEqual(["HTTP/1.1 200"]);
  expect(c.text().endsWith("first")).toBe(true);
  expect(lines.length).toBe(1);
});

it("an accepted upgrade waiting for its first byte gets a refusal on loss of view", async () => {
  let active = false;
  const { open, set } = await setup(() => (active = true));
  const c = open();
  c.send(upgrade);
  await until(() => active);
  set([], { public: false });
  expect(await c.status()).toBe(403);
});

it("the app's reason, body, URL, and headers do not appear in the log", async () => {
  const { open, lines } = await setup((s) =>
    s.end("HTTP/1.1 200 AppMarker\r\nContent-Length: 100\r\nX-Log: AppMarker\r\n\r\nAppMarker"),
  );
  const c = open();
  c.send("OPTIONS /VisitorMarker HTTP/1.1\r\nX-Log: VisitorMarker");
  await until(() => c.socket.destroyed);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("OPTIONS");
  expect(lines[0]).not.toMatch(/Marker|example|127\.0/);
});

it("a single application's ordinary login disappears while another remains", async () => {
  let connected = false,
    closed = false;
  const { open, access, set } = await setup((s) => {
    connected = true;
    s.once("close", () => (closed = true));
  }, {});
  set([row]);
  const other = { ...plain, aud: "other" };
  access.replace(team, [{ cardId, audiences: [plain, other] }]);
  const c = open();
  c.send(get + "\r\n" + ACCESS_TOKEN_HEADER + ": " + (await signed("app")));
  await until(() => connected);
  access.replace(team, [{ cardId, audiences: [other] }]);
  await until(() => closed);
  expect(await c.status()).toBe(403);
});

it("takes the headers of one connection off in both directions, and none that the app trusts", async () => {
  let head = "";
  const { open } = await setup((s, text) => {
    head = text.toLowerCase();
    s.end("HTTP/1.1 200 OK\r\nConnection: Upgrade\r\nUpgrade: h2c\r\nContent-Length: 2\r\n\r\nok");
  });
  const c = open();
  const named = "Connection: keep-alive, X-Local, Cf-Ray, X-Forwarded-For, Host, Content-Length";
  c.send(
    `POST /x HTTP/1.1\r\n${named}\r\nX-Local: hop\r\nTE: trailers\r\nCf-Ray: 1\r\nX-Forwarded-For: 2`,
    "hello",
  );
  expect(await c.status()).toBe(200);
  expect(c.text().toLowerCase()).not.toContain("upgrade");
  expect(head).not.toMatch(/x-local|\nte:|keep-alive/);
  for (const kept of ["cf-ray: 1", "x-forwarded-for: 2", "host: app.example.com", "content-length: 5"])
    expect(head).toContain(kept);
  c.send(`${upgrade}, X-Local\r\nX-Local: hop`.replace("upgrade\r\nupgrade", "upgrade, X-Local\r\nupgrade"));
  await until(() => head.startsWith("get /ws"), "the upgrade");
  expect(head).toMatch(/\nconnection: upgrade\r\n/);
  expect(head).toContain("upgrade: websocket");
});

describe("the page of a shared dev server, which gets another host than its visitor asked for", () => {
  const shared = async () => {
    const app = createServer((socket) => void socket.on("error", () => {}));
    app.listen({ port: 0, host: "127.0.0.1" });
    await once(app, "listening");
    onTestFinished(() => void app.close());
    const service = { kind: "port" as const, port: (app.address() as { port: number }).port };
    const grants = new GrantTable();
    const set = (open: boolean) =>
      grants.replace([{ cardId, public: open, tunnelHosts: [hostname], rows: [] } as never], "h");
    set(true);
    const gate = await tunnelGate(
      grants,
      new AccessTable(),
      () => [{ plugin: "localhost", kind: "tunnel", cardId, hostname, service, httpHostHeader: "localhost" }],
      0,
      () => jwks,
    );
    onTestFinished(() => gate.stop());
    const client = caller(gate.port);
    const page = async () => {
      await until(() => client.text().includes("</html>"), "the page");
      return client.text();
    };
    return { app, set, client, page };
  };
  const get = `GET /a HTTP/1.1\r\naccept: text/html\r\n${ACCESS_TOKEN_HEADER}: x`;

  it("names the address of the visitor when nothing listens", async () => {
    const { app, client, page } = await shared();
    app.close();
    await once(app, "close");
    client.send(get);
    expect(await client.status()).toBe(502);
    expect(await page()).toContain(`<p class="host">${hostname}</p>`);
  });

  it("comes back to that address when the access ends in the middle of a request", async () => {
    const { app, set, client, page } = await shared();
    const reached = new Promise<string>((resolve) =>
      app.once("connection", (socket: Socket) => socket.once("data", (data) => resolve(String(data)))),
    );
    client.send(get);
    // The app itself still gets the host that it asks for, and the public one beside it.
    const head = (await reached).toLowerCase();
    expect(head).toContain("\r\nhost: localhost\r\n");
    expect(head).toContain(`\r\nx-forwarded-host: ${hostname}\r\n`);
    set(false);
    expect(await client.status()).toBe(403);
    expect(await page()).toContain(`returnTo=${encodeURIComponent(`https://${hostname}/a`)}`);
  });
});

it("asks for a new login, and not for another account, when a passkey login is too old", async () => {
  const { access, open, set } = await setup((socket) => socket.write(OK), { public: false });
  set([{ ...owner, externalId: "ann@x.io", level: "view", needsPasskey: true }]);
  const paths = [{ hostname, path: "/own", aud: "own" }];
  access.replace(team, [{ cardId, audiences: [proof as never], paths }]);
  const client = open();
  const page = async (path: string, email: string, at: number) => {
    const token = await new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(`https://${team}`)
      .setAudience("app")
      .setIssuedAt(at)
      .setExpirationTime(now + 300)
      .sign(privateKey);
    client.send(`GET ${path} HTTP/1.1\r\naccept: text/html\r\n${ACCESS_TOKEN_HEADER}: ${token}`);
    const status = await client.status();
    if (status === 200) return [status];
    await until(() => client.text().includes("</html>"), "the page");
    const kind = /x-kitshn-page: (\S+)/.exec(client.text())?.[1];
    return [status, kind, client.text().includes("/cdn-cgi/access/logout?returnTo=")];
  };
  expect(await page("/", "ann@x.io", now - 50)).toEqual([200]);
  expect(await page("/", "ann@x.io", now - 500)).toEqual([403, "old-login", true]);
  expect(await page("/", "eve@x.io", now - 500)).toEqual([403, "private", true]);
  // A path with a login of its own: a login that does not count there gets the button too.
  expect(await page("/own", "ann@x.io", now - 50)).toEqual([403, "private", true]);
});

it("gives a refused browser a page that names only its own account, and a program the bare status", async () => {
  const { access, app, open, set } = await setup((socket) => socket.write(OK), { public: false });
  set([{ ...owner, externalId: "ann@x.io", level: "view", needsPasskey: false }]);
  access.replace(team, [{ cardId, audiences: [proof as never], paths: [] }]);
  const login = (email: string) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(`https://${team}`)
      .setAudience("app")
      .setIssuedAt(now - 10)
      .setExpirationTime(now + 300)
      .sign(privateKey);
  const client = open();
  const page = async (path: string, ...headers: string[]) => {
    client.send([`GET ${path} HTTP/1.1`, "accept: text/html,*/*;q=0.8", ...headers].join("\r\n"));
    const status = await client.status();
    await until(() => client.text().includes("</html>"), "the page");
    return [status, client.text()] as const;
  };
  const back = (path: string) => `returnTo=${encodeURIComponent(`https://${hostname}${path}`)}`;
  const eve = `${ACCESS_TOKEN_HEADER}: ${await login("eve@x.io")}`;

  const [status, text] = await page("/a?b=1", eve);
  expect(status).toBe(403);
  expect(text).toContain("x-kitshn-page: private");
  expect(text).toContain("Signed in as <b>eve@x.io</b>");
  expect(text).toContain(back("/a?b=1"));
  expect(text).not.toContain("ann@");
  // Two slashes name no other host.
  expect((await page("//evil.example/", eve))[1]).toContain(back("/evil.example/"));
  expect((await page("/"))[1]).not.toMatch(/Signed in as|logout/);

  client.send(`GET / HTTP/1.1\r\n${eve}`);
  expect(await client.status()).toBe(403);
  expect(client.text()).not.toContain("html");

  app.close();
  await once(app, "close");
  const ann = `${ACCESS_TOKEN_HEADER}: ${await login("ann@x.io")}`;
  expect(await page("/", ann)).toEqual([502, expect.stringContaining("The kitchen is closed")]);
});
