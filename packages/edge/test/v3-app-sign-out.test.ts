// "Revoke" and "This wasn't me" end the apps that a login connected: the question before, and what is left after.
import { Buffer } from "node:buffer";
import { afterEach, describe, expect, vi } from "vitest";
import { getMember, putCard, putMeta, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { APPS_KEY } from "../src/v3/oauth/connections.ts";
import { forgetAppsState } from "../src/v3/oauth/http.ts";
import worker from "../src/v3/worker.ts";
import {
  approval,
  disown,
  input,
  origin,
  owner,
  scenario,
  type Fixture,
  type Login,
} from "./identity-login.ts";

afterEach(forgetAppsState);

const verifier = "v".repeat(50);
const digestOf = async (text: string) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("base64url");
const waits = async (who: Login) =>
  (await who.post("inbox")).json<{ sessions: { id: string; label: string }[] }>();

/** Two logins of sam: another one, and the one that asks. Sam shares the card Plan with nobody's help. */
async function two(f: Fixture) {
  putMeta(f.sql, APPS_KEY, "on");
  putCard(f.sql, { ...card("plan", { roomId: "garden" }), name: "Plan" });
  putWire(f.sql, { ...owner, id: "plan", targetKind: "card", targetId: "plan", who: "sam" });
  await f.grant([approval]);
  const other = await f.login("sam", true, 9);
  const sam = await f.login("sam", true, 9, Date.now() - 60_000);
  f.sql.exec(
    "UPDATE auth_sessions SET name='Phone' WHERE member='sam' AND rowid=(SELECT min(rowid) FROM auth_sessions WHERE member='sam')",
  );
  return { other, sam };
}
const send = (f: Fixture, path: string, fields: Record<string, string>) =>
  worker.fetch(new Request(origin + path, { method: "POST", body: new URLSearchParams(fields) }), f.bindings);
/** This login says yes to an app. Returns the code that its browser takes back to it. */
async function code(f: Fixture, by: Login, name: string) {
  const id = crypto.randomUUID();
  f.sql.exec(
    `INSERT INTO oauth_auth_requests (id, client_id, client_name, redirect_uri, allows_refresh, code_challenge,
       initiator_id, status, created_at, expires_at)
     VALUES (?, ?, ?, 'https://app.example/back', 1, ?, 'sam', 'proposed', ?, ?)`,
    id,
    name,
    name,
    await digestOf(verifier),
    Date.now(),
    Date.now() + 60_000,
  );
  const answer = await by.legacy("/op/passkey/oauth.grant", {
    requestId: id,
    cardIds: ["plan"],
    mode: "see",
    days: 7,
  });
  const { data } = await answer.json<{ data: { returnUrl: string } }>();
  return new URL(data.returnUrl).searchParams.get("code")!;
}
const trade = (f: Fixture, name: string, sent: string) =>
  send(f, "/oauth/token", {
    grant_type: "authorization_code",
    client_id: name,
    code: sent,
    code_verifier: verifier,
    redirect_uri: "https://app.example/back",
  });
async function connect(f: Fixture, by: Login, name: string) {
  const answer = await trade(f, name, await code(f, by, name));
  const tokens = await answer.json<{ access_token: string }>();
  const memberId = f.sql
    .exec<{ id: string }>("SELECT member_id AS id FROM oauth_connections WHERE client_id = ?", name)
    .one().id;
  const calls = async () =>
    (
      await worker.fetch(
        new Request(origin + "/oauth/mcp", {
          method: "POST",
          headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
        f.bindings,
      )
    ).status;
  expect(await calls()).toBe(200);
  return { calls, onMap: () => getMember(f.sql, memberId) !== null };
}

describe("an app that a login connected", () => {
  scenario("ends with Revoke, by name, and the apps of the other login go on", async (f) => {
    const { other, sam } = await two(f);
    const theirs = await connect(f, other, "Lunch helper");
    const own = await connect(f, sam, "Notes assistant");
    const late = await code(f, other, "Late app");
    const phone = (await waits(sam)).sessions.find(({ label }) => label === "Phone")!;
    const target = { kind: "sessions", target: phone.id };
    const question = await (await sam.post("revoking", target)).json<{ apps: string[]; seen: string }>();
    expect(question.apps).toEqual(["Lunch helper"]);
    // The question changed nothing.
    expect(await theirs.calls()).toBe(200);
    // One more app between the question and the answer: it asks again.
    await connect(f, other, "Second app");
    const again = await (await sam.post("revoke", { ...target, seen: question.seen })).json<any>();
    expect(again).toMatchObject({ accepted: false, question: { apps: ["Lunch helper", "Second app"] } });
    const done = await (await sam.post("revoke", { ...target, seen: again.question.seen })).json<any>();
    expect(done.message).toContain("Lunch helper and Second app are disconnected.");
    expect([await theirs.calls(), theirs.onMap()]).toEqual([401, false]);
    expect([await own.calls(), own.onMap()]).toEqual([200, true]);
    // The app came for its token too late.
    expect((await trade(f, "Late app", late)).status).toBe(400);
  });

  scenario("ends with This wasn't me, and the page of the request says it before", async (f) => {
    const { other, sam } = await two(f);
    const theirs = await connect(f, other, "Lunch helper");
    const { askId } = await (
      await other.op("room.rename", input, undefined, "rename")
    ).json<{ askId: string }>();
    const view = (await sam.inbox(askId)).find(({ id }) => id === askId)!;
    expect(view.login).toMatchObject({ apps: ["Lunch helper"] });
    const [status, answer] = await disown(sam, askId);
    expect(status).toBe(200);
    expect((answer as { message: string }).message).toContain("Lunch helper is disconnected.");
    expect([await theirs.calls(), theirs.onMap()]).toEqual([401, false]);
  });

  scenario("ends too when nobody knows its login, such as from before combined approvals", async (f) => {
    const { other, sam } = await two(f);
    const old = await connect(f, sam, "Old app");
    f.sql.exec("UPDATE oauth_connections SET opened_by = NULL");
    const phone = (await waits(sam)).sessions.find(({ label }) => label === "Phone")!;
    const question = await sam.post("revoking", { kind: "sessions", target: phone.id });
    expect(await question.json()).toMatchObject({ apps: ["Old app"] });
    expect((await sam.post("revoke", { kind: "sessions", target: phone.id })).status).toBe(200);
    expect(await old.calls()).toBe(401);
    expect((await other.post("inbox")).status).toBe(403);
  });
});

scenario("a login that is revoked while its yes is open connects nothing", async (f) => {
  const { other, sam } = await two(f);
  const phone = (await waits(sam)).sessions.find(({ label }) => label === "Phone")!;
  const { subtle } = crypto;
  const real = subtle.digest.bind(subtle);
  let revoked: number | null = null;
  const spy = vi.spyOn(subtle, "digest").mockImplementation(async (...args) => {
    const answer = await real(...(args as Parameters<typeof real>));
    if (revoked === null && new TextDecoder().decode(args[1] as Uint8Array).startsWith("kocode_")) {
      revoked = 0;
      revoked = (await sam.post("revoke", { kind: "sessions", target: phone.id })).status;
    }
    return answer;
  });
  const late = await code(f, other, "Late app").catch((error: unknown) => String(error));
  spy.mockRestore();
  expect(revoked).toBe(200);
  expect(late).not.toMatch(/^kocode_/);
  expect(f.sql.exec("SELECT id FROM oauth_connections").toArray()).toEqual([]);
  expect(f.sql.exec("SELECT status FROM oauth_auth_requests").toArray()).toEqual([{ status: "proposed" }]);
});
