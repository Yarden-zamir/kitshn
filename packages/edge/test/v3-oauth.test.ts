// Connected apps through the entry of the Worker: real signed logins, the real Durable Object, and an app that knows
// nothing but the address of the resource.
import { Buffer } from "node:buffer";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID, type MemberId } from "@kitshn/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  addMemberEdge,
  deleteMember,
  deleteWire,
  getMember,
  getMeta,
  getWire,
  leafIdOf,
  putCard,
  putMember,
  putMeta,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { askingApp } from "../src/v3/oauth/asking.ts";
import { AppConnections, sweepConnections } from "../src/v3/oauth/connections.ts";
import { forgetAppsState } from "../src/v3/oauth/http.ts";
import { APP_OPS } from "../src/v3/oauth/tools.ts";
import type { AppReview, ConnectedApp } from "@kitshn/core";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { testClock } from "./clock.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { turnOn } from "./changed-over.ts";
import { answersNew } from "./new-answers.ts";

const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  KITSHN_ZONE: "example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
  KITSHN_STORES_KEY: Buffer.alloc(32, 7).toString("base64"),
  KITSHN_V3_RECONCILE: "",
};
const origin = "https://" + settings.KITSHN_HOST;
const DAY = 86_400_000;
const MINUTE = 60_000;
const callback = "https://app.example/back";
const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  who: "owner",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

beforeEach(forgetAppsState);
afterEach(() => vi.restoreAllMocks());

type Answer = {
  ok: boolean;
  data: any;
  rpc?: object;
  askId?: string;
  error?: { code: string; message: string };
};
type Tokens = { access_token: string; refresh_token: string; expires_in: number; error?: string };

/**
 * owner controls all, dana the Room garden with the cards trip and menu, kim nothing. The card diary is in no Room of
 * dana. Everyone sees the card news.
 */
async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  const clock = testClock();
  const { sql } = state.storage;
  turnOn(state.storage);
  let map = new ProductionKitshnV3(state, settings);
  for (const id of ["owner", "dana", "kim"])
    putMember(sql, {
      kind: "leaf",
      id,
      verifier: "person",
      externalId: id + "@example.com",
      body: { name: id },
    });
  for (const id of ["garden", "attic"]) putRoom(sql, { id, parentRoomId: null, name: id });
  for (const [id, roomId] of [
    ["trip", "garden"],
    ["menu", "garden"],
    ["diary", "attic"],
    ["news", "attic"],
  ] as const)
    putCard(sql, card(id, { roomId, name: id }));
  putWire(sql, wire("w-owner", {}));
  putWire(sql, wire("w-dana", { who: "dana", targetId: "garden" }));
  putWire(sql, wire("w-news", { who: "everyone", targetKind: "card", targetId: "news", level: "view" }));
  let stub: object = map;
  const bindings = { ...settings, KITSHN: { getByName: () => stub } as unknown as V3Env["KITSHN"] };
  const send = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(origin + path, { redirect: "manual", ...init }), bindings);
  const as = async (who: string, path: string, body?: unknown, more: Record<string, string> = {}) => {
    const token = await accessToken(
      path.startsWith("/op/passkey/") ? "step" : "admin",
      { email: who + "@example.com" },
      { issuedAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 300 },
    );
    const headers = { "cf-access-jwt-assertion": token, "content-type": "application/json", ...more };
    const init = {
      headers,
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    };
    const forward = (each: Request) => worker.fetch(each, bindings);
    const login = { email: who + "@example.com" };
    const request = new Request(origin + path, init);
    return (await answersNew(request, login, (look) => look(sql), forward, "admin")) ?? send(path, init);
  };
  const op = async (who: string, name: string, input: unknown = {}, passkey = false) =>
    (await as(who, `/op/${passkey ? "passkey/" : ""}${name}`, input)).json<Answer>();
  const form = (path: string, fields: Record<string, string>) =>
    send(path, { method: "POST", body: new URLSearchParams(fields) });
  const register = async (fields: object = {}) => {
    const body = {
      client_name: "Lunch helper",
      redirect_uris: [callback],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      ...fields,
    };
    const headers = { "content-type": "application/json" };
    const answer = await send("/oauth/register", { method: "POST", headers, body: JSON.stringify(body) });
    return (await answer.json<{ client_id: string }>()).client_id;
  };
  const verifier = "v".repeat(50);
  const challenge = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url");
  /** Sends a person to the page, as an app does. Returns the request of the page. */
  const ask = async (who: string, client_id: string, changes: Record<string, string> = {}) => {
    const query = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: callback,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: origin + "/oauth/mcp",
      state: "st",
      ...changes,
    });
    const answer = await as(who, "/oauth/authorize?" + query);
    return { answer, requestId: answer.headers.get("location")?.replace("/ask/oauth-", "") ?? "" };
  };
  type Choice = { cardIds?: string[]; mode?: string; days?: number; passkey?: boolean };
  const grant = (who: string, requestId: string, { passkey = true, ...choice }: Choice = {}) =>
    op(who, "oauth.grant", { requestId, cardIds: ["trip"], mode: "see", days: 7, ...choice }, passkey);
  const trade = async (client_id: string, code: string, changes: Record<string, string> = {}) =>
    form("/oauth/token", {
      grant_type: "authorization_code",
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri: callback,
      resource: origin + "/oauth/mcp",
      ...changes,
    });
  const renew = (client_id: string, refresh_token: string) =>
    form("/oauth/token", { grant_type: "refresh_token", client_id, refresh_token });
  const call = (token: string | null, message: unknown, headers: Record<string, string> = {}) =>
    send("/oauth/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        ...(token === null ? {} : { authorization: "Bearer " + token }),
        ...headers,
      },
      body: typeof message === "string" ? message : JSON.stringify(message),
    });
  const tool = async (token: string, name: string, input: object = {}) => {
    const answer = await call(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: input },
    });
    expect(answer.status).toBe(200);
    const { result, error } = await answer.json<{ result?: { structuredContent: Answer }; error?: object }>();
    return result?.structuredContent ?? ({ ok: false, data: null, rpc: error } as Answer);
  };
  const connect = async (who = "dana", choice: Choice = {}, client?: string) => {
    const clientId = client ?? (await register());
    const { requestId } = await ask(who, clientId);
    const said = await grant(who, requestId, choice);
    if (!said.ok) throw new Error(JSON.stringify(said));
    const code = new URL(said.data.returnUrl).searchParams.get("code")!;
    const tokens = await (await trade(clientId, code)).json<Tokens>();
    if (!tokens.access_token) throw new Error(JSON.stringify(tokens));
    const connection = sql
      .exec<{ id: string; member_id: MemberId }>(
        "SELECT * FROM oauth_connections ORDER BY created_at DESC, state LIMIT 1",
      )
      .one();
    return { clientId, code, tokens, memberId: connection.member_id, connectionId: connection.id };
  };
  const status = async (token: string) =>
    (await call(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status;
  return {
    sql,
    state,
    send,
    as,
    op,
    form,
    register,
    ask,
    grant,
    trade,
    renew,
    call,
    tool,
    connect,
    status,
    advance: clock.passes,
    restart: () => void (stub = map = new ProductionKitshnV3(state, settings)),
    map: () => map,
    replace: (next: object) => void (stub = next),
    share: (who: string, more: object = {}) => ({
      targetKind: "card",
      targetId: "trip",
      who: [{ create: { verifier: "person", externalId: who } }],
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: Date.now() + DAY,
      ...more,
    }),
    yes: (who: string, askId: string) =>
      op(who, "ask.answer", {
        askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      }),
    wiresOf: (id: string) => [...loadGraph(sql).wires.values()].filter((each) => each.who === id),
  };
}
type F = Awaited<ReturnType<typeof fixture>>;
const scenario = (name: string, run: (f: F) => Promise<void>) =>
  it(name, () =>
    runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (object, state) => {
        Object.assign(object, { alarm: async () => {} });
        await run(await fixture(state));
      },
    ),
  );

// ── The switch ──────────────────────────────────────────────────────────────

const PATHS = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/oauth/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/register",
  "/oauth/token",
  "/oauth/revoke",
  "/oauth/mcp",
];

