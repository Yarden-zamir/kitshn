// An answer is one call, also with a passkey, and only what rests on a passkey waits for a look at Cloudflare.
import { describe, expect } from "vitest";
import { putWire } from "../src/v3/db/store.ts";
import { Refused } from "../src/v3/identity/session.ts";
import { approval, input, origin, owner, scenario, second } from "./identity-login.ts";

type F = Parameters<Parameters<typeof scenario>[1]>[0];
type Need = {
  requestId: string;
  rowId: string;
  action: string;
  requirements: { id: string; methods: string[] }[];
};
const ONE_CALL = "/op/passkey/identity/answer";
const said = async (answer: Response) => {
  const body = await answer.json<{ accepted?: true; error?: { reason: string } }>();
  return body.accepted ? "accepted" : body.error?.reason;
};
const answers = (f: F) =>
  f.sql
    .exec<{ parent: string; decision: string }>("SELECT parent,decision FROM request_answers")
    .toArray()
    .map(({ parent, decision }) => ({
      parent,
      ...(JSON.parse(decision) as { leaf: string; action: string }),
    }));
const kept = (f: F, table: string) => f.sql.exec(`SELECT * FROM ${table}`).toArray().length;

/** Somebody asks, and the share of the owner takes a passkey for each answer, as the one of Yarden does. */
async function asked(f: F, requirements: readonly object[] = [approval]) {
  await f.grant([...requirements]);
  putWire(f.sql, { ...owner, needsPasskey: true });
  const sam = await f.login("sam");
  const ask = async (name: string) =>
    (await (await sam.op("room.rename", { ...input, name }, undefined, name)).json<{ askId: string }>())
      .askId;
  const page = await f.login("owner", true);
  const needsOf = async (askId: string, opened: unknown = askId, who = page) =>
    (await (await who.post("inbox", { opened })).json<{ needs: Need[] }>()).needs.filter(
      ({ requestId }) => requestId === askId,
    );
  const step = async (askId: string, action: "approve" | "deny" = "approve") => {
    const response = await page.action(askId, action);
    const need = (await needsOf(askId)).find((each) => each.action === action)!;
    return { response, requirement: need.requirements[0]!.id, purpose: "access" };
  };
  return { sam, page, ask, needsOf, step, askId: await ask("Orchard") };
}

