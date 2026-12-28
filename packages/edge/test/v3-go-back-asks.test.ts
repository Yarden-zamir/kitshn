// Going back in time with a Site takes data away. So each approver is a person who verifies with a passkey for this one
// request, and the request ends with any other change of the time.
import { describe, expect } from "vitest";
import {
  addMemberEdge,
  putCard,
  putMember,
  putPluginKv,
  putWire,
  removeMemberEdge,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { accessToken } from "./access.ts";
import { type Answer, type Fixture, TWO, origin, scenario } from "./two-approvals.ts";

const HOUR = 60 * 60_000;
const to = () => new Date(Math.floor(Date.now() / 60_000) * 60_000 - HOUR).toISOString().replace(".000", "");
const data = { data: { kv: true } };
const app = (f: Fixture, more: object = {}, capabilities: object = data) => {
  putCard(
    f.sql,
    card("notes", {
      roomId: "garden",
      placeId: "place-edge",
      capabilities: { workload: { driver: "site" }, ...capabilities } as never,
      ...more,
    }),
  );
  f.changed();
};
/** One browser of `who`, whose login answers and verifies. */
const browser = async (f: Fixture, who: string) => {
  const opened = await f.post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }), { origin });
  const headers = { origin, cookie: opened.headers.get("set-cookie")!.split(";")[0]! };
  const send = async (route: string, body: object) =>
    (await f.post(who, "/api/identity/" + route, JSON.stringify(body), headers)).json<any>();
  const response = async (id: string, action: string) => {
    const { requests } = await send("inbox", { opened: id });
    const row = requests
      .find((each: any) => each.id === id)
      ?.rows.find((r: any) => r.actions.includes(action));
    return row ? { requestId: id, rowId: row.id, nonce: row.nonce, action } : null;
  };
  return {
    may: async (id: string) => (await response(id, "approve")) !== null,
    answer: async (id: string, action = "approve") =>
      send("respond", { response: await response(id, action) }),
    verify: async (id: string) => {
      const yes = await response(id, "approve");
      const { requirements } = await send("requirements", { response: yes });
      const proof = { purpose: "access", response: yes, requirement: requirements[0].id };
      const { nonce } = await send("challenge", proof);
      const step = await accessToken("step", { email: who + "@example.com" });
      const sent = await f.post(who, "/op/passkey/identity/respond", JSON.stringify({ ...proof, nonce }), {
        ...headers,
        "cf-access-jwt-assertion": step,
      });
      expect(await sent.json()).toMatchObject({ accepted: true });
    },
  };
};
const says = async (f: Fixture, who: string, id: string) => {
  const page = await browser(f, who);
  await page.verify(id);
  expect(await page.answer(id)).toMatchObject({ accepted: true });
};
const back = (f: Fixture, at: string, who = "bot") => f.op(who, "site.go_back", { cardId: "notes", to: at });
const record = (f: Fixture) => {
  const [row] = f.sql
    .exec<{ blob: ArrayBuffer }>("SELECT blob FROM plugin_kv WHERE plugin_kind='site-go-back'")
    .toArray();
  return row ? JSON.parse(new TextDecoder().decode(row.blob)) : null;
};
/** Another change of the time that ended, such as one that somebody else started. */
const other = (f: Fixture, state: string, more: object = {}) =>
  putPluginKv(
    f.sql,
    "site-go-back",
    "notes",
    new TextEncoder().encode(
      JSON.stringify({
        seq: 7,
        kind: "back",
        state,
        to: 1,
        by: "owner",
        startedAt: 1,
        endedAt: 2,
        undo: null,
        before: null,
        stuck: null,
        retryAt: null,
        ...more,
      }),
    ).buffer as ArrayBuffer,
  );
const asked = (answer: Answer) => {
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, identityRequest: true });
  return answer.askId!;
};