scenario("answers from the start, and an owner ends every connection and closes it", async (f) => {
  const { tokens } = await f.connect();
  expect(await f.op("dana", "oauth.set", { enabled: false })).toMatchObject({ ok: false });
  expect(await f.op("owner", "oauth.set", { enabled: false })).toMatchObject({ ok: true });
  // The Worker can believe for a minute that apps are on. A token is refused at once all the same.
  expect(await f.status(tokens.access_token)).toBe(401);
  forgetAppsState();
  for (const path of PATHS)
    for (const method of ["GET", "POST", "OPTIONS"])
      expect((await f.send(path, { method })).status, path).toBe(404);
  expect((await f.ask("dana", "x")).answer.status).toBe(404);
  expect(await f.op("dana", "oauth.set", { enabled: true })).toMatchObject({ ok: false });
  expect(await f.op("owner", "oauth.set", { enabled: true })).toMatchObject({ ok: true });
  forgetAppsState();
  expect((await f.send(PATHS[0]!)).status).toBe(200);
  expect(await f.status(tokens.access_token)).toBe(401);
});

scenario("shows the page of kitshn to a person, and the short answer to a program", async (f) => {
  const person = { headers: { accept: "text/html" } };
  const title = async (answer: Response) => [
    answer.status,
    /<h1>(.*?)<\/h1>/.exec(await answer.text())?.[1] ?? null,
  ];
  const forApps = "This address is for apps";
  expect(await title(await f.send("/oauth/mcp", person))).toEqual([405, forApps]);
  expect(await title(await f.send("/oauth/token", person))).toEqual([405, forApps]);
  expect(await title(await f.send("/oauth/mcp"))).toEqual([405, null]);
  // How to connect stays readable for both.
  expect((await f.send(PATHS[0]!, person)).headers.get("content-type")).toContain("application/json");
  const page = await f.as("dana", "/oauth/authorize?client_id=x", undefined, person.headers);
  expect(await title(page.clone())).toEqual([400, "This app cannot connect"]);
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  putMeta(f.sql, "pause_mode", "lockdown");
  forgetAppsState();
  expect(await title(await f.send(PATHS[0]!, person))).toEqual([503, "This address does not open now"]);
  putMeta(f.sql, "pause_mode", "off");
  await f.op("owner", "oauth.set", { enabled: false });
  forgetAppsState();
  expect(await title(await f.send("/oauth/mcp", person))).toEqual([404, "There is no page here"]);
});

// ── Connect and call ────────────────────────────────────────────────────────

scenario(
  "connects an app as a Member that sees its cards, what everyone sees, and nothing else",
  async (f) => {
    const clientId = await f.register();
    const before = f.sql.exec("SELECT count(*) n FROM members").one();
    const { answer, requestId } = await f.ask("dana", clientId);
    expect(answer.status).toBe(303);
    const { data } = (await f.op("dana", "oauth.review", { requestId })) as { data: AppReview };
    expect(data).toMatchObject({
      state: "pending",
      clientName: "Lunch helper",
      returnHost: "app.example",
      thisComputer: false,
      everyoneSees: 1,
    });
    // dana shares only what is in her Room. Nobody else reads the request.
    expect(data.cards.map(({ cardId }) => cardId)).toEqual(["menu", "trip"]);
    expect(data.cards[0]).toMatchObject({ days: { see: [1, 7, 30], ask: [1, 7, 30] } });
    for (const who of ["owner", "kim"])
      expect(await f.op(who, "oauth.review", { requestId })).toMatchObject({ error: { code: "not-found" } });
    const said = await f.grant("dana", requestId, { mode: "ask" });
    const url = new URL(said.data.returnUrl);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ state: "st", iss: origin });
    // An app that never comes back leaves nothing on the map.
    expect(f.sql.exec("SELECT count(*) n FROM members").one()).toEqual(before);

    const answered = await f.trade(clientId, url.searchParams.get("code")!);
    expect(answered.headers.get("cache-control")).toBe("no-store");
    const tokens = await answered.json<Tokens>();
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 600, scope: "mcp" });
    const memberId = leafOf(f);
    expect(getMember(f.sql, memberId)).toMatchObject({ verifier: "oauth", body: { name: "Lunch helper" } });
    expect(f.wiresOf(memberId).toSorted((x, y) => (x.level < y.level ? 1 : -1))).toMatchObject([
      { targetId: "trip", level: "view", ops: null, asks: null, endsAt: expect.any(Number) },
      { targetId: "trip", level: "control", ops: ["wire.set"], asks: "dana" },
    ]);
    expect(f.sql.exec("SELECT member, summary FROM changes ORDER BY id DESC LIMIT 1").one()).toEqual({
      member: "dana",
      summary: `oauth.connect ${memberId} 1 Lunch helper`,
    });

    const seen = await f.tool(tokens.access_token, "state.read");
    expect(seen.data.cards.map(({ id }: { id: string }) => id).sort()).toEqual(["news", "trip"]);
    // Nobody gave it the address of a person.
    expect(JSON.stringify(seen)).not.toContain("@example.com");
    const list = await (
      await f.call(tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" })
    ).json<any>();
    expect(list.result.tools.map(({ name }: { name: string }) => name).sort()).toEqual([...APP_OPS].sort());
    for (const name of ["card.delete", "exec.run", "oauth.grant", "member.set", "secrets.read"])
      expect(await f.tool(tokens.access_token, name)).toMatchObject({ rpc: { code: -32602 } });
    // Nothing of a code or a token is in the database.
    const stored = JSON.stringify([
      f.sql.exec("SELECT * FROM oauth_connections").toArray(),
      f.sql.exec("SELECT * FROM oauth_auth_requests").toArray(),
      f.sql.exec("SELECT * FROM command_receipts").toArray(),
    ]);
    for (const secret of [tokens.access_token, tokens.refresh_token, url.searchParams.get("code")!])
      expect(stored).not.toContain(secret.split(".")[0]!.slice(6));
  },
);
const leafOf = (f: F) =>
  f.sql.exec<{ id: MemberId }>("SELECT id FROM members WHERE verifier = 'oauth'").one().id;

scenario(
  "refuses a card that the person may not share, and gives nothing longer than they have it",
  async (f) => {
    putWire(f.sql, wire("w-dana", { who: "dana", targetId: "garden", endsAt: Date.now() + 3 * DAY }));
    putWire(f.sql, wire("w-see", { who: "dana", targetKind: "card", targetId: "diary", level: "view" }));
    const clientId = await f.register();
    const { requestId } = await f.ask("dana", clientId);
    const { data } = (await f.op("dana", "oauth.review", { requestId })) as { data: AppReview };
    expect(data.cards.map(({ cardId, days }) => [cardId, days.see])).toEqual([
      ["menu", [1]],
      ["trip", [1]],
    ]);
    for (const choice of [
      { cardIds: ["diary"], days: 1 },
      { days: 7 },
      { cardIds: ["trip", "gone"], days: 1 },
    ])
      expect(await f.grant("dana", requestId, choice)).toMatchObject({
        ok: false,
        error: { code: "refused" },
      });
    // Somebody without any card to share can still say no.
    const kim = await f.ask("kim", clientId);
    expect((await f.op("kim", "oauth.review", { requestId: kim.requestId })).data.cards).toEqual([]);
    const no = await f.op("kim", "oauth.deny", { requestId: kim.requestId });
    expect(new URL(no.data.returnUrl).search).toBe(
      `?error=access_denied&state=st&iss=${encodeURIComponent(origin)}`,
    );
    expect(await f.op("kim", "oauth.deny", { requestId: kim.requestId })).toMatchObject({ ok: false });
  },
);

scenario("names a card on which others decide, and does not offer it", async (f) => {
  putWire(f.sql, wire("w-dana", { who: "dana", targetId: "garden", asks: "owner" }));
  const { requestId } = await f.ask("dana", await f.register());
  const { data } = (await f.op("dana", "oauth.review", { requestId })) as { data: AppReview };
  expect(data.cards).toMatchObject([
    { cardId: "menu", others: true, days: { see: [], ask: [] } },
    { cardId: "trip", others: true },
  ]);
  expect(await f.grant("dana", requestId)).toMatchObject({ ok: false, error: { code: "refused" } });
});