describe("one call with the passkey", () => {
  scenario("takes the proof and the answer, and a second one changes nothing", async (f) => {
    const { page, askId, step, needsOf } = await asked(f);
    const needs = await needsOf(askId);
    expect(needs.map(({ action }) => action)).toEqual(["approve", "deny"]);
    expect(needs[0]!.requirements[0]!.methods).toContain("access-passkey");
    const body = await step(askId);
    const changes = kept(f, "verification_challenges");
    expect(await said(await page.post(ONE_CALL, body))).toBe("accepted");
    expect(answers(f)).toMatchObject([{ parent: askId, leaf: "owner", action: "approve" }]);
    expect(kept(f, "verification_challenges")).toBe(changes);
    const [recorded, proofs] = [answers(f), kept(f, "verification_proofs")];
    expect(await said(await page.post(ONE_CALL, body))).toBe("already-answered");
    expect(
      await said(await page.post(ONE_CALL, { ...body, response: { ...body.response, action: "deny" } })),
    ).toBe("already-answered");
    expect([answers(f), kept(f, "verification_proofs")]).toEqual([recorded, proofs]);
  });
  scenario("counts once when the same call comes twice at the same moment", async (f) => {
    const { page, askId, step } = await asked(f);
    const body = await step(askId);
    const both = await Promise.all([page.post(ONE_CALL, body), page.post(ONE_CALL, body)]);
    const results = await Promise.all(both.map(said));
    expect(results.filter((each) => each === "accepted")).toHaveLength(1);
    expect(answers(f)).toHaveLength(1);
    expect(kept(f, "verification_challenges")).toBe(0);
  });
  scenario("counts only for the request, the version, the action and the person that it names", async (f) => {
    const { page, sam, ask, askId, step } = await asked(f);
    const other = await ask("Meadow");
    const body = await step(askId);
    const { response } = body;
    const jo = await f.login("jo", true);
    const row = (await step(other)).response;
    for (const [who, changed, reason] of [
      [page, { ...body, response: { ...response, nonce: crypto.randomUUID() } }, "request-changed"],
      // The version of one request says nothing about another.
      [page, { ...body, response: { ...row, nonce: response.nonce } }, "request-changed"],
      [page, { ...body, response: { ...response, rowId: crypto.randomUUID() } }, "request-changed"],
      [page, { ...body, requirement: crypto.randomUUID() }, "request-changed"],
      [page, { ...body, requirement: undefined }, "malformed"],
      [page, { ...body, purpose: "key:" + "a".repeat(43) }, "device-removed"],
      [jo, body, "request-gone"],
      [sam, body, "malformed"],
    ] as const)
      expect([reason, await said(await who.post(ONE_CALL, changed))], JSON.stringify(changed)).toEqual([
        reason,
        reason,
      ]);
    expect(answers(f)).toEqual([]);
    // Neither does it count for the other request, whose own answer needs its own call.
    expect(await said(await page.post(ONE_CALL, body))).toBe("accepted");
    expect(answers(f)).toMatchObject([{ parent: askId }]);
  });
  scenario("comes only from the page of kitshn, and only on the passkey address", async (f) => {
    const { page, askId, step } = await asked(f);
    const body = await step(askId);
    for (const headers of [
      { origin: "https://evil.example" },
      { origin: "https://recipes.example.com" },
      { origin: "null" },
      { origin, "sec-fetch-site": "same-site" },
      { origin, "sec-fetch-site": "cross-site" },
      { origin, cookie: "" },
      { origin, "content-type": "text/plain" },
    ])
      expect((await page.post(ONE_CALL, body, headers)).ok, JSON.stringify(headers)).toBe(false);
    // The ordinary sign-in proves no passkey.
    expect((await page.post("answer", body)).ok).toBe(false);
    expect([answers(f), kept(f, "verification_proofs")]).toEqual([[], 0]);
  });
  scenario("ends a Pause, a denial and a closed request with a refusal", async (f) => {
    const { page, askId, step } = await asked(f);
    const body = await step(askId);
    expect(await said(await page.post(ONE_CALL, await step(askId, "deny")))).toBe("accepted");
    expect(await said(await page.post(ONE_CALL, body))).toBe("request-closed");
    expect(answers(f)).toMatchObject([{ action: "deny" }]);
  });
});

