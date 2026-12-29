// Adding, changing and removing people, groups and devices with approvals.
import { describe, expect } from "vitest";
import { addMemberEdge, getMember, putMember, putRoom } from "../src/v3/db/store.ts";
import { type Fixture, TWO, approval, asks, both, plainScenario as scenario } from "./two-approvals.ts";

/** Everybody has a name that is not their ID, because a name that a reader may not see shows as its ID. */
const person = (f: Fixture, id: string, name: string) =>
  putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: { name } });
const people = (f: Fixture) => {
  for (const [id, name] of [
    ["family", "Family"],
    ["owners", "Owners"],
    ["judges", "Judges"],
  ] as const)
    putMember(f.sql, { kind: "set", id, body: { name } } as never);
  putMember(f.sql, { kind: "identity", id: "robin", body: { name: "Robin" } } as never);
  putMember(f.sql, {
    kind: "leaf",
    id: "sam",
    verifier: "person",
    externalId: "sam@example.com",
    body: { name: "Sam" },
  });
  putMember(f.sql, {
    kind: "leaf",
    id: "rob-web",
    verifier: "person",
    externalId: "robin@example.com",
    body: { name: "Robin on the web" },
  });
  putMember(f.sql, {
    kind: "leaf",
    id: "tablet",
    verifier: "token",
    externalId: "tablet.access",
    body: { name: "Tablet" },
  });
  person(f, "ada", "Ada");
  person(f, "ann-one", "Ann");
  person(f, "ann-two", "Ann");
  addMemberEdge(f.sql, "family", "ada");
  addMemberEdge(f.sql, "robin", "rob-web");
  putRoom(f.sql, { id: "yard", name: "Yard", parentRoomId: null });
  f.grant("garden", "family");
  f.grant("yard", "family", { level: "view" });
  f.grant("kitshn", "owners");
  f.grant("yard", "robin");
  f.grant("yard", "sam", { id: "sams", asks: "judges" });
  f.grant("kitshn", "jo");
  f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
  f.changed();
};
const page = async (f: Fixture, op: string, input: object) => {
  const asked = await f.op("bot", op, input);
  expect(asked, JSON.stringify(asked)).toMatchObject(asks);
  const { decision } = (await f.view("jo", asked.askId!))!;
  // The exact terms of each share are folded.
  const open = decision!.lines.filter(({ kind }) => kind !== "detail");
  return [decision!.headline, ...open.map(({ kind, text }) => `${kind}: ${text}`)];
};
const set = (more: object) => ({ kind: "set", memberId: null, name: "Crew", memberIds: [], ...more });
const leaf = (more: object) => ({
  kind: "leaf",
  memberId: null,
  name: "Kim",
  verifier: "person",
  externalId: "kim2@example.com",
  ...more,
});
const CASES: Record<string, readonly [string, object]> = {
  "a new person": ["member.set", leaf({})],
  "joins a group": ["member.set", set({ memberId: "family", name: "Family", memberIds: ["ada", "sam"] })],
  "joins the approvers": ["member.set", set({ memberId: "judges", name: "Judges", memberIds: ["sam"] })],
  "joins the owners": ["member.set", set({ memberId: "owners", name: "Owners", memberIds: ["sam"] })],
  "a new group": ["member.set", set({ memberIds: ["sam", "ada"] })],
  "a login for an account": [
    "member.set",
    { kind: "identity", memberId: "robin", name: "Robin", leafIds: ["rob-web", "tablet"] },
  ],
  "another address": ["member.set", leaf({ memberId: "sam", name: "Sam", externalId: "new@example.com" })],
  "a new name": ["member.set", leaf({ memberId: "sam", name: "Samuel", externalId: "sam@example.com" })],
  "a group in a group": ["member.set", set({ memberId: "owners", name: "Owners", memberIds: ["family"] })],
  "leaves a group": ["member.set", set({ memberId: "family", name: "Family", memberIds: [] })],
  "two of one name": ["member.set", set({ memberIds: ["ann-one", "ann-two"] })],
  "delete a person": ["member.delete", { memberId: "sam" }],
  "delete a group": ["member.delete", { memberId: "family" }],
};
describe("pages", () => {
  const EXPECTED: Record<string, readonly string[]> = {
    "a new person": ["Add Kim", "change: Signs in as kim2@example.com", "change: Kim gets nothing yet."],
    "joins a group": ["Add Sam to Family", "change: Sam gets: Garden (control), Yard (view)"],
    "joins the approvers": [
      "Add Sam to Judges",
      "power: Sam (sam@example.com) can then approve requests for: Yard",
    ],
    "joins the owners": ["Add Sam to Owners", "power: Sam (sam@example.com) can then do everything here."],
    "a group in a group": [
      "Add Family to Owners",
      "power: Family can then do everything here.",
      "power: In Family now: Ada (ada@example.com)",
    ],
    "a new group": ["Create the group Crew with Sam, Ada", "change: Sam, Ada get nothing yet."],
    "a login for an account": [
      "Add Tablet to Robin",
      "power: Tablet (an agent or a device) then acts as Robin.",
      "change: Tablet gets: Yard (control)",
    ],
    "another address": [
      "Change the sign-in of Sam",
      "power: Whoever signs in as new@example.com then acts as Sam, and sam@example.com no longer does.",
      "change: Sam gets: Yard (control, with approvals)",
    ],
    "a new name": ["Rename Sam to Samuel"],
    "leaves a group": ["Take Ada out of Family", "change: Ada loses: Garden (control), Yard (view)"],
    "delete a person": ["Delete Sam", "change: Sam loses: Yard (control, with approvals)"],
    "delete a group": ["Delete Family", "change: Ada loses: Garden (control), Yard (view)"],
    "two of one name": [
      "Create the group Crew with Ann (ann-one@example.com), Ann (ann-two@example.com)",
      "change: Ann (ann-one@example.com), Ann (ann-two@example.com) get nothing yet.",
    ],
  };
  for (const [what, [op, input]] of Object.entries(CASES))
    scenario(what, async (f) => {
      people(f);
      expect(await page(f, op, input)).toEqual(EXPECTED[what]);
    });
});