scenario("counts a passkey of the page for ten minutes at the exchange, and only that", async (f) => {
  putWire(f.sql, wire("w-dana", { who: "dana", targetId: "garden", needsPasskey: true }));
  const clientId = await f.register();
  const { requestId } = await f.ask("dana", clientId);
  const { data } = (await f.op("dana", "oauth.review", { requestId })) as { data: AppReview };
  expect(data.cards[0]).toMatchObject({ others: false });
  expect(await f.grant("dana", requestId, { passkey: false })).toMatchObject({
    ok: false,
    error: { code: "passkey" },
  });
  const said = await f.grant("dana", requestId, { passkey: true });
  const code = new URL(said.data.returnUrl).searchParams.get("code")!;
  // As if the exchange came much later than the proof.
  f.sql.exec("UPDATE oauth_auth_requests SET proved_at = proved_at - ?", 11 * MINUTE);
  expect(await (await f.trade(clientId, code)).json()).toMatchObject({ error: "invalid_grant" });
  const { memberId } = await f.connect("dana", { passkey: true }, clientId);
  expect(f.wiresOf(memberId)).toHaveLength(1);
});

scenario("checks the right of the person again when the app comes for its token", async (f) => {
  const clientId = await f.register();
  const { requestId } = await f.ask("dana", clientId);
  const code = new URL((await f.grant("dana", requestId)).data.returnUrl).searchParams.get("code")!;
  deleteWire(f.sql, "w-dana");
  const answer = await f.trade(clientId, code);
  expect(answer.status).toBe(400);
  expect(await answer.json()).toMatchObject({ error: "invalid_grant" });
  expect(f.sql.exec("SELECT 1 FROM members WHERE verifier = 'oauth'").toArray()).toEqual([]);
});

// ── A share that an app asks for ────────────────────────────────────────────

scenario("asks its person before it shares, and the approval makes the share with a receipt", async (f) => {
  const { tokens, memberId, clientId } = await f.connect("dana", { mode: "ask" });
  const app = tokens.access_token;
  putMember(f.sql, {
    kind: "leaf",
    id: "eli",
    verifier: "person",
    externalId: "eli@example.com",
    body: { name: "Eli" },
  });
  const input = f.share("x", { who: [{ memberId: "eli" }], _intent: "Eli plans the trip with you." });
  const asked = await f.tool(app, "wire.share", input);
  expect(asked).toMatchObject({
    ok: false,
    askId: expect.any(String),
    askUrl: `${origin}/ask/${asked.askId}?request=1`,
  });
  const page = await (await f.as("dana", "/api/asks/" + asked.askId)).json<any>();
  expect(page).toMatchObject({
    names: { caller: "Lunch helper" },
    app: { host: "app.example", by: "dana", you: true },
    intent: "Eli plans the trip with you.",
  });
  expect(await f.tool(app, "ask.read", { askId: asked.askId })).toMatchObject({ data: { state: "pending" } });
  expect(await f.yes("dana", asked.askId!)).toMatchObject({ ok: true });
  const receipt = await f.tool(app, "ask.read", { askId: asked.askId });
  expect(receipt.data).toMatchObject({
    state: "approved",
    nextAction: { kind: "done" },
    changeId: expect.any(String),
  });
  expect(f.wiresOf("eli")).toHaveLength(1);
  expect(memberId).toBeTruthy();

  // Denied, and changed meanwhile.
  const denied = await f.tool(app, "wire.share", f.share("x", { who: [{ memberId: "kim" }] }));
  await f.op("dana", "ask.answer", { askId: denied.askId, answer: "deny" });
  expect((await f.tool(app, "ask.read", { askId: denied.askId })).data).toMatchObject({ state: "denied" });
  const changed = await f.tool(app, "wire.share", f.share("x", { who: [{ memberId: "kim" }], level: "use" }));
  await f.op("dana", "card.set_data", { cardId: "trip", name: "Another trip" });
  expect(await f.yes("dana", changed.askId!)).toMatchObject({ ok: false });
  expect((await f.tool(app, "ask.read", { askId: changed.askId })).data).toMatchObject({
    state: "expired",
    nextAction: { kind: "resubmit" },
  });
  expect(f.wiresOf("kim")).toEqual([]);
  // Nobody answers for a day.
  const late = await f.tool(app, "wire.share", f.share("x", { who: [{ memberId: "kim" }], endsAt: null }));
  f.advance(DAY + 1000);
  const renewed = await (await f.renew(clientId, tokens.refresh_token)).json<Tokens>();
  const said = await f.tool(renewed.access_token, "ask.read", { askId: late.askId });
  expect(said.data).toMatchObject({ state: "expired", nextAction: { kind: "stop", reason: "expired" } });
  expect(await f.yes("dana", late.askId!)).toMatchObject({ ok: false });
  // The receipts of somebody else read as missing.
  const other = await f.op("dana", "ask.read", { askId: asked.askId });
  expect(other.ok).toBe(true);
  const second = await f.connect("owner", { cardIds: ["diary"] });
  expect(await f.tool(second.tokens.access_token, "ask.read", { askId: asked.askId })).toMatchObject({
    ok: false,
    error: { code: "not-found" },
  });
});

scenario("asks for nothing that it was not given, and never approves by itself", async (f) => {
  const see = await f.connect("dana", { mode: "see" });
  const share = f.share("x", { who: [{ memberId: "kim" }] });
  expect(await f.tool(see.tokens.access_token, "wire.share", share)).toMatchObject({
    ok: false,
    error: { code: "refused" },
  });
  const ask = await f.connect("dana", { mode: "ask" });
  for (const target of ["menu", "diary", "news"])
    expect(await f.tool(ask.tokens.access_token, "wire.share", { ...share, targetId: target })).toMatchObject(
      {
        ok: false,
        error: { code: "refused" },
      },
    );
  // A new person needs somebody who manages Members, exactly as for every other Member.
  const person = await f.tool(ask.tokens.access_token, "wire.share", f.share("new@example.com"));
  expect(await (await f.as("owner", "/api/asks/" + person.askId)).json()).toMatchObject({
    rows: [{ label: "an owner", actions: ["approve", "deny"] }],
  });
  // More than its person holds is no request that anybody of the card can grant.
  expect(
    await f.tool(ask.tokens.access_token, "wire.set", {
      wireId: null,
      targetKind: "room",
      targetId: "attic",
      who: ask.memberId,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    }),
  ).toMatchObject({ ok: false, error: { code: "refused" } });
});

// ── Tokens ──────────────────────────────────────────────────────────────────

scenario("ends the connection when a code comes twice", async (f) => {
  const { clientId, code, tokens } = await f.connect();
  expect(await f.status(tokens.access_token)).toBe(200);
  expect(await (await f.trade(clientId, code)).json()).toMatchObject({ error: "invalid_grant" });
  expect(await f.status(tokens.access_token)).toBe(401);
  expect((await f.renew(clientId, tokens.refresh_token)).status).toBe(400);
  const { data } = await f.op("dana", "oauth.list");
  expect((data.apps as ConnectedApp[])[0]).toMatchObject({ ended: expect.stringContaining("came twice") });
});

scenario("spends a code only for the app, the address and the proof that it belongs to", async (f) => {
  const clientId = await f.register();
  const code = async () => {
    const { requestId } = await f.ask("dana", clientId);
    return new URL((await f.grant("dana", requestId)).data.returnUrl).searchParams.get("code")!;
  };
  const other = await f.register({ client_name: "Other" });
  const kept = await code();
  expect(await (await f.trade(other, kept)).json()).toMatchObject({ error: "invalid_grant" });
  expect((await f.trade(clientId, kept)).status).toBe(200);
  for (const wrong of [{ code_verifier: "w".repeat(50) }, { redirect_uri: "https://app.example/other" }]) {
    const spent = await code();
    expect(await (await f.trade(clientId, spent, wrong)).json()).toMatchObject({ error: "invalid_grant" });
    // Whoever sent the wrong proof holds a stolen code, so it no longer counts for anybody.
    expect((await f.trade(clientId, spent)).status).toBe(400);
  }
  const late = await code();
  f.advance(2 * MINUTE + 1000);
  expect((await f.trade(clientId, late)).status).toBe(400);
  expect(await (await f.trade(clientId, late, { resource: "https://other.example/" })).json()).toMatchObject({
    error: "invalid_target",
  });
  // The first version of the protocol names no resource, and an app may leave the address out.
  const plain = await code();
  const answer = await f.form("/oauth/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code: plain,
    code_verifier: "v".repeat(50),
  });
  expect(answer.status).toBe(200);
});