describe("the look at the passkey login", () => {
  /** Holds each look until the test lets it go. */
  const slow = (f: F) => {
    let go = () => {};
    f.flags.old = true;
    f.flags.look = () => new Promise<void>((done) => (go = done));
    return () => go();
  };
  scenario("holds up no Inbox, no read of a request and no answer without a passkey", async (f) => {
    await f.grant([approval]);
    const sam = await f.login("sam");
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    const go = slow(f);
    // None of these ends while the look is under way, if it waits for it.
    const response = await f.admin.action(askId, "approve");
    expect((await sam.op("ask.read", { askId })).ok).toBe(true);
    expect(await (await f.admin.post("requirements", { response })).json()).toEqual({ requirements: [] });
    expect(await said(await f.admin.post("respond", { response }))).toBe("accepted");
    expect(f.flags.looks).toBeGreaterThan(0);
    go();
  });
  scenario("is waited for where a passkey counts, and then the answer goes through", async (f) => {
    const { page, askId, step } = await asked(f);
    const go = slow(f);
    const body = await step(askId);
    let done = false;
    const sent = page.post(ONE_CALL, body).then((answer) => ((done = true), said(answer)));
    await new Promise((later) => setTimeout(later, 30));
    expect([done, answers(f)]).toEqual([false, []]);
    go();
    expect(await sent).toBe("accepted");
    expect(answers(f)).toHaveLength(1);
  });
  scenario("that fails refuses the answer with a reason, and takes nothing", async (f) => {
    const { page, askId, step } = await asked(f);
    const body = await step(askId);
    f.flags.old = true;
    f.flags.look = async () => {
      throw new Refused({ reason: "provider-unreachable" });
    };
    expect(await said(await page.post(ONE_CALL, body))).toBe("provider-unreachable");
    expect([answers(f), kept(f, "verification_proofs")]).toEqual([[], 0]);
    // The request stays open, and the same press works once Cloudflare answers.
    f.flags.look = async () => {};
    expect(await said(await page.post(ONE_CALL, body))).toBe("accepted");
  });
  scenario("that finds a changed passkey login refuses the answer", async (f) => {
    const { page, askId, step } = await asked(f);
    const body = await step(askId);
    f.flags.old = true;
    f.flags.look = async () => void (f.flags.confirmed = false);
    expect(await said(await page.post(ONE_CALL, body))).toBe("passkey-unconfirmed");
    expect(answers(f)).toEqual([]);
  });
  scenario("is waited for by the last yes when an earlier one rests on a passkey", async (f) => {
    // Whoever approves has to hold it too.
    putWire(f.sql, { ...owner, id: "jo", who: "jo", targetId: "garden" });
    const { page, askId, step } = await asked(f, [second, approval]);
    expect(await said(await page.post(ONE_CALL, await step(askId)))).toBe("accepted");
    const jo = await f.login("jo", true);
    const response = await jo.action(askId, "approve");
    f.flags.old = true;
    f.flags.look = async () => {
      throw new Refused({ reason: "provider-unreachable" });
    };
    expect(await said(await jo.post("respond", { response }))).toBe("approval-waits");
    expect(answers(f)).toHaveLength(1);
    f.flags.look = async () => {};
    expect(await said(await jo.post("respond", { response }))).toBe("accepted");
    expect(answers(f)).toHaveLength(2);
  });
  scenario("is waited for by the questions before the last yes, as the command line asks them", async (f) => {
    putWire(f.sql, { ...owner, id: "jo", who: "jo", targetId: "garden", needsPasskey: true });
    const { page, askId, step, needsOf } = await asked(f, [second, approval]);
    expect(await said(await page.post(ONE_CALL, await step(askId)))).toBe("accepted");
    const jo = await f.login("jo", true);
    const response = await jo.action(askId, "approve");
    const [need] = (await needsOf(askId, askId, jo)).filter(({ action }) => action === "approve");
    const requirement = need!.requirements[0]!.id;
    for (const [path, body] of [
      ["requirements", { response }],
      ["challenge", { response, requirement, purpose: "access" }],
    ] as const) {
      f.flags.old = true;
      f.flags.look = () => new Promise((done) => setTimeout(done, 50));
      expect((await jo.post(path, body)).status, path).toBe(200);
    }
  });
  scenario("does not ask for a second passkey while a good one waits for it", async (f) => {
    const { page, ask, askId, step, needsOf } = await asked(f);
    expect(await said(await page.post(ONE_CALL, await step(askId)))).toBe("accepted");
    const other = await ask("Meadow");
    const now = await needsOf(other);
    f.flags.old = true;
    f.flags.look = () => new Promise<void>(() => {});
    expect(await needsOf(other)).toEqual(now);
  });
});

scenario("one read shows several requests that are over", async (f) => {
  const { page, ask, askId, step } = await asked(f);
  const [two, three] = [await ask("Two"), await ask("Three")];
  for (const id of [askId, two])
    expect(await said(await page.post(ONE_CALL, await step(id, "deny")))).toBe("accepted");
  const read = async (opened?: unknown) => {
    const { requests } = await (
      await page.post("inbox", { opened })
    ).json<{
      requests: { id: string; state: string }[];
    }>();
    return Object.fromEntries(requests.map(({ id, state }) => [id, state]));
  };
  expect(await read()).toEqual({ [three]: "pending" });
  expect(await read([askId, two, three, "nobody"])).toEqual({
    [askId]: "denied",
    [two]: "denied",
    [three]: "pending",
  });
  // An older page and the command line name one.
  expect(await read(two)).toEqual({ [two]: "denied", [three]: "pending" });
  expect((await page.post("inbox", { opened: Array.from({ length: 51 }, () => two) })).ok).toBe(false);
});