scenario("the page to delete somebody says what else ends, and what goes on", async (f) => {
  people(f);
  addMemberEdge(f.sql, "robin", "tablet");
  f.sql.exec(
    `INSERT INTO event_subscriptions(id,owner,event_type,subject_kind,subject_id,spec,created_at,updated_at)
      VALUES('s1','rob-web','place.wake','card','box','{}',1,1)`,
  );
  f.grant("garden", "rob-web", { asks: "jo" });
  f.changed();
  const waits = await f.op("bot", "member.delete", { memberId: "rob-web" });
  expect(waits, JSON.stringify(waits)).toMatchObject(asks);
  expect(await page(f, "member.delete", { memberId: "rob-web" })).toEqual([
    'Delete "Robin on the web"',
    'change: "Robin on the web" loses: Garden (control, with approvals), Yard (control)',
    "change: What they set up stops: 1 event",
    "change: Goes on for the same person: Tablet",
  ]);
  expect(await page(f, "member.delete", { memberId: "robin" })).toEqual([
    "Delete Robin",
    "change: Robin loses: Yard (control)",
    'change: Go on as Members of their own: "Robin on the web", Tablet',
  ]);
});

/** Asks as bot, and gets the approvals of the owner and jo. */
const done = async (f: Fixture, op: string, input: object) => {
  const send = () => f.op("bot", op, input);
  const { askId } = await send();
  await both(f, askId);
  const answer = await send();
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
  return answer.data as Record<string, string>;
};
const answer = (f: Fixture, who: string, askId: string | undefined) =>
  f.op(who, "ask.answer", { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" });

describe("who counts as an approver", () => {
  for (const one of [true, false])
    scenario(
      `somebody new does not count for a request from before, ${one ? "one approver" : "several"}`,
      async (f) => {
        people(f);
        addMemberEdge(f.sql, "judges", "jo");
        f.grant("garden", "sam");
        const asksJudges = { id: "bots", targetId: "garden", who: "bot" };
        f.shareAll([
          {
            id: "share",
            targetKind: "room",
            targetId: "kitshn",
            who: "bot",
            ops: ["member.*"],
            requirements: TWO,
          },
          ...(one ? [] : [{ ...asksJudges, requirements: [approval("judges"), approval("owner")] }]),
        ]);
        if (one) f.grant("garden", "bot", { id: "bots", asks: "judges" });
        f.changed();
        const rename = (name: string) => f.op("bot", "room.rename", { roomId: "garden", name });
        const before = await rename("Orchard");
        expect(before.askId, JSON.stringify(before)).toBeDefined();
        await done(f, "member.set", set({ memberId: "judges", name: "Judges", memberIds: ["jo", "sam"] }));
        const says = (askId: string | undefined) => (one ? answer(f, "sam", askId) : f.approve("sam", askId));
        const early = await Promise.resolve(says(before.askId)).then(
          (given) => given ?? { ok: true },
          (error: Error) => ({ ok: false, error }),
        );
        expect((early as { ok?: boolean }).ok ?? false, JSON.stringify(early)).toBe(false);
        // For a request from now on, sam counts.
        const after = await rename("Meadow");
        expect(after.askId).not.toBe(before.askId);
        const late = await says(after.askId);
        expect(JSON.stringify(late ?? null)).not.toContain('"ok":false');
      },
    );
  scenario("the open line says when they can approve what the caller asks", async (f) => {
    people(f);
    f.shareAll([
      { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
      { id: "bots", targetId: "garden", who: "bot", requirements: [approval("judges"), approval("robin")] },
    ]);
    f.changed();
    expect(await page(f, ...CASES["joins the approvers"]!)).toEqual([
      "Add Sam to Judges",
      "power: Sam (sam@example.com) can then approve requests, also those of bot, for: Garden, Yard",
    ]);
    expect(await page(f, ...CASES["a login for an account"]!)).toContain(
      "power: Tablet (an agent or a device) then acts as Robin.",
    );
    expect(await page(f, ...CASES["a login for an account"]!)).toContain(
      "power: Tablet can then approve requests, also those of bot, for: Garden",
    );
  });
  scenario("a group that everybody joins opens to the internet", async (f) => {
    people(f);
    const lines = await page(
      f,
      "member.set",
      set({ memberId: "family", name: "Family", memberIds: ["ada", "everyone"] }),
    );
    expect(lines.find((text) => text!.startsWith("public: "))).toMatch(
      /gets: Garden \(control\), Yard \(view\)$/,
    );
  });
  scenario("the details hold the exact terms of each share", async (f) => {
    people(f);
    const { askId } = await f.op("bot", ...CASES["another address"]!);
    const details = (await f.view("jo", askId!))!.decision!.lines.filter(({ kind }) => kind === "detail");
    expect(details.map(({ text }) => text)).toEqual(["Yard through Sam: control with approval from Judges"]);
  });
  for (const one of [true, false])
    scenario(`nobody approves what gives them more, ${one ? "one approver" : "several"}`, async (f) => {
      people(f);
      // sam may change Members, and no more.
      f.grant("kitshn", "sam", { ops: ["member.*"] });
      if (one) {
        f.unshare();
        f.grant("kitshn", "bot", { asks: "sam" });
      } else
        f.shareAll([
          {
            id: "share",
            targetKind: "room",
            targetId: "kitshn",
            who: "bot",
            requirements: [approval("sam"), approval("owner")],
          },
        ]);
      f.changed();
      const gives = await f.op("bot", ...CASES["joins the owners"]!);
      if (one) {
        expect((await answer(f, "sam", gives.askId)).ok).toBe(false);
        expect(await answer(f, "owner", gives.askId)).toMatchObject({ ok: true });
      } else {
        expect(gives.askId).toBeUndefined();
        expect(gives.error?.message).toContain("would get more by it themselves");
      }
      // Something else that sam gets nothing from.
      expect(await f.op("bot", ...CASES["a new person"]!)).toMatchObject(asks);
    });
});

describe("the invite code of a device", () => {
  const INVITE = { name: "Pixel", memberSetId: "family" };
  type Kind = "one approver" | "several" | "nobody";
  const setUp = (f: Fixture, kind: Kind) => {
    people(f);
    f.sites.cloudflare = (async (method: string) =>
      method === "GET" ? [] : { id: "cf", client_id: "pixel.access", client_secret: "SECRET" }) as never;
    if (kind !== "several") f.unshare();
    give(f, kind);
    f.changed();
  };
  const give = (f: Fixture, kind: Kind) =>
    kind === "several"
      ? void f.shareAll([
          { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO },
        ])
      : f.grant("kitshn", "bot", { id: "bots", ...(kind === "nobody" ? {} : { asks: "jo" }) });
  const take = (f: Fixture, kind: Kind) => {
    if (kind === "several") f.unshare();
    else f.sql.exec("DELETE FROM wires WHERE id='bots'").toArray();
  };
  const invite = (f: Fixture) => f.op("bot", "device.invite", INVITE);
  /** Pairs a device with the code, as the app does. */
  const pair = async (f: Fixture, code: string) => {
    const site = f.site() as unknown as {
      deviceApp(): boolean;
      publicJoin(request: Request): Promise<Response>;
    };
    site.deviceApp = () => true;
    const body = JSON.stringify({ code, device: "Pixel 9" });
    const response = await site.publicJoin(
      new Request("https://home.example.com/join/device", { method: "POST", body }),
    );
    return { status: response.status, body: await response.json<Record<string, string>>() };
  };
  const code = async (f: Fixture, kind: Kind) => {
    const site = f.site() as unknown as { deviceApp(): boolean };
    site.deviceApp = () => true;
    const asked = await invite(f);
    if (kind === "nobody") return { askId: undefined, code: asked.data.code as string };
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    if (kind === "several") await both(f, asked.askId);
    else expect(await answer(f, "jo", asked.askId)).toMatchObject({ ok: true });
    const got = await invite(f);
    expect(got, JSON.stringify(got)).toMatchObject({ ok: true });
    return { askId: asked.askId, code: got.data.code as string };
  };
  const EVENTS: Record<string, (f: Fixture, kind: Kind, askId: string | undefined) => unknown> = {
    nothing: () => undefined,
    "a Pause": async (f) => {
      await f.op("owner", "pause.set", { paused: true });
      await f.op("owner", "pause.set", { paused: false });
    },
    "the share goes and comes back": (f, kind) => {
      take(f, kind);
      f.changed();
      give(f, kind);
    },
    "the share goes": take,
    "taken back": (f, _kind, askId) => askId && f.op("bot", "ask.cancel", { askId }),
    "Sign out everywhere": (f) => f.post("owner", "/api/sessions/sign-out-all", "{}"),
  };
  /** Whoever needs nobody has a code that waits through a Pause, and rests on their own share. */
  const OWN = ["nothing", "a Pause", "the share goes and comes back", "taken back"];
  for (const kind of ["one approver", "several", "nobody"] as const)
    for (const [why, event] of Object.entries(EVENTS))
      scenario(`${kind}: ${why}`, async (f) => {
        setUp(f, kind);
        const made = await code(f, kind);
        await event(f, kind, made.askId);
        f.changed();
        const works = kind === "nobody" ? OWN.includes(why) : why === "nothing";
        const { status, body } = await pair(f, made.code);
        expect(status === 200, JSON.stringify(body)).toBe(works);
        if (!works) return expect([404, 410]).toContain(status);
        expect(getMember(f.sql, body["memberId"]!)).not.toBeNull();
        expect((await pair(f, made.code)).status).toBe(404);
        if (made.askId)
          expect(JSON.stringify((await f.op("bot", "ask.read", { askId: made.askId })).data)).toMatch(
            /used it/,
          );
      });
  scenario("the page says what the device can do, and who gets the code", async (f) => {
    setUp(f, "several");
    const as = await page(f, "device.invite", { name: "Pixel", identityId: "robin" });
    expect(as).toEqual([
      "Pair Pixel as Robin",
      "power: Pixel then acts as Robin.",
      "change: Pixel gets: Yard (control)",
      "change: bot gets the link and can use it instead. It works once, for 15 minutes.",
      "change: It can always do what Robin can.",
    ]);
  });
});

describe("a login that came in because the same caller asked", () => {
  const toJudges = async (f: Fixture, id: string, by = "bot") => {
    const asked = await f.op(by, "member.set", set({ memberId: "judges", name: "Judges", memberIds: [id] }));
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    const { decision } = (await f.view("jo", asked.askId!))!;
    return decision!.lines
      .filter(({ kind }) => kind !== "detail")
      .map(({ kind, text }) => `${kind}: ${text}`);
  };
  const add = async (f: Fixture, by: string, more: object) => {
    const input = leaf(more);
    const asked = await f.op(by, "member.set", input);
    if (asked.ok) return;
    await both(f, asked.askId);
    const done = await f.op(by, "member.set", input);
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
  };
  const kim = (f: Fixture) =>
    f.sql.exec<{ id: string }>("SELECT id FROM members WHERE external_id='kim2@example.com'").one().id;
  const approves = "power: Kim (kim2@example.com) can then approve requests for: Yard";

  scenario("the page says so, with the address", async (f) => {
    people(f);
    await add(f, "bot", {});
    expect(await toJudges(f, kim(f))).toEqual([approves, "power: Kim came here on a request of bot."]);
  });
  scenario("nothing when somebody else asked then", async (f) => {
    people(f);
    await add(f, "jo", {});
    expect(await toJudges(f, kim(f))).toEqual([approves]);
  });
  scenario("nothing when they only join a group without such a right", async (f) => {
    people(f);
    await add(f, "bot", {});
    const asked = await page(
      f,
      "member.set",
      set({ memberId: "family", name: "Family", memberIds: ["ada", kim(f)] }),
    );
    expect(asked).toEqual(["Add Kim to Family", "change: Kim gets: Garden (control), Yard (view)"]);
  });
  scenario("another login of the same person counts, also inside a group", async (f) => {
    people(f);
    await add(f, "bot", {});
    putMember(f.sql, { kind: "identity", id: "max", body: { name: "Max" } } as never);
    person(f, "max-web", "Max on the web");
    for (const login of ["bot", "max-web"]) addMemberEdge(f.sql, "max", login);
    f.shareAll([
      { id: "share-max", targetKind: "room", targetId: "kitshn", who: "max-web", requirements: TWO },
    ]);
    putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } } as never);
    addMemberEdge(f.sql, "crew", kim(f));
    f.changed();
    expect(await toJudges(f, "crew", "max-web")).toEqual([
      "power: Crew can then approve requests for: Yard",
      "power: In Crew now: Kim (kim2@example.com)",
      "power: Kim came here on a request of bot.",
    ]);
  });
  scenario("a sign-in that the caller changed", async (f) => {
    people(f);
    await add(f, "bot", { memberId: "sam", name: "Sam", externalId: "new@example.com" });
    expect(await toJudges(f, "sam")).toEqual([
      "power: Sam (new@example.com) can then approve requests for: Yard",
      "power: The sign-in of Sam changed on a request of bot.",
    ]);
  });
  for (const asker of ["one approver", "several"])
    scenario(`whoever asks does not read it in their own request: ${asker}`, async (f) => {
      people(f);
      await add(f, "bot", {});
      if (asker === "one approver") {
        f.sql.exec("DELETE FROM wires WHERE id='share'");
        f.grant("kitshn", "bot", { id: "share", asks: "jo" });
        f.changed();
      }
      const input = set({ memberId: "judges", name: "Judges", memberIds: [kim(f)] });
      const { askId } = await f.op("bot", "member.set", input);
      expect(askId).toBeDefined();
      const read = JSON.stringify(await f.op("bot", "ask.read", { askId }));
      expect(read).toContain("update the group");
      expect(read).not.toContain("kim2@example.com");
    });
});