scenario("renews without outliving the connection, and gives a lost answer again", async (f) => {
  const { clientId, tokens } = await f.connect("dana", { days: 1 });
  const first = await (await f.renew(clientId, tokens.refresh_token)).json<Tokens>();
  expect(first.refresh_token).not.toBe(tokens.refresh_token);
  // Two at once, and one whose answer got lost.
  const [a, b] = await Promise.all([1, 2].map(() => f.renew(clientId, first.refresh_token)));
  const [one, two] = [await a!.json<Tokens>(), await b!.json<Tokens>()];
  expect(one).toEqual(two);
  f.advance(20_000);
  expect(await (await f.renew(clientId, first.refresh_token)).json()).toEqual(one);
  // The access token from before still counts: calls that are on their way hold it.
  expect(await f.status(first.access_token)).toBe(200);
  expect(await f.status(tokens.access_token)).toBe(401);
  // Near its end, each token ends with the connection.
  f.advance(DAY - 5 * MINUTE);
  const last = await (await f.renew(clientId, one.refresh_token)).json<Tokens>();
  expect(last.expires_in).toBeLessThan(5 * 60);
  f.advance(5 * MINUTE);
  expect(await f.status(last.access_token)).toBe(401);
  expect(await (await f.renew(clientId, last.refresh_token)).json()).toMatchObject({
    error: "invalid_grant",
  });
});

scenario(
  "ends the connection when an old renewal comes back late, and not within the 30 seconds",
  async (f) => {
    const late = await f.connect();
    const next = await (await f.renew(late.clientId, late.tokens.refresh_token)).json<Tokens>();
    f.advance(31_000);
    expect((await f.renew(late.clientId, late.tokens.refresh_token)).status).toBe(400);
    expect(await f.status(next.access_token)).toBe(401);
    expect((await f.renew(late.clientId, next.refresh_token)).status).toBe(400);

    const used = await f.connect();
    const fresh = await (await f.renew(used.clientId, used.tokens.refresh_token)).json<Tokens>();
    expect(await f.status(fresh.access_token)).toBe(200);
    // Within the 30 seconds it is a second part of the app that renewed at the same time.
    expect(await (await f.renew(used.clientId, used.tokens.refresh_token)).json()).toEqual(fresh);
    f.advance(31_000);
    expect((await f.renew(used.clientId, used.tokens.refresh_token)).status).toBe(400);
    expect(await f.status(fresh.access_token)).toBe(401);

    // An even older one.
    const old = await f.connect();
    let token = old.tokens.refresh_token;
    for (let i = 0; i < 2; i++)
      token = (await (await f.renew(old.clientId, token)).json<Tokens>()).refresh_token;
    expect((await f.renew(old.clientId, old.tokens.refresh_token)).status).toBe(400);
    expect((await f.renew(old.clientId, token)).status).toBe(400);
  },
);

scenario("gives the next pair when a restart forgot the answer, and never stores it", async (f) => {
  const { clientId, tokens } = await f.connect();
  await f.renew(clientId, tokens.refresh_token);
  f.restart();
  const next = await (await f.renew(clientId, tokens.refresh_token)).json<Tokens>();
  expect(await f.status(next.access_token)).toBe(200);
  expect(await (await f.renew(clientId, tokens.refresh_token)).json()).toEqual(next);
  expect((await f.renew(clientId, next.refresh_token)).status).toBe(200);
});

scenario("gives no renewal to an app that did not ask for one, and none to another app", async (f) => {
  const once = await f.register({ grant_types: ["authorization_code"] });
  const { tokens } = await f.connect("dana", {}, once);
  expect(tokens).not.toHaveProperty("refresh_token");
  const app = await f.connect();
  expect((await f.renew(once, app.tokens.refresh_token)).status).toBe(400);
  // Somebody who holds the token but not the app cannot end it either.
  expect((await f.renew(app.clientId, app.tokens.refresh_token)).status).toBe(200);
});

// ── The end ─────────────────────────────────────────────────────────────────

const ends: Record<string, (f: F, app: Awaited<ReturnType<F["connect"]>>) => Promise<unknown>> = {
  "its person disconnects it": (f, app) => f.op("dana", "oauth.disconnect", { memberId: app.memberId }),
  "an owner disconnects it": (f, app) => f.op("owner", "oauth.disconnect", { memberId: app.memberId }),
  "an owner deletes the Member": (f, app) => f.op("owner", "member.delete", { memberId: app.memberId }),
  "the app disconnects itself": (f, app) =>
    f.form("/oauth/revoke", { token: app.tokens.refresh_token, client_id: app.clientId }),
  "the app gives back its access token": (f, app) =>
    f.form("/oauth/revoke", { token: app.tokens.access_token }),
  "a row of the Member goes in any other way": async (f, app) => deleteMember(f.sql, app.memberId),
  "the time is up": async (f) => {
    f.advance(7 * DAY);
    f.sql.exec("DELETE FROM wires WHERE ends_at <= ?", Date.now());
    sweepConnections(f.sql, Date.now());
  },
};
for (const [name, end] of Object.entries(ends))
  scenario("loses every token and its place on the map when " + name, async (f) => {
    const app = await f.connect("dana", { mode: "ask" });
    expect(await f.status(app.tokens.access_token)).toBe(200);
    await end(f, app);
    expect(await f.status(app.tokens.access_token)).toBe(401);
    expect((await f.renew(app.clientId, app.tokens.refresh_token)).status).toBe(400);
    expect(getMember(f.sql, app.memberId)).toBeNull();
    expect(f.wiresOf(app.memberId)).toEqual([]);
    expect(f.sql.exec("SELECT state, refresh_hash FROM oauth_connections").one()).toMatchObject({
      state: expect.not.stringMatching("connected"),
      refresh_hash: null,
    });
  });

scenario("lets nobody else disconnect it", async (f) => {
  const { memberId, tokens } = await f.connect();
  for (const who of ["kim"])
    expect(await f.op(who, "oauth.disconnect", { memberId })).toMatchObject({ error: { code: "not-found" } });
  expect(await f.op("owner", "oauth.disconnect", { memberId: "dana" })).toMatchObject({
    error: { code: "not-found" },
  });
  // Revoke answers everybody the same.
  for (const token of ["garbage", tokens.access_token.slice(0, -3) + "aaa"])
    expect((await f.form("/oauth/revoke", { token })).status).toBe(200);
  expect(await f.status(tokens.access_token)).toBe(200);
});

scenario(
  "signs in again after Sign out everywhere, as the same Member with the Wires that it has",
  async (f) => {
    const { clientId, memberId, tokens } = await f.connect();
    const [given] = f.wiresOf(memberId);
    // Somebody extended the share on the map.
    const { id: wireId, ...rest } = given!;
    await f.op("owner", "wire.set", { wireId, ...rest, endsAt: Date.now() + 90 * DAY });
    f.advance(1000);
    expect((await f.as("owner", "/op/passkey/sessions/sign-out-all", {})).status).toBeLessThan(500);
    expect(getMeta(f.sql, "signed_out_at")).not.toBeNull();
    expect(await f.status(tokens.access_token)).toBe(401);
    expect((await f.renew(clientId, tokens.refresh_token)).status).toBe(400);
    expect(getMember(f.sql, memberId)).not.toBeNull();
    f.advance(1000);
    const again = await f.connect("dana", { cardIds: ["menu"] }, clientId);
    expect(again.memberId).toBe(memberId);
    expect(
      f
        .wiresOf(memberId)
        .map(({ targetId }) => targetId)
        .sort(),
    ).toEqual(["menu", "trip"]);
    // The old tokens end nothing of the new connection.
    expect((await f.renew(clientId, tokens.refresh_token)).status).toBe(400);
    expect(await f.status(again.tokens.access_token)).toBe(200);
    // After its time, the longer Wire stays on the map with the app, which has to sign in again.
    f.advance(8 * DAY);
    sweepConnections(f.sql, Date.now());
    expect(getMember(f.sql, memberId)).not.toBeNull();
    expect(getWire(f.sql, wireId)).not.toBeNull();
    expect(await f.status(again.tokens.access_token)).toBe(401);
  },
);

