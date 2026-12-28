import { SITE_ANSWER_HEADER, SITE_CALL_HEADER, personalScope, type SiteCall } from "@kitshn/core/active-site";
import { Database } from "bun:sqlite";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { mkdirSync, readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vitest";
import { AccessTable, GrantTable, type PlacedGrants } from "./grants.ts";
import { PluginHost } from "./plugin.ts";
import { MachineSiteBackend, siteDataOf, visitOf } from "./plugins/site-active.ts";
import { siteFolderOf, sitePlugin, siteSocketOf } from "./plugins/site.ts";
import { publishSubmission, siteCalls } from "./site-calls.ts";
import { machineOps } from "./machine-ops.ts";
import { C, owner, tempFolder, until } from "./testkit.ts";
import { tunnelGate } from "./tunnel-gate.ts";

/** A Site on this machine and the kitshn behind it: what stays here, what goes there, and what a visitor gets without it. */

const TEAM = "team.example.com";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });
const token = (email: string, aud = "aud") =>
  new SignJWT({ email })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(`https://${TEAM}`)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

const CONFIG = {
  state: true,
  kv: true,
  live: true,
  uploads: { enabled: true, create: "use" },
  hooks: { go: { target: { kind: "card", cardId: "app", path: "/in" } } },
  inbound: {
    in: {
      auth: { secretStore: { storeId: "vault", key: "K" } },
      target: { kind: "collection", collection: "notes" },
    },
  },
  collections: { notes: { rules: { read: "view", create: "use", update: "author", delete: "author" } } },
};
const PERSON = { principalId: "ana", name: "Ana", kind: "identity", sets: ["all:people"] };

type Answer = (path: string, request: Request) => Response | Promise<Response>;

async function board(answer: Answer = () => new Response("down", { status: 502 })) {
  const data = tempFolder();
  const id = C("board");
  const grants = new GrantTable();
  const access = new AccessTable();
  access.replace(TEAM, [
    {
      cardId: id,
      audiences: [
        { aud: "aud", passkey: false },
        { aud: "aud-passkey", passkey: true },
      ],
    },
  ]);
  /** `people`: whether kitshn says yet who stands behind the logins. */
  const grant = (people: boolean, person: object = PERSON) =>
    grants.replace(
      [
        {
          cardId: id,
          public: true,
          rows: ["laptop", "phone"].map((name) => ({
            leafId: name,
            verifier: "person",
            externalId: `${name}@x.io`,
            level: "use",
            needsPasskey: false,
          })),
          activeSite: {
            config: CONFIG,
            everyoneLevel: "view",
            paused: false,
            logins: { plain: true, passkey: true },
            ...(people ? { people: { laptop: person, phone: person } } : {}),
          },
        } as unknown as PlacedGrants,
      ],
      people ? "with " + JSON.stringify(person) : "without",
    );
  grant(true);
  const sent: { path: string; request: Request; text: string }[] = [];
  const fetcher = (async (input: URL, init: RequestInit) => {
    const request = new Request(input.href, init);
    sent.push({ path: input.pathname, request, text: await request.clone().text() });
    return answer(input.pathname, request);
  }) as unknown as typeof fetch;
  const events = { takes: true as boolean | null };
  const identity = { server: "https://kit.example.com", clientId: "m", clientSecret: "s" };
  const plugin = sitePlugin({
    data,
    grants,
    access,
    keys: () => jwks,
    calls: siteCalls(identity, () => {}, fetcher),
    events: {
      takes: () => events.takes,
      publish: (event) => publishSubmission(machineOps(identity, fetcher), event),
    },
  });
  const host = new PluginHost([plugin]);
  onTestFinished(() => void host.call("site.remove", { cardId: id, caller: owner, input: {} }));
  // A release folder is all that a Site needs to serve.
  const folder = tempFolder();
  mkdirSync(`${folder}/x`);
  const tar = Bun.spawn(["tar", "-czf", "-", "-C", folder, "."], { stdout: "pipe" });
  const bytes = new Uint8Array(await new Response(tar.stdout).arrayBuffer());
  const route = host.session("site.deploy_bundle");
  if (route.kind !== "builtIn") throw new Error("no built-in Session op");
  const done = await route.open(
    { cardId: id, caller: owner, input: { hostnames: ["board.example.com"] } },
    {
      write: async () => {},
      stdin: (async function* () {
        yield new TextEncoder().encode('{"env":{}}\n');
        yield bytes;
      })(),
      signal: new AbortController().signal,
    },
  );
  expect(done.code).toBe(0);
  const call = async (path: string, login: string | null, init: RequestInit = {}) => {
    const response = await fetch(`http://site/_kitshn/${path}`, {
      method: "POST",
      redirect: "manual",
      ...init,
      headers: {
        host: "board.example.com",
        "x-forwarded-proto": "https",
        origin: "https://board.example.com",
        "x-kitshn-requested": "1",
        "content-type": "application/json",
        cookie: `theme=dark${login === null ? "" : `; __Host-kitshn-login-token=${login}`}`,
        ...(init.headers as Record<string, string>),
      },
      unix: siteSocketOf(data, id),
    } as RequestInit);
    const text = await response.text();
    const body = text.startsWith("{") ? (JSON.parse(text) as Record<string, any>) : text;
    return { status: response.status, headers: response.headers, body: body as Record<string, any> };
  };
  const post = (path: string, login: string | null, value: unknown, headers = {}) =>
    call(path, login, { body: JSON.stringify(value), headers });
  return { data, id, grants, access, grant, sent, events, plugin, host, call, post };
}