describe("who says yes", () => {
  scenario("two people, each with a passkey, and only then it starts", async (f) => {
    app(f);
    f.share(TWO);
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    const page = await browser(f, "owner");
    // Without the passkey nothing is recorded.
    expect(await page.answer(id)).not.toMatchObject({ accepted: true });
    await page.verify(id);
    expect(await page.answer(id)).toMatchObject({ accepted: true });
    expect((await back(f, at)).askId).toBe(id);
    // The second one comes hours later. The yes of the first one stands.
    f.advance(5 * HOUR);
    await says(f, "jo", id);
    expect(record(f)).toBeNull();
    expect(await back(f, at)).toMatchObject({ ok: true, data: { change: expect.any(Number) } });
    expect(record(f)).toMatchObject({ kind: "back", by: "bot" });
    expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
  });
  scenario("one person, and never an agent that holds as much", async (f) => {
    app(f);
    f.unshare();
    f.grant("garden", "bot", { id: "one", asks: "shop" });
    f.grant("garden", "shop", { id: "shops" });
    f.changed();
    const answer = await back(f, to());
    expect(answer.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
    f.grant("garden", "bot", { id: "two", asks: "jo" });
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    await says(f, "jo", id);
    expect(await back(f, at)).toMatchObject({ ok: true });
  });
  scenario("an agent that holds control asks one owner, and nobody once it lost that", async (f) => {
    app(f);
    f.unshare();
    f.grant("garden", "bot", { id: "alone" });
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    expect(await (await browser(f, "owner")).may(id)).toBe(true);
    expect(await (await browser(f, "jo")).may(id)).toBe(false);
    await says(f, "owner", id);
    f.sql.exec("DELETE FROM wires WHERE id='alone'");
    f.changed();
    expect(await back(f, at)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(record(f)).toBeNull();
  });
  scenario("a no needs no passkey", async (f) => {
    app(f);
    f.share(TWO);
    f.changed();
    const id = asked(await back(f, to()));
    expect(await (await browser(f, "jo")).answer(id, "deny")).toMatchObject({ accepted: true });
    expect(f.requests()).toEqual(["denied"]);
  });
  scenario("the passkey of another request says nothing for this one", async (f) => {
    app(f);
    f.share(TWO);
    f.changed();
    const [one, two] = [to(), new Date(Date.parse(to()) - HOUR).toISOString().replace(".000", "")];
    const page = await browser(f, "jo");
    const first = asked(await back(f, one));
    await page.verify(first);
    const second = asked(await back(f, two));
    expect(await page.answer(second)).not.toMatchObject({ accepted: true });
    // Nor for the same wish, asked anew.
    await f.op("bot", "ask.cancel", { askId: first });
    const again = asked(await back(f, one));
    expect(again).not.toBe(first);
    expect(await page.answer(again)).not.toMatchObject({ accepted: true });
  });
});

describe("what ends the request, also after every yes", () => {
  const ENDS: Record<string, (f: Fixture) => unknown> = {
    "somebody else took the app back": (f) => other(f, "open"),
    "a going back that failed": (f) => other(f, "failed"),
    "the app runs on a machine by now": (f) => app(f, { placeId: "box" }),
    "the app keeps no data any more": (f) => app(f, {}, {}),
    "the app has another name": (f) => app(f, { name: "Diary" }),
    "the app has other settings": (f) =>
      app(f, {}, { ...data, workload: { driver: "site", config: { release: "2" } } }),
    "the time is older than Cloudflare keeps": (f) => f.advance(0),
  };
  for (const [what, end] of Object.entries(ENDS))
    scenario(what, async (f) => {
      app(f);
      f.share(TWO);
      f.changed();
      const old = what.startsWith("the time is older");
      const at = old ? new Date(Date.now() - 30 * 24 * HOUR + HOUR).toISOString() : to();
      const id = asked(await back(f, at));
      for (const who of ["owner", "jo"]) await says(f, who, id);
      if (old) f.advance(2 * HOUR);
      else await end(f);
      f.changed();
      const next = await back(f, at);
      expect(next.ok).toBe(false);
      expect(next.askId).not.toBe(id);
      expect(record(f)?.by).not.toBe("bot");
      expect(await (await browser(f, "jo")).may(id)).toBe(false);
      expect(await f.view("jo", id)).toMatchObject({ state: "stale" });
    });
  scenario("a day after it was asked, whoever said yes", async (f) => {
    app(f);
    f.share(TWO);
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    await says(f, "owner", id);
    f.advance(20 * HOUR);
    await says(f, "jo", id);
    f.advance(5 * HOUR);
    const next = await back(f, at);
    expect(asked(next)).not.toBe(id);
    expect(record(f)).toBeNull();
  });
  scenario("a Pause", async (f) => {
    app(f);
    f.share(TWO);
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    await says(f, "owner", id);
    expect(await f.op("owner", "pause.set", { paused: true })).toMatchObject({ ok: true });
    expect(await back(f, at)).toMatchObject({ ok: false });
    expect(await f.op("owner", "pause.set", { paused: false })).toMatchObject({ ok: true });
    expect(asked(await back(f, at))).not.toBe(id);
  });
});

describe("while it runs, and after it", () => {
  scenario(
    "the same call answers with the same change and asks nobody, and another time is refused",
    async (f) => {
      app(f);
      f.share(TWO);
      f.changed();
      const at = to();
      const id = asked(await back(f, at));
      for (const who of ["owner", "jo"]) await says(f, who, id);
      const started = await back(f, at);
      expect(started).toMatchObject({ ok: true });
      expect(record(f).state).toBe("closing");
      expect(await back(f, at)).toMatchObject({ ok: true, data: started.data });
      const else_ = new Date(Date.parse(at) - HOUR).toISOString().replace(".000", "");
      expect((await back(f, else_)).askId).toBeUndefined();
      // For somebody else it is no answer.
      f.grant("garden", "shop", { id: "shops", asks: "jo" });
      f.changed();
      expect((await back(f, at, "shop")).ok).toBe(false);
      expect(f.requests()).toEqual(["consumed"]);
    },
  );
  scenario("after its end the same wish is a new one", async (f) => {
    app(f);
    f.share(TWO);
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    for (const who of ["owner", "jo"]) await says(f, who, id);
    expect(await back(f, at)).toMatchObject({ ok: true });
    other(f, "open");
    f.restart();
    f.changed();
    expect(asked(await back(f, at))).not.toBe(id);
  });
});

scenario("the page says what leaves the app, also what comes until then", async (f) => {
  app(f);
  f.share(TWO);
  f.changed();
  const at = to();
  const id = asked(await back(f, at));
  const page = JSON.stringify(await f.view("jo", id));
  expect(page).toContain("leaves it.");
  expect(page).toContain("until this runs");
  expect(page).toContain("Each approver confirms with a passkey.");
});
scenario("with combined approvals off, one person answers on the old page", async (f) => {
  app(f);
  f.unshare();
  f.grant("garden", "bot", { id: "one", asks: "jo" });
  f.flags.enabled = false;
  f.changed();
  const at = to();
  const { askId } = await back(f, at);
  expect(askId).toBeTruthy();
  expect(f.requests()).toEqual([]);
  // It keeps its page when they come on.
  f.flags.enabled = true;
  f.changed();
  expect((await back(f, at)).askId).toBe(askId);
  expect(f.requests()).toEqual([]);
});

describe("whose yes counts, and for how long", () => {
  scenario("an agent in the group of the owners asks the other people of it", async (f) => {
    app(f);
    f.unshare();
    putMember(f.sql, { kind: "set", id: "admins", body: { name: "Admins" } } as never);
    for (const who of ["owner", "jo", "bot"]) addMemberEdge(f.sql, "admins", who);
    f.sql.exec("DELETE FROM wires");
    const top = { targetKind: "room", targetId: "kitshn", level: "control", ops: null, asks: null };
    putWire(f.sql, { ...top, id: "top", who: "admins", needsPasskey: false, endsAt: null } as never);
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    for (const who of ["owner", "jo"]) expect(await (await browser(f, who)).may(id)).toBe(true);
    await says(f, "jo", id);
    expect(await back(f, at)).toMatchObject({ ok: true });
  });
  for (const [what, end, stands] of [
    ["signed out everywhere", (f) => f.post("owner", "/api/sessions/sign-out-all", "{}"), false],
    ["the login ended", (f) => f.sql.exec("DELETE FROM auth_sessions"), true],
    ["left the group", (f) => removeMemberEdge(f.sql, "team", "jo"), false],
  ] as const satisfies readonly (readonly [string, (f: Fixture) => unknown, boolean])[])
    scenario(`a yes ${stands ? "stands" : "ends"} after: ${what}`, async (f) => {
      app(f);
      f.unshare();
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } } as never);
      for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
      f.grant("garden", "bot", { id: "one", asks: "team" });
      f.changed();
      const at = to();
      const id = asked(await back(f, at));
      await says(f, "jo", id);
      f.advance(2000);
      await end(f);
      f.advance(2000);
      f.changed();
      expect((await back(f, at)).ok).toBe(stands);
      expect(record(f) !== null).toBe(stands);
    });
  scenario("after everybody was signed out, the same person says yes again on the same page", async (f) => {
    app(f);
    f.share(TWO);
    f.changed();
    const at = to();
    const id = asked(await back(f, at));
    await says(f, "jo", id);
    f.advance(2000);
    await f.post("owner", "/api/sessions/sign-out-all", "{}");
    f.advance(2000);
    f.newLogin("jo");
    const row = (await f.view("jo", id))!.rows.find(({ again }) => again);
    expect(row).toMatchObject({ answered: false, again: true });
    await says(f, "jo", id);
    expect((await f.view("jo", id))!.rows.some(({ again }) => again)).toBe(false);
    await says(f, "owner", id);
    expect(await back(f, at)).toMatchObject({ ok: true });
  });
  // A shorter time needs a trusted device, which is another way to verify.
  for (const [maxAgeMs, times] of [
    [null, 1],
    [HOUR, 2],
  ] as const)
    scenario(`an approver whose share takes a passkey (${maxAgeMs}) verifies ${times} times`, async (f) => {
      app(f);
      f.share(TWO);
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      f.shareAll([
        { id: "share", targetKind: "room", targetId: "garden", who: "bot", requirements: TWO },
        {
          id: "jos",
          targetKind: "room",
          targetId: "garden",
          who: "jo",
          requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs }],
        },
      ]);
      f.changed();
      const at = to();
      const id = asked(await back(f, at));
      const page = await browser(f, "jo");
      for (let i = 0; i < times; i++) {
        expect(await page.answer(id)).not.toMatchObject({ accepted: true });
        await page.verify(id);
      }
      expect(await page.answer(id)).toMatchObject({ accepted: true });
      f.advance((maxAgeMs ?? 600_000) - 60_000);
      expect((await f.view("owner", id))!.rows.filter(({ answered }) => answered)).toHaveLength(1);
      // Their own share still says how long their yes counts.
      f.advance(61_000);
      await says(f, "owner", id).catch(() => {});
      expect((await back(f, at)).ok).toBe(false);
      expect(record(f)).toBeNull();
    });
  for (const [left, says_] of [
    [HOUR, true],
    [48 * HOUR, false],
  ] as const)
    scenario(`the page of an Undo ${says_ ? "names" : "leaves out"} its end`, async (f) => {
      app(f);
      f.share(TWO);
      f.changed();
      const until = Date.now() + left;
      other(f, "open", { undo: { at: 5, until }, endedAt: until - 30 * 24 * HOUR });
      const undo = () => f.op("bot", "site.undo_go_back", { cardId: "notes", change: 7 });
      const id = asked(await undo());
      const page = JSON.stringify(await f.view("jo", id));
      expect(page.includes("This Undo works until")).toBe(says_);
      f.advance(25 * HOUR - 1);
      expect((await undo()).askId).not.toBe(id);
    });
});