scenario("goes on without a Wire, and then sees what everyone sees", async (f) => {
  const { memberId, tokens } = await f.connect();
  for (const { id } of f.wiresOf(memberId)) await f.op("owner", "wire.delete", { wireId: id });
  sweepConnections(f.sql, Date.now());
  const seen = await f.tool(tokens.access_token, "state.read");
  expect(seen.data.cards.map(({ id }: { id: string }) => id)).toEqual(["news"]);
});

scenario("ends with the person who connected it", async (f) => {
  const { memberId, tokens } = await f.connect("dana", { mode: "see" });
  await f.op("owner", "wire.delete", { wireId: "w-dana" });
  // Her own access ended, and the Wire that she gave has a life of its own, like every other one.
  expect(await f.status(tokens.access_token)).toBe(200);
  expect(await f.op("owner", "member.delete", { memberId: "dana" })).toMatchObject({ ok: true });
  expect(await f.status(tokens.access_token)).toBe(401);
  expect(getMember(f.sql, memberId)).not.toBeNull();
});

// ── Pause, lockdown, strangers ──────────────────────────────────────────────

scenario("reads and renews in a Pause, connects nobody, and is closed in a lockdown", async (f) => {
  const { clientId, tokens } = await f.connect("dana", { mode: "ask" });
  const { requestId } = await f.ask("dana", clientId);
  const code = new URL((await f.grant("dana", requestId)).data.returnUrl).searchParams.get("code")!;
  const waiting = await f.ask("dana", clientId);
  putMeta(f.sql, "pause_mode", "pause");
  expect(await f.tool(tokens.access_token, "state.read")).toMatchObject({ ok: true });
  expect(
    await f.tool(tokens.access_token, "wire.share", f.share("x", { who: [{ memberId: "kim" }] })),
  ).toMatchObject({
    error: { code: "paused" },
  });
  expect((await f.trade(clientId, code)).status).toBe(503);
  expect(await f.grant("dana", waiting.requestId)).toMatchObject({ error: { code: "paused" } });
  const next = await (await f.renew(clientId, tokens.refresh_token)).json<Tokens>();
  expect(next.access_token).toBeTruthy();
  putMeta(f.sql, "pause_mode", "lockdown");
  // Also while the Worker still believes that the addresses are open.
  expect((await f.renew(clientId, next.refresh_token)).status).toBe(503);
  forgetAppsState();
  expect((await f.renew(clientId, next.refresh_token)).status).toBe(503);
  expect(await f.status(next.access_token)).toBe(503);
  expect((await f.send(PATHS[0]!)).status).toBe(503);
  putMeta(f.sql, "pause_mode", "off");
  forgetAppsState();
  // Nothing ended meanwhile.
  expect(await f.status(next.access_token)).toBe(200);
  expect((await f.trade(clientId, code)).status).toBe(200);
});

scenario("wakes the kernel for no stranger, and writes nothing for one", async (f) => {
  const { tokens } = await f.connect();
  const calls: string[] = [];
  const map = f.map() as unknown as Record<string, (...args: unknown[]) => unknown>;
  f.replace(
    new Proxy(map, {
      get: (target, name) =>
        typeof name === "string" && typeof target[name] === "function"
          ? (...args: unknown[]) => (calls.push(name), target[name]!(...args))
          : Reflect.get(target, name),
    }),
  );
  const rows = () => f.sql.exec("SELECT total_changes() n").one();
  forgetAppsState();
  const before = rows();
  const forged = tokens.access_token.slice(0, -2) + (tokens.access_token.endsWith("AA") ? "BB" : "AA");
  const clientId = await f.register();
  expect((await f.call(null, {})).status).toBe(401);
  expect((await f.call(forged, {})).status).toBe(401);
  expect((await f.call(tokens.refresh_token, {})).status).toBe(401);
  expect((await f.trade(clientId, "kocode_" + "a".repeat(54) + "." + "b".repeat(43))).status).toBe(400);
  expect((await f.renew(clientId, "garbage")).status).toBe(400);
  expect((await f.form("/oauth/revoke", { token: forged })).status).toBe(200);
  expect((await f.call(tokens.access_token, "x".repeat(65 * 1024))).status).toBe(413);
  expect((await f.call(tokens.access_token, "{")).status).toBe(400);
  expect((await f.call(tokens.access_token, {}, { "content-type": "text/plain" })).status).toBe(415);
  expect((await f.call(tokens.access_token, {}, { "mcp-protocol-version": "1999-01-01" })).status).toBe(400);
  for (const origin of ["null", "evil", "https://a.example/path"])
    expect((await f.call(tokens.access_token, {}, { origin })).status, origin).toBe(403);
  for (const [path, method] of [
    ["/oauth/mcp", "GET"],
    ["/oauth/mcp", "DELETE"],
    ["/oauth/token", "GET"],
    [PATHS[0]!, "POST"],
  ] as const)
    expect((await f.send(path, { method })).status, path).toBe(405);
  // One look at the switch for all of them.
  expect(calls).toEqual(["appsState"]);
  expect(rows()).toEqual(before);
  expect(await f.status(tokens.access_token)).toBe(200);
});

scenario("limits how often one address calls, and answers a preflight without a cookie", async (f) => {
  const { tokens } = await f.connect();
  const from = (ip: string) => f.send(PATHS[0]!, { headers: { "cf-connecting-ip": ip } });
  const statuses = [];
  for (let i = 0; i < 61; i++) statuses.push((await from("192.0.2.1")).status);
  expect(statuses.slice(0, 60)).toEqual(Array(60).fill(200));
  expect(statuses[60]).toBe(429);
  expect((await from("192.0.2.2")).status).toBe(200);
  f.advance(MINUTE + 1);
  expect((await from("192.0.2.1")).status).toBe(200);
  for (const path of PATHS) {
    const answer = await f.send(path, { method: "OPTIONS", headers: { origin: "https://app.example" } });
    expect(answer.status).toBe(204);
    expect(answer.headers.get("access-control-allow-origin")).toBe("*");
    expect(answer.headers.has("access-control-allow-credentials")).toBe(false);
  }
  const open = await f.call(null, {}, { origin: "https://app.example" });
  expect(open.headers.get("www-authenticate")).toBe(
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/oauth/mcp", scope="mcp"`,
  );
  expect(open.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  expect(await f.status(tokens.access_token)).toBe(200);
});

scenario("speaks the three versions, and answers a notification with nothing", async (f) => {
  const { tokens } = await f.connect();
  const hello = async (protocolVersion: string) => {
    const message = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion } };
    return (
      await (await f.call(tokens.access_token, message, { "mcp-protocol-version": "2025-03-26" })).json<any>()
    ).result;
  };
  for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"])
    expect((await hello(version)).protocolVersion).toBe(version);
  expect((await hello("2024-11-05")).protocolVersion).toBe("2025-11-25");
  expect((await hello("2025-11-25")).instructions).toContain("wire.share");
  const note = await f.call(tokens.access_token, { jsonrpc: "2.0", method: "notifications/initialized" });
  expect([note.status, await note.text()]).toEqual([202, ""]);
});