const callOf = (request: Request) => JSON.parse(atob(request.headers.get(SITE_CALL_HEADER)!)) as SiteCall;
const answered = (value: unknown, status = 200, headers = {}) =>
  Response.json(value, { status, headers: { [SITE_ANSWER_HEADER]: "1", ...headers } });

describe("a Site on a machine and its kitshn", () => {
  it("shows no address as a name, also with a kitshn that sends one or none", async () => {
    const site = await board();
    const login = await token("laptop@x.io");
    const name = async () => (await site.call("me", login, { method: "GET" })).body["name"];
    expect(await name()).toBe("Ana");
    site.grant(true, { ...PERSON, name: "danna (47)" });
    expect(await name()).toBe("danna (47)");
    site.grant(true, { ...PERSON, name: "laptop@x.io" });
    expect(await name()).toBe("laptop");
    site.grant(false);
    expect(await name()).toBe("laptop");
  });

  it("passes on no cookie whose name only looks like the one of a login", async () => {
    const site = await board(() => answered({ status: "delivered" }));
    const cookie = `\u00a0__Host-kitshn-login-token=${await token("laptop@x.io")}; \t__Host-kitshn-passkey-token=mine`;
    await site.post("hook/go", null, { a: 1 }, { cookie });
    expect(callOf(site.sent.at(-1)!.request).headers["cookie"]).toBe("__Host-kitshn-passkey-token=mine");
  });

  it("passes on a hook with the login alone, and keeps rows, keys and cookies here", async () => {
    const site = await board(() =>
      answered({ status: "delivered" }, 200, {
        "set-cookie": "CF_Authorization=of-the-machine; Path=/",
      }),
    );
    const login = await token("laptop@x.io");
    expect((await site.post("data/notes", login, { text: "private" })).status).toBe(201);
    expect((await site.call("state", null, { method: "GET" })).status).toBe(200);
    site.events.takes = false;
    expect(site.sent.filter(({ path }) => path === "/connect/site")).toEqual([]);

    const hook = await site.post("hook/go", login, { a: 1 });
    expect([hook.status, hook.body]).toEqual([200, { status: "delivered" }]);
    expect(hook.headers.get("set-cookie")).toBeNull();
    const { request, text } = site.sent.at(-1)!;
    expect(text).toBe('{"a":1}');
    expect(request.headers.get("cf-access-client-id")).toBe("m");
    const passed = callOf(request);
    expect(passed).toMatchObject({
      cardId: "board",
      url: "https://board.example.com/_kitshn/hook/go",
      method: "POST",
      headers: { cookie: `__Host-kitshn-login-token=${login}`, origin: "https://board.example.com" },
    });
    expect(JSON.stringify(passed)).not.toContain("theme");
    // Which recovery it is decides where it goes.
    await site.post("recovery/prepare", login, { action: "hook", name: "go" });
    expect(site.sent.at(-1)!.text).toBe('{"action":"hook","name":"go"}');
    const before = site.sent.length;
    const row = await site.post("recovery/prepare", login, { action: "create", name: "notes" });
    expect([row.status, site.sent.length]).toEqual([200, before]);
    expect((await site.call("me", login, { method: "GET" })).body).toMatchObject({
      ...PERSON,
      leafId: "laptop",
      recovery: { actions: expect.arrayContaining(["row.create"]) },
    });
  });

  it("says whether a call can have arrived when kitshn does not answer", async () => {
    let answer: Answer = () => new Response("down", { status: 502 });
    const site = await board((path, request) => answer(path, request));
    const login = await token("laptop@x.io");
    const hook = async () => {
      const { status, headers, body } = await site.post("hook/go", login, {});
      return [status, body["error"].code, headers.get("retry-after")];
    };
    // The hook can have gone out before the answer got lost.
    expect(await hook()).toEqual([502, "unconfirmed", "10"]);
    answer = () => Promise.reject(new Error("The socket connection was closed unexpectedly."));
    expect(await hook()).toEqual([502, "unconfirmed", "10"]);
    // The daily limit of Cloudflare, or no way to kitshn at all.
    answer = () => new Response("<html>1027</html>", { status: 429 });
    expect(await hook()).toEqual([503, "kitshn-away", "10"]);
    answer = () => Promise.reject(Object.assign(new Error("no"), { code: "ConnectionRefused" }));
    expect(await hook()).toEqual([503, "kitshn-away", "10"]);
    // Its own data goes on, until this machine can no longer know who still has access.
    expect((await site.post("data/notes", login, {})).status).toBe(201);
    site.grants.authority = () => false;
    const state = await site.call("state", login, { method: "GET" });
    expect([state.status, state.body["error"].code]).toEqual([503, "kitshn-away"]);
  });

  it("writes the row of a webhook here once kitshn knows its secret, and nothing without an answer", async () => {
    let up = true;
    const site = await board((_path, request) =>
      up
        ? Response.json({ matches: callOf(request).webhook?.token === "right" })
        : new Response("<html>limit</html>", { status: 429 }),
    );
    site.events.takes = false;
    const send = (secret: string) =>
      site.post("in/in", null, { text: "private" }, { authorization: `Bearer ${secret}` });
    expect((await send("right")).status).toBe(201);
    expect((await send("wrong")).status).toBe(401);
    // kitshn hears the secret and the name of the webhook, and nothing of what came with it.
    expect(site.sent.map(({ request, text }) => [callOf(request).webhook?.name, text])).toEqual([
      ["in", ""],
      ["in", ""],
    ]);
    up = false;
    expect((await send("right")).status).toBe(503);
    const { body } = await site.call("data/notes", null, { method: "GET" });
    expect(body["rows"]).toHaveLength(1);
  });

  it("gets a webhook through its tunnel only where everybody may read, as Access does at Cloudflare", async () => {
    const site = await board((_, request) =>
      Response.json({ matches: callOf(request).webhook?.token === "right" }),
    );
    const hostname = "board.example.com";
    const service = { kind: "unix" as const, path: siteSocketOf(site.data, site.id) };
    const route = { plugin: "site", kind: "tunnel" as const, cardId: site.id, hostname, service };
    const gate = await tunnelGate(
      site.grants,
      site.access,
      () => [route],
      0,
      () => jwks,
    );
    onTestFinished(() => gate.stop());
    const table = site.grants.get(site.id)!;
    const send = async (isPublic: boolean, secret: string) => {
      const activeSite = { ...table.activeSite!, everyoneLevel: isPublic ? ("view" as const) : null };
      const tunnelHosts = [hostname];
      site.grants.replace([{ ...table, public: isPublic, activeSite, tunnelHosts }], `${isPublic}`);
      const response = await fetch(`http://127.0.0.1:${gate.port}/_kitshn/in/in`, {
        method: "POST",
        headers: {
          host: hostname,
          "x-forwarded-proto": "https",
          "content-type": "application/json",
          authorization: `Bearer ${secret}`,
        },
        body: '{"text":"hi"}',
        keepalive: false,
      });
      return response.status;
    };
    expect([await send(true, "wrong"), await send(true, "right")]).toEqual([401, 201]);
    const asked = site.sent.length;
    expect(await send(false, "right")).toBe(403);
    expect(site.sent).toHaveLength(asked);
  });

  it("lets no login from before Sign out everywhere in, and ends its live page", async () => {
    const site = await board();
    const old = { plain: await token("laptop@x.io"), passkey: await token("laptop@x.io", "aud-passkey") };
    const note = async (login: string) => (await site.post("data/notes", login, {})).status;
    const origin = "http://board.example.com";
    const headers = { host: "board.example.com", origin, cookie: `__Host-kitshn-login-token=${old.plain}` };
    const live = new WebSocket(`ws+unix://${siteSocketOf(site.data, site.id)}:/_kitshn/live`, {
      headers,
    } as never);
    const ended = new Promise((resolve) => (live.onclose = () => resolve("ended")));
    await new Promise((resolve) => (live.onmessage = resolve));
    expect([await note(old.plain), await note(old.passkey)]).toEqual([201, 201]);
    const signedOutAt = Math.floor(Date.now() / 1000) + 1;
    const audiences = [
      { aud: "aud", passkey: false, signedOutAt },
      { aud: "aud-passkey", passkey: true, signedOutAt },
    ];
    site.access.replace(TEAM, [{ cardId: site.id, audiences }]);
    expect(await ended).toBe("ended");
    expect([await note(old.plain), await note(old.passkey)]).toEqual([401, 401]);
    expect((await site.call("me", old.plain, { method: "GET" })).body["signedIn"]).toBe(false);
    await until(() => Date.now() / 1000 >= signedOutAt);
    expect(await note(await token("laptop@x.io"))).toBe(201);
  });

  it("ends a live page when somebody loses the Site, and not when only its address changes", async () => {
    const site = await board();
    const cookie = `__Host-kitshn-login-token=${await token("laptop@x.io")}`;
    const headers = { host: "board.example.com", origin: "http://board.example.com", cookie };
    const live = new WebSocket(`ws+unix://${siteSocketOf(site.data, site.id)}:/_kitshn/live`, {
      headers,
    } as never);
    let ended = false;
    live.onclose = () => (ended = true);
    await new Promise((resolve) => (live.onmessage = resolve));
    const table = site.grants.get(site.id)!;
    site.grants.replace([{ ...table, tunnelHosts: ["other.example.com"] }], "2");
    await Bun.sleep(80);
    expect(ended).toBe(false);
    site.grants.replace([{ ...table, rows: [] }], "3");
    await until(() => ended);
  });

  it("shows a reader of a private Site the way to the passkey, and asks kitshn nothing for a Site without hooks", async () => {
    const site = await board();
    const table = site.grants.get(site.id)!;
    const laptop = table.rows.filter(({ leafId }) => leafId === "laptop");
    const rows = laptop.flatMap((row) => [
      { ...row, level: "view" as const },
      { ...row, needsPasskey: true },
    ]);
    const { hooks: _, ...config } = CONFIG;
    const logins = { plain: false, passkey: true };
    const activeSite = { ...table.activeSite!, config, everyoneLevel: null, logins };
    site.grants.replace([{ ...table, public: false, rows, activeSite }], "private");
    const refused = await site.post("data/notes", await token("laptop@x.io"), {});
    expect(refused).toMatchObject({ status: 401, body: { error: { code: "passkey" } } });
    expect(refused.body["login"]).toBe("/_kitshn/login/passkey");
    expect((await site.post("data/notes", await token("laptop@x.io", "aud-passkey"), {})).status).toBe(201);
    const before = site.sent.filter(({ path }) => path === "/connect/site").length;
    for (const path of ["hook/go", "op/go", "notify", "delivery/x"]) await site.post(path, null, {});
    expect(site.sent.filter(({ path }) => path === "/connect/site")).toHaveLength(before);
  });

  it("brings back no personal key that the person deleted", async () => {
    const folder = tempFolder();
    const put = (backend: MachineSiteBackend, id: string, value: string) =>
      backend.write({
        scope: personalScope(id),
        key: "color",
        change: { kind: "put", value },
        ifMatch: null,
        by: id,
      });
    const first = new MachineSiteBackend(folder, C("board"));
    await put(first, "laptop", "blue");
    await put(first, "phone", "red");
    first.adopt("laptop", "ana");
    first.adopt("phone", "ana");
    expect(await first.read(personalScope("ana"), "color")).toMatchObject({ value: "blue" });
    first.data.sql.all("DELETE FROM kv WHERE scope = ?", personalScope("ana"));
    first.close();
    // After a restart the daemon looks at each login again.
    const second = new MachineSiteBackend(folder, C("board"));
    onTestFinished(() => second.close());
    second.adopt("phone", "ana");
    expect((await second.read(personalScope("ana"), "color"))?.value ?? null).toBeNull();
    expect(second.data.sql.all("SELECT value_json FROM kv")).toEqual([{ value_json: '"red"' }]);
  });

  it("gives a person what the login that they use wrote before", async () => {
    const site = await board();
    site.events.takes = false;
    site.grant(false);
    const laptop = await token("laptop@x.io");
    const phone = await token("phone@x.io");
    const made = await site.post("data/notes?id=old", laptop, { text: "mine" });
    expect(made.body).toMatchObject({ createdBy: "laptop" });
    const put = { method: "PUT", body: '"blue"' };
    expect((await site.call("kv/me/color", laptop, put)).status).toBe(200);
    site.grant(true);
    const edit = { method: "PATCH", body: '{"text":"still mine"}' };
    expect((await site.call("data/notes/old", phone, edit)).status).toBe(403);
    expect(await site.call("data/notes/old", laptop, edit)).toMatchObject({
      status: 200,
      body: { createdBy: "ana" },
    });
    // From now on it belongs to the person, on each login.
    expect((await site.call("data/notes/old", phone, edit)).status).toBe(200);
    expect((await site.call("kv/me/color", phone, { method: "GET" })).body).toMatchObject({ value: "blue" });
  });

  it("tells kitshn of a new row or file only while somebody wants it, and again until it arrives", async () => {
    let answer: () => Response = () => new Response("down", { status: 502 });
    const site = await board(() => answer());
    const login = await token("laptop@x.io");
    const events = () =>
      site.sent
        .filter(({ path }) => path === "/op/events.publish")
        .map(({ text }) => JSON.parse(text) as Record<string, unknown>);
    site.events.takes = false;
    await site.post("data/notes?id=unwanted", login, {});
    // Without kitshn it waits in site.db, also over a restart of the daemon.
    site.events.takes = null;
    await site.post("data/notes?id=one", login, {});
    site.plugin.drain();
    expect(events()).toEqual([]);
    site.events.takes = true;
    site.plugin.drain();
    await until(() => events().length === 1);
    const one = { type: "site.submitted", subject: "board", data: { collection: "notes", rowId: "one" } };
    expect(events()).toMatchObject([one]);
    // It did not arrive, so it goes first again a minute later, under the same id. Then the file behind it.
    answer = () => Response.json({ ok: true, data: { id: "e", deliveries: 1, skipped: 0 } });
    const file = await site.call("uploads?filename=scan.pdf", login, {
      body: "%PDF",
      headers: { "content-type": "application/pdf", "content-length": "4" },
    });
    expect([file.status, events().length]).toEqual([201, 1]);
    const db = new Database(`${siteDataOf(siteFolderOf(site.data, site.id))}/site.db`);
    db.run("UPDATE site_outbox SET due = 0");
    db.close();
    site.plugin.drain();
    await until(() => events().length === 3);
    const uploadId = String(file.body["id"]);
    expect(events()[1]).toEqual(events()[0]!);
    expect(events()[2]).toMatchObject({ type: "site.uploaded", data: { uploadId, filename: "scan.pdf" } });
    // Its handler on this machine reads the bytes from the folder of the Site.
    expect(readFileSync(site.plugin.uploadFile(site.id, uploadId)!, "utf8")).toBe("%PDF");
    expect(site.plugin.uploadFile(site.id, "gone")).toBeNull();
  });

  it("ends an event only when kitshn itself refuses it, and keeps it over a spent day", async () => {
    const refusal = (status: number, code: string) =>
      Response.json({ ok: false, error: { code, message: "Any words." } }, { status });
    const login = await token("laptop@x.io");
    for (const [why, answer, waits] of [
      ["the day is spent", () => refusal(429, "budget"), "midnight"],
      ["the daily limit of Cloudflare", () => new Response("<html>1027</html>", { status: 429 }), "a minute"],
      ["Access", () => new Response("<html></html>", { status: 403 }), "a minute"],
      ["kitshn refuses it", () => refusal(403, "refused"), "gone"],
    ] as const) {
      const site = await board(answer);
      await site.post("data/notes?id=one", login, {});
      const db = new Database(`${siteDataOf(siteFolderOf(site.data, site.id))}/site.db`);
      onTestFinished(() => db.close());
      const kept = () => {
        const [row] = db.query<{ due: number }, []>("SELECT due FROM site_outbox").all();
        if (row === undefined) return "gone";
        // Before the answer it is due at once.
        if (row.due <= Date.now()) return null;
        return row.due % 86_400_000 === 0 ? "midnight" : "a minute";
      };
      await until(() => kept() !== null);
      expect(kept(), why).toBe(waits);
    }
  });

  it("takes the passkey login of a public Site, and answers the calls of kitshn itself", async () => {
    const site = await board();
    const login = await token("laptop@x.io", "aud-passkey");
    const back = await site.call("login/passkey?next=/a", login, { method: "GET" });
    expect([back.status, back.headers.get("location")]).toEqual([302, "/a"]);
    expect(back.headers.get("set-cookie")).toContain(`__Host-kitshn-passkey-token=${login}`);
    const request = new Request("https://board.example.com/_kitshn/me", {
      headers: { cookie: `__Host-kitshn-passkey-token=${login}` },
    });
    const config = { state: true };
    const found = await visitOf(site.grants, site.access, site.id, config, request, () => jwks);
    expect(found!.visit.caller).toMatchObject({ passkey: true, principalId: "ana" });
    expect(found!.visit.logins).toEqual({ plain: true, passkey: true });

    const data = (call: string, ...args: unknown[]) =>
      site.host.call("site.data", { cardId: site.id, caller: owner, input: { call, args } });
    const key = { scope: "shared", key: "k", change: { kind: "put", value: 1 }, ifMatch: null, by: "ana" };
    expect(await data("write", key)).toMatchObject({ ok: true });
    expect(await data("read", "shared", "k")).toMatchObject({ value: 1 });
    await expect(data("runQuery", "SELECT 1", {})).rejects.toThrow();
  });
});