scenario("keeps the newest requests of a person, and lists apps only to who may see them", async (f) => {
  const clientId = await f.register();
  const ids = [];
  for (let i = 0; i < 11; i++) {
    ids.push((await f.ask("dana", clientId)).requestId);
    f.advance(10);
  }
  expect(await f.op("dana", "oauth.review", { requestId: ids[0] })).toMatchObject({ ok: false });
  expect(await f.op("dana", "oauth.review", { requestId: ids[10] })).toMatchObject({ ok: true });
  const { memberId } = await f.connect("dana", {}, clientId);
  const list = async (who: string) => (await f.op(who, "oauth.list")).data;
  expect(await list("dana")).toMatchObject({
    enabled: true,
    canSwitch: false,
    // This kitshn does not change Cloudflare, so only an owner reads what is left to do.
    address: null,
    waits: null,
    apps: [
      {
        memberId,
        name: "Lunch helper",
        host: "app.example",
        cards: 1,
        rooms: 0,
        connectedBy: "dana",
        ended: null,
      },
    ],
  });
  expect(await list("owner")).toMatchObject({
    canSwitch: true,
    waits: expect.stringContaining(origin + "/oauth/mcp"),
    apps: [{ memberId }],
  });
  expect(await list("kim")).toMatchObject({ canSwitch: false, apps: [] });
  // Whoever may disconnect every app still reads no address of somebody else.
  const [dana] = f.sql
    .exec<{ id: string }>("SELECT id FROM members WHERE external_id LIKE 'dana@%'")
    .toArray();
  putMember(f.sql, { ...getMember(f.sql, dana!.id)!, body: { name: "dana@example.com" } });
  const top = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", endsAt: null } as const;
  putWire(f.sql, { ...top, id: "ends", who: "kim", ops: ["member.delete"], asks: null, needsPasskey: false });
  expect(await list("kim")).toMatchObject({ apps: [{ memberId, connectedBy: "dana" }] });
  expect(await list("owner")).toMatchObject({ apps: [{ memberId, connectedBy: "dana@example.com" }] });
  // An app in a group has what the group has, and stays while it is in it.
  putMember(f.sql, { id: "helpers", kind: "set", body: { name: "Helpers" } });
  addMemberEdge(f.sql, "helpers", memberId);
  expect(leafIdOf(f.sql, "oauth", memberId)).toBe(memberId);
  expect(AppConnections).toBeTruthy();
});

it("tells a stranger who signs in nothing but that they are no Member", () =>
  runInDurableObject(
    (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
    async (object, state) => {
      Object.assign(object, { alarm: async () => {} });
      const f = await fixture(state);
      const { answer } = await f.ask("stranger", await f.register());
      expect(answer.status).toBe(403);
      expect(f.sql.exec("SELECT 1 FROM oauth_auth_requests").toArray()).toEqual([]);
      const plain = await f.send("/oauth/authorize?client_id=x");
      expect(plain.status).toBe(401);
    },
  ));

// ── What readers tried ──────────────────────────────────────────────────────

scenario("goes with the person whom it may ask, and Undo brings back the person but no token", async (f) => {
  const { tokens, memberId } = await f.connect("dana", { mode: "ask" });
  // A Wire of somebody else's app that asks dana still holds her.
  const other = await f.connect("owner", { cardIds: ["diary"] });
  const given = {
    targetKind: "card",
    targetId: "menu",
    who: other.memberId,
    level: "control",
    ops: ["wire.set"],
    needsPasskey: false,
    asks: "dana",
    endsAt: null,
  };
  const held = await f.op("owner", "wire.set", { ...given, wireId: null });
  expect(await f.op("owner", "member.delete", { memberId: "dana" })).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Change their approver first") },
  });
  expect(await f.status(tokens.access_token)).toBe(200);
  await f.op("owner", "wire.delete", { wireId: held.data.wireId });
  const gone = await f.op("owner", "member.delete", { memberId: "dana" });
  expect(gone).toMatchObject({ ok: true });
  expect(await f.status(tokens.access_token)).toBe(401);
  expect(f.wiresOf(memberId).filter((each) => each.asks !== null)).toEqual([]);
  expect(await f.op("owner", "change.undo", { changeId: gone.data.changeId })).toMatchObject({ ok: true });
  expect(getMember(f.sql, "dana")).not.toBeNull();
  expect(await f.status(tokens.access_token)).toBe(401);
});

scenario("an agent with the login of a person cannot confirm over MCP", async (f) => {
  const { requestId } = await f.ask("dana", await f.register());
  const answer = await f.as("dana", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "oauth.grant",
      arguments: { requestId, cardIds: ["trip"], mode: "ask", days: 30 },
    },
  });
  const body = await answer.text();
  expect(body).not.toContain("returnUrl");
});

scenario("a second part of an app that renews a moment later does not end the connection", async (f) => {
  const { clientId, tokens } = await f.connect();
  const first = await (await f.renew(clientId, tokens.refresh_token)).json<Tokens>();
  expect(await f.status(first.access_token)).toBe(200);
  f.advance(200);
  const second = await f.renew(clientId, tokens.refresh_token);
  expect(second.status).toBe(200);
  expect(await second.json<Tokens>()).toMatchObject({ refresh_token: first.refresh_token });
  expect(await f.status(first.access_token)).toBe(200);
});

scenario("an app that tries again after a restart, as told, gets on", async (f) => {
  const { clientId, tokens } = await f.connect();
  await f.renew(clientId, tokens.refresh_token);
  f.restart();
  // It tries every two seconds until it gets an answer, for longer than the 30 seconds.
  const seen: number[] = [];
  for (let i = 0; i < 16 && seen.at(-1) !== 200; i++) {
    seen.push((await f.renew(clientId, tokens.refresh_token)).status);
    f.advance(2_000);
  }
  const state = f.sql.exec("SELECT state, ended_reason FROM oauth_connections").one();
  expect(state).toMatchObject({ state: "connected" });
});

scenario("an app in a shell of its own origin can call", async (f) => {
  const { tokens } = await f.connect();
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const seen: Record<string, number> = {};
  for (const from of [
    "https://app.example",
    "http://localhost:6274",
    "chrome-extension://abcdefghijklmnop",
    "vscode-file://vscode-app",
    "tauri://localhost",
    "capacitor://localhost",
    "null",
  ])
    seen[from] = (await f.call(tokens.access_token, ping, { origin: from })).status;
  expect(Object.entries(seen).filter(([, status]) => status !== 200)).toEqual([["null", 403]]);
});

scenario(
  "the preflight of a client of the current protocol passes, and it learns the versions",
  async (f) => {
    const { tokens } = await f.connect();
    const preflight = await f.send("/oauth/mcp", {
      method: "OPTIONS",
      headers: {
        origin: "https://app.example",
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "authorization,content-type,mcp-method,mcp-name,mcp-protocol-version",
      },
    });
    const allowed = preflight.headers.get("access-control-allow-headers")!.toLowerCase().split(", ");
    const modern = await f.call(
      tokens.access_token,
      { jsonrpc: "2.0", id: 7, method: "server/discover", params: {} },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
    );
    const body = await modern.text();
    expect.soft(allowed).toContain("mcp-method");
    expect.soft(allowed).toContain("mcp-name");
    // A server of the versions before 2026-07-28 says nothing that a client takes for a newer one, so it falls back.
    expect.soft(body).toBe("");
  },
);

scenario("a lockdown says wait, and never that the token is bad", async (f) => {
  const { tokens } = await f.connect();
  expect(await f.status(tokens.access_token)).toBe(200);
  putMeta(f.sql, "pause_mode", "lockdown");
  // The Worker still believes for up to a minute that the addresses are open.
  const answer = await f.call(tokens.access_token, { jsonrpc: "2.0", id: 1, method: "ping" });
  expect(answer.status).toBe(503);
});

scenario("takes no name that a person cannot see", async (f) => {
  const name = async (client_name: string) => !!(await f.register({ client_name }));
  for (const good of ["kitshn", "  Notes  ", "Käse 2", "メモ"]) expect(await name(good), good).toBe(true);
  for (const bad of [
    "",
    " ",
    "\u3164",
    "\u2800",
    "\u00ad",
    "\u034f",
    "\u115f",
    "\ufe0f",
    "a\u202eb",
    "a\u200bb",
    "a\nb",
    "—",
  ])
    expect(await name(bad), JSON.stringify(bad)).toBe(false);
});

scenario("says what the same app keeps, and that another app has the same name", async (f) => {
  const review = async (who: string, clientId: string) => {
    const { requestId } = await f.ask(who, clientId);
    return ((await f.op(who, "oauth.review", { requestId })) as { data: AppReview }).data;
  };
  const clientId = await f.register();
  expect(await review("dana", clientId)).toMatchObject({ keeps: null, namesake: null });
  await f.connect("dana", { cardIds: ["trip"], mode: "ask" }, clientId);
  expect(await review("dana", clientId)).toMatchObject({
    keeps: { names: ["trip"], more: 0, ended: null },
    namesake: null,
  });
  // Another app that calls itself the same, in another spelling.
  const twin = await f.register({
    client_name: " lunch HELPER",
    redirect_uris: ["https://other.example/back"],
  });
  const { requestId } = await f.ask("dana", twin, { redirect_uri: "https://other.example/back" });
  const { data } = (await f.op("dana", "oauth.review", { requestId })) as { data: AppReview };
  expect(data).toMatchObject({ keeps: null, namesake: "app.example" });
  // Only the person themselves learns of it.
  expect(await review("owner", clientId)).toMatchObject({ keeps: null, namesake: null });
});

scenario("nothing but the four calls", async (f) => {
  const { tokens } = await f.connect("dana", { mode: "ask" });
  const list = await (
    await f.call(tokens.access_token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "kitshn.com/raw-body": true, "kitshn/raw-body": true, rawBody: true } },
    })
  ).json<any>();
  expect(list.result.tools.map(({ name }: { name: string }) => name).sort()).toEqual([...APP_OPS].sort());
  const outcomes: string[] = [];
  for (const name of [
    "STATE.READ",
    "oauth.grant",
    "oauth.list",
    "ask.answer",
    "ask.list",
    "member.set",
    "state.access",
    "constructor",
    "__proto__",
    " state.read",
  ]) {
    const answer = await f.tool(tokens.access_token, name);
    outcomes.push(name + ":" + JSON.stringify(answer.rpc ?? answer).slice(0, 60));
    expect(answer.ok).toBe(false);
  }
  const batch = await f.call(tokens.access_token, [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "state.read", arguments: {} } },
  ]);
  expect(batch.status).toBe(400);
  for (const method of ["resources/list", "prompts/list", "TOOLS/CALL", "completion/complete"])
    expect(await (await f.call(tokens.access_token, { jsonrpc: "2.0", id: 1, method })).json()).toMatchObject(
      {
        error: { code: -32601 },
      },
    );
});

scenario("an app sees exactly what an agent with the same Wires sees", async (f) => {
  const { memberId, tokens } = await f.connect("dana", { mode: "ask" });
  putMember(f.sql, {
    kind: "leaf",
    id: "agent",
    verifier: "person",
    externalId: "agent@example.com",
    body: { name: "agent" },
  });
  for (const { id, ...rest } of f.wiresOf(memberId))
    putWire(f.sql, { ...rest, id: id + "-2", who: "agent" } as Wire);
  const app = await f.tool(tokens.access_token, "state.read");
  const agent = await f.op("agent", "state.read");
  const ids = (each: Answer) => each.data.cards.map(({ id }: { id: string }) => id).sort();
  const members = (each: Answer) => (each.data.members ?? []).map(({ id }: { id: string }) => id).sort();
  expect(ids(app)).toEqual(ids(agent));
  expect(ids(app)).not.toHaveLength(0);
  const others = (each: Answer) => members(each).filter((id: string) => id !== memberId && id !== "agent");
  expect(others(app)).toEqual(others(agent));
});

scenario("an old refresh token of a stranger cannot delete the Wires that an owner gave", async (f) => {
  const { clientId, memberId, tokens } = await f.connect();
  await f.op("owner", "wire.set", {
    wireId: null,
    targetKind: "card",
    targetId: "diary",
    who: memberId,
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
  let token = tokens.refresh_token;
  for (let i = 0; i < 3; i++) token = (await (await f.renew(clientId, token)).json<Tokens>()).refresh_token;
  // The first one was spent three renewals ago. No client_id is needed.
  await f.form("/oauth/revoke", { token: tokens.refresh_token });
  expect(getMember(f.sql, memberId)).not.toBeNull();
});

scenario("spellings of the paths, on this host and others", async (f) => {
  const seen: Record<string, number> = {};
  for (const path of [
    "/OAUTH/MCP",
    "//oauth/mcp",
    "/oauth//mcp",
    "/oauth/mcp/",
    "/oauth/mcp/x",
    "/oauth/%6dcp",
    "/oauth%2fmcp",
    "/oauth/mcp;x",
    "/oauth/mcp%00",
    "/oauth/mcp%2f..%2f..%2fop%2fstate.read",
    "/oauth/token/..%2f..",
    "/.well-known/oauth-protected-resource/oauth/token",
  ])
    seen[path] = (await f.send(path, { method: "POST" })).status;
  // After `..` the Worker sees another path, and asks for the login itself.
  for (const path of [
    "/oauth/mcp/../../op/state.read",
    "/oauth/mcp/%2e%2e/%2e%2e/op/state.read",
    "/oauth/mcp/../../mcp",
  ])
    seen[path] = (
      await f.send(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
    ).status;
  expect(Object.values(seen).every((status) => [401, 403, 404].includes(status))).toBe(true);
});

scenario("redirect addresses", async (f) => {
  const seen: Record<string, boolean> = {};
  for (const uri of [
    "https://app.example/back",
    "http://app.example/back",
    "http://localhost/cb",
    "http://LOCALHOST:1/cb",
    "http://[::1]:9/cb",
    "http://127.1/cb",
    "http://localhost.evil.example/cb",
    "http://localhost@evil.example/",
    "https://a@b.example/",
    "https://a%40b.example/",
    "https://app.example/#x",
    "https://app.example/%0d%0a",
    "https://app.example/a b",
    "https://аpp.example/",
    "cursor://x/cb",
    "javascript:alert(1)",
    "data:text/html,x",
    "https:app.example/x",
    "https:///evil.example/x",
    "https://app.example\\@evil.example/",
    origin + "/x",
    "https://home.example.com:8443/x",
    "https://home.example.com./x",
  ])
    seen[uri] = !!(await f.register({ redirect_uris: [uri] }));
  // The own host with a port or a dot counts as another one. The code then reaches nobody.
  expect(seen["https://app.example/#x"]).toBe(false);
});

scenario("tells who decides which app asks, and names nobody whom they do not see", async (f) => {
  const { tokens } = await f.connect("dana", { mode: "ask" });
  const asked = await f.tool(tokens.access_token, "wire.share", f.share("new@example.org"));
  const read = async (who: string) => (await (await f.as(who, "/api/asks/" + asked.askId)).json<any>()).app;
  expect(await read("owner")).toEqual({ host: "app.example", by: "dana", you: false, ends: true });
  putMember(f.sql, {
    kind: "leaf",
    id: "eli",
    verifier: "person",
    externalId: "eli@example.com",
    body: { name: "Eli" },
  });
  const own = await f.tool(tokens.access_token, "wire.share", f.share("x", { who: [{ memberId: "eli" }] }));
  const page = await (await f.as("dana", "/api/asks/" + own.askId)).json<any>();
  expect(page.app).toEqual({ host: "app.example", by: "dana", you: true, ends: true });
  // Sharing is one of the ordinary calls, so its page has no line about the start any more.
  expect(JSON.stringify(page)).not.toContain("as soon as you approve");
  const graph = loadGraph(f.sql);
  const app = [...graph.members.values()].find((each) => each.kind === "leaf" && each.verifier === "oauth")!;
  expect(askingApp(f.sql, graph, app.id, "kim" as MemberId, Date.now())).toEqual({
    host: "app.example",
    by: null,
    you: false,
    ends: false,
  });
});

scenario("writes down the switch and the end of an app, and offers no Undo for them", async (f) => {
  const { memberId } = await f.connect();
  await f.op("dana", "oauth.disconnect", { memberId });
  await f.op("owner", "oauth.set", { enabled: false });
  await f.op("owner", "oauth.set", { enabled: false });
  await f.op("owner", "oauth.set", { enabled: true });
  const changes = f.sql
    .exec<{ summary: string; undo_blocked: string | null }>("SELECT * FROM changes ORDER BY at, rowid")
    .toArray()
    .filter(({ summary }) => summary.startsWith("oauth."));
  expect(changes.map(({ summary }) => summary.replace(memberId, "ID"))).toEqual([
    "oauth.connect ID 1 Lunch helper",
    "oauth.disconnect ID Lunch helper",
    "oauth.set off",
    "oauth.set on",
  ]);
  // Undo would take the cards and leave the app connected, so it names the other way.
  const again = f.sql
    .exec<{ id: number }>("SELECT id FROM changes WHERE summary LIKE 'oauth.connect%'")
    .one();
  expect(await f.op("owner", "change.undo", { changeId: String(again.id) })).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Disconnect the app instead") },
  });
});

scenario("Activity still names the app that shared after its connection ended", async (f) => {
  const app = await f.connect("dana", { mode: "ask" });
  const asked = await f.tool(app.tokens.access_token, "wire.share", {
    ...f.share("x@y.example"),
    who: [{ memberId: "kim" }],
  });
  expect(await f.yes("dana", asked.askId!)).toMatchObject({ ok: true });
  const read = await f.tool(app.tokens.access_token, "ask.read", { askId: asked.askId });
  expect(read.data).toMatchObject({ nextAction: { kind: "done" } });
  const waiting = await f.tool(app.tokens.access_token, "wire.share", {
    ...f.share("x@y.example"),
    level: "use",
    who: [{ memberId: "kim" }],
  });
  const shared = () => f.sql.exec("SELECT id, who FROM wires WHERE who='kim'").toArray();
  const before = shared();
  await f.op("dana", "oauth.disconnect", { memberId: app.memberId });
  const history = await (await f.as("owner", "/api/history")).json<{ items: any[] }>();
  const items = history.items.map(({ kind, actorName, actorId, summary, text }) => ({
    kind,
    actorName,
    actorId,
    summary,
    text,
  }));
  // The share for somebody else stays, and what nobody answered went with the app.
  expect(shared()).toEqual(before);
  expect(before).not.toEqual([]);
  expect((await f.as("dana", "/api/asks/" + waiting.askId)).status).toBe(404);
  expect(items.map(({ actorName }) => actorName)).toContain("Lunch helper");
  expect(items.filter(({ actorName }) => /^[0-9a-f]{8}-/.test(actorName))).toEqual([]);
});

scenario("an app cannot find out who has an address", async (f) => {
  const app = await f.connect("dana", { mode: "ask" });
  putWire(
    f.sql,
    wire("w-kim", { who: "kim", targetKind: "card", targetId: "trip", level: "view", endsAt: null }),
  );
  expect(JSON.stringify(await f.tool(app.tokens.access_token, "state.read"))).not.toContain("kim@");
  const input = { ...f.share("kim@example.com"), endsAt: null };
  const hit = await f.tool(app.tokens.access_token, "wire.share", input);
  const miss = await f.tool(app.tokens.access_token, "wire.share", {
    ...f.share("no@example.com"),
    endsAt: null,
  });
  expect([hit.ok, miss.ok]).toEqual([false, false]);
  expect([hit.askId, miss.askId]).toEqual([expect.any(String), expect.any(String)]);
});

scenario("a request of an app whose connection ended for safety cannot be approved", async (f) => {
  const app = await f.connect("dana", { mode: "ask" });
  const asked = await f.tool(app.tokens.access_token, "wire.share", {
    ...f.share("x@y.example"),
    who: [{ memberId: "kim" }],
  });
  await f.renew(app.clientId, app.tokens.refresh_token);
  f.advance(MINUTE);
  await f.renew(app.clientId, app.tokens.refresh_token);
  const row = f.sql.exec("SELECT state, ended_reason FROM oauth_connections").one();
  expect(row).toMatchObject({ state: "revoked" });
  const yes = await f.yes("dana", asked.askId!);
  expect(yes.ok).toBe(false);
});

scenario(
  "the page tells what a known app sees, also through a group, and names no card that this person does not see",
  async (f) => {
    const app = await f.connect("dana", { cardIds: ["trip"], mode: "ask", days: 30 });
    const keeps = async () => {
      const { requestId } = await f.ask("dana", app.clientId);
      const { data } = await f.op("dana", "oauth.review", { requestId });
      expect(data.person).toEqual({ name: "dana", address: "dana@example.com" });
      return data.keeps;
    };
    const [wire] = f.wiresOf(app.memberId);
    expect(await keeps()).toEqual({ names: ["trip"], more: 0, until: wire!.endsAt, asks: true, ended: null });
    putMember(f.sql, { id: "helpers", kind: "set", body: { name: "Helpers" } });
    addMemberEdge(f.sql, "helpers", app.memberId);
    putWire(f.sql, group("w-helpers"));
    for (const { id } of f.wiresOf(app.memberId)) await f.op("owner", "wire.delete", { wireId: id });
    // Only the group gives it something now: the diary, which Dana does not see.
    const mine = (await f.op("dana", "state.read")).data.cards.map(({ id }: { id: string }) => id);
    const its = (await f.tool(app.tokens.access_token, "state.read")).data.cards.map(
      ({ id }: { id: string }) => id,
    );
    expect([mine.includes("diary"), its.includes("diary")]).toEqual([false, true]);
    expect(await keeps()).toEqual({ names: [], more: 1, until: null, asks: false, ended: null });
  },
);
const group = (id: string) =>
  wire(id, { who: "helpers", targetKind: "card", targetId: "diary", level: "view" });

scenario(
  "the page does not call an app connected whose token came twice, and says why it ended",
  async (f) => {
    const app = await f.connect();
    await f.renew(app.clientId, app.tokens.refresh_token);
    f.advance(31_000);
    await f.renew(app.clientId, app.tokens.refresh_token);
    const { requestId } = await f.ask("dana", app.clientId);
    expect((await f.op("dana", "oauth.review", { requestId })).data.keeps).toMatchObject({ ended: "twice" });
  },
);

scenario("another address for a person ends their apps, also when an Undo gives it back", async (f) => {
  const app = await f.connect("dana");
  const open = await f.ask("dana", app.clientId);
  const edit = { memberId: "dana", kind: "leaf", verifier: "person", name: "Dana" };
  // A new name alone is the same person with the same login.
  expect(await f.op("owner", "member.set", edit)).toMatchObject({ ok: true });
  expect(await f.status(app.tokens.access_token)).toBe(200);
  const moved = await f.op("owner", "member.set", { ...edit, externalId: "eve@example.com" });
  expect(moved).toMatchObject({ ok: true });
  expect(await f.status(app.tokens.access_token)).toBe(401);
  expect(getMember(f.sql, app.memberId)).toBeNull();
  expect(f.sql.exec("SELECT status FROM oauth_auth_requests WHERE id = ?", open.requestId).one()).toEqual({
    status: "expired",
  });
  const theirs = await f.connect("eve");
  expect(await f.status(theirs.tokens.access_token)).toBe(200);
  expect(await f.op("owner", "change.undo", { changeId: moved.data.changeId })).toMatchObject({ ok: true });
  expect(getMember(f.sql, "dana")).toMatchObject({ externalId: "dana@example.com" });
  expect(await f.status(theirs.tokens.access_token)).toBe(401);
  expect(getMember(f.sql, theirs.memberId)).toBeNull();
});

scenario(
  "a passkey login that a person gave to their terminal counts, as it does for everything else",
  async (f) => {
    const now = () => Math.floor(Date.now() / 1000);
    const jwt = (aud: string) =>
      accessToken(aud, { email: "dana@example.com" }, { issuedAt: now(), expiresAt: now() + 300 });
    const plain = { "cf-access-jwt-assertion": await jwt("admin"), "content-type": "application/json" };
    const { data } = await (
      await f.send("/api/passkey/cli", { method: "POST", headers: plain, body: "{}" })
    ).json<any>();
    const step = { "cf-access-jwt-assertion": await jwt("step") };
    const path = new URL(data.url);
    const page = await (await f.send(path.pathname + path.search, { headers: step })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const code = path.searchParams.get("code")!;
    const yes = await f.send(path.pathname, {
      method: "POST",
      headers: { ...step, origin },
      body: new URLSearchParams({ code, csrf }),
    });
    expect(yes.status).toBe(200);
    const got = await (
      await f.send("/api/passkey/cli/poll", {
        method: "POST",
        headers: plain,
        body: JSON.stringify({ id: data.id, pollToken: data.pollToken }),
      })
    ).json<any>();
    const { requestId } = await f.ask("dana", await f.register());
    // The program holds this token now, and no browser is there.
    const said = await (
      await f.send("/op/passkey/oauth.grant", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": got.data.token, "content-type": "application/json" },
        body: JSON.stringify({ requestId, cardIds: ["trip"], mode: "ask", days: 30 }),
      })
    ).json<Answer>();
    // They confirmed there that this computer can do everything that needs the passkey for ten minutes.
    expect(said.ok).toBe(true);
  },
);
