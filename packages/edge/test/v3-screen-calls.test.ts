// `access/screen-calls`: an agent opens something on the page in front of its person, over the live connection of that page.
// Without the share it cannot, and nobody else's page moves.
import { type CardId, SCREEN_PAGE_PARAM, startScreen, type ToScreen } from "@kitshn/core";
import { describe, expect } from "vitest";
import { card } from "../src/v3/db/testkit.ts";
import { putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Fixture, scenario } from "./two-approvals.ts";

const SCREEN = "wall" as CardId;
const open = { cardId: SCREEN, open: { cardId: "site" } };
interface Opened {
  readonly ok: boolean;
  readonly data: {
    readonly device: string;
    readonly result: string;
    readonly why?: string;
    readonly inFront: boolean;
  };
  readonly error?: { readonly code: string; readonly message: string };
}
interface PageOptions {
  readonly device?: string;
  readonly screen?: string;
  readonly idleMs?: number;
  readonly inFront?: boolean;
  /** What the page does with a call. null: it never answers. */
  readonly does?: object | null;
  readonly silent?: boolean;
}

/** A page of this person. It keeps every call that it got. */
async function pageOf(f: Fixture, who: string, options: PageOptions = {}, path = "/ws?" + SCREEN_PAGE_PARAM) {
  const { device = "computer", screen = SCREEN, idleMs = 1_000, inFront = true, silent = false } = options;
  const { does = { result: "opened" } } = options;
  const got: Extract<ToScreen, { type: "screen.do" }>[] = [];
  await f.connect(who, path, (message) => {
    const { type, call } = message as unknown as ToScreen;
    if (silent) return null;
    if (type === "screen.who") return { type: "screen.here", call, screen, device, idleMs, inFront };
    if (type !== "screen.do") return null;
    got.push(message as never);
    return does && { type: "screen.did", call, ...does };
  });
  return got;
}
/** `bot` is an agent in the account of the owner, with this on the Screen. */
function agent(f: Fixture, share: object | null = {}): void {
  putCard(f.sql, card(SCREEN, { roomId: "garden", capabilities: { screen: {} } } as never));
  putMember(f.sql, { kind: "identity", id: "account", body: { name: "Owner" } } as never);
  for (const id of ["owner", "bot"])
    f.sql.exec("INSERT INTO member_edges (set_id, member_id) VALUES ('account', ?)", id);
  const plain = { ops: null, asks: null, needsPasskey: false, endsAt: null } as const;
  const garden = { id: "sees", targetKind: "room", targetId: "garden", who: "bot", level: "view" };
  putWire(f.sql, { ...plain, ...garden } as never);
  if (share)
    putWire(f.sql, {
      id: "agent",
      targetKind: "card",
      targetId: SCREEN,
      who: "bot",
      level: "use",
      ops: null,
      asks: null,
      needsPasskey: false,
      endsAt: null,
      ...share,
    } as never);
}
const call = (f: Fixture, op = "screen.open", input: object = open, who = "bot") =>
  f.op(who, op, input) as unknown as Promise<Opened>;

describe("a call from outside", () => {
  scenario("opens a card on the page that its person used last, and on no other", async (f) => {
    agent(f);
    const old = await pageOf(f, "owner", { idleMs: 60_000 });
    const phone = await pageOf(f, "owner", { idleMs: 500, device: "phone" });
    const elsewhere = await pageOf(f, "owner", { idleMs: 1, screen: "another" });
    const other = await pageOf(f, "jo", { idleMs: 1 });
    expect(await call(f)).toMatchObject({
      ok: true,
      data: { device: "phone", result: "opened", inFront: true },
    });
    expect(phone).toMatchObject([
      {
        screen: SCREEN,
        from: { id: "bot", name: expect.stringMatching(/^bot/) },
        does: { open: { cardId: "site" } },
        asks: null,
      },
    ]);
    expect([old, elsewhere, other]).toEqual([[], [], []]);
  });

  scenario("prefers a page that somebody can see", async (f) => {
    agent(f);
    const covered = await pageOf(f, "owner", { idleMs: 1, inFront: false });
    const seen = await pageOf(f, "owner", { idleMs: 90_000 });
    await call(f);
    expect([covered.length, seen.length]).toEqual([0, 1]);
  });

  scenario("is refused without the share, and no page hears of it", async (f) => {
    agent(f, null);
    const got = await pageOf(f, "owner");
    // kitshn asks an owner for the share, as for any other operation.
    expect(await call(f)).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(got).toEqual([]);
  });

  scenario("says where it cannot go: no page, another Screen, or a caller of nobody", async (f) => {
    agent(f);
    const no = async (words: string, input: object = open, op = "screen.open") =>
      expect(await call(f, op, input)).toMatchObject({ error: { message: expect.stringContaining(words) } });
    await no("no page of kitshn open now");
    await pageOf(f, "owner", { screen: "another" });
    await no("no page shows this Screen now");
    await no("No card nope", { ...open, open: { cardId: "nope" } });
    await no("is no Screen", { ...open, cardId: "site" });
    f.sql.exec("DELETE FROM member_edges WHERE member_id='bot'");
    await no("belongs to nobody");
    await no("Call screen.open_any");
  });

  scenario("opens nothing that its caller does not see", async (f) => {
    agent(f);
    f.sql.exec("DELETE FROM wires WHERE who='bot' AND id<>'agent'");
    const got = await pageOf(f, "owner");
    // It reaches the Screen, and nothing of the shed.
    expect(await call(f, "screen.open", { ...open, open: { cardId: "box" } })).toMatchObject({
      error: { code: "not-found" },
    });
    expect(got).toEqual([]);
  });

  scenario(
    "lets the page ask its person, and offers them the smallest share without the question",
    async (f) => {
      agent(f);
      f.shareAll([
        {
          id: "agent",
          targetKind: "card",
          targetId: SCREEN,
          who: "bot",
          level: "use",
          ops: ["screen.open"],
          requirements: [{ kind: "page" }],
        },
      ]);
      const got = await pageOf(f, "owner", {
        does: { result: "waits", why: "Your person has to say yes first." },
      });
      expect(await call(f)).toMatchObject({ data: { result: "waits", why: expect.stringContaining("yes") } });
      const [{ asks }] = got as [(typeof got)[number]];
      expect(asks!.quiet[0]).toMatchObject({
        says: [expect.stringMatching(/may open something in front of you on .*without asking/)],
        wires: [{ who: "bot", targetId: SCREEN, ops: ["screen.open"] }],
      });
      // The question is for this call alone. Another operation of the same agent still has no page to ask at.
      expect(await call(f, "screen.select", { cardId: SCREEN, cardIds: ["site"] })).toMatchObject({
        ok: false,
      });
    },
  );

  scenario("asks whom its share names first, and then opens", async (f) => {
    agent(f, { asks: "owner" });
    const got = await pageOf(f, "owner");
    const asked = (await call(f)) as unknown as { askId?: string };
    expect(asked.askId).toBeTruthy();
    expect(got).toEqual([]);
  });

  scenario("says that a page did not answer, and never that it opened", async (f) => {
    agent(f);
    await pageOf(f, "owner", { does: null });
    expect(await call(f)).toMatchObject({
      data: { result: "refused", why: expect.stringContaining("did not answer") },
    });
  });

  scenario("needs a share for a person too, who can ask for it", async (f) => {
    agent(f, null);
    f.sql.exec("DELETE FROM wires WHERE who IN ('jo', 'kim')");
    const share = { targetKind: "card", who: "jo", ops: null, asks: null, needsPasskey: false, endsAt: null };
    putWire(f.sql, { ...share, id: "jo-sees", targetId: "site", level: "view" } as never);
    // The Screen that a page starts with, whose card they do not see.
    const start = startScreen(loadGraph(f.sql).cards.values())!.id;
    const got = await pageOf(f, "jo", { screen: start });
    const mine = (who = "jo") => call(f, "screen.open", { ...open, cardId: start }, who);
    const refused = await mine();
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.error!.message).toContain("use on card:" + start);
    putWire(f.sql, { ...share, id: "jo-asks", targetId: start, level: "use", asks: "owner" } as never);
    f.changed();
    const asked = (await mine()) as unknown as { readonly askId?: string };
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(got).toHaveLength(0);
    await f.approve("owner", asked.askId);
    expect(await mine()).toMatchObject({ ok: true, data: { result: "opened" } });
    expect(got).toHaveLength(1);
    // An owner holds it already.
    await pageOf(f, "owner", { screen: start });
    expect(await mine("owner")).toMatchObject({ ok: true, data: { result: "opened" } });
  });

  scenario("opens something for an event, and no page is no failure of the event", async (f) => {
    agent(f, null);
    const cause = { deliveryId: "d1", attempt: 1, depth: 0, parentExecutionId: null, commandId: null };
    const run = () => f.as({ memberId: "owner", cause }, "screen.open", open) as unknown as Promise<Opened>;
    expect(await run()).toMatchObject({ ok: true, data: { result: "refused" } });
    const got = await pageOf(f, "owner");
    expect(await run()).toMatchObject({ ok: true, data: { result: "opened" } });
    expect(got).toMatchObject([{ from: { id: "owner", name: "An event" } }]);
  });

  scenario(
    "opens something for the button of an app, with the shares of both, and names the app",
    async (f) => {
      agent(f, null);
      const got = await pageOf(f, "jo");
      const press = (grantedBy = "owner") =>
        f.as(
          {
            memberId: "jo",
            siteButton: { cardId: SCREEN, grantedBy },
            pressed: { site: "site", button: "show" },
          },
          "screen.open",
          open,
        ) as unknown as Promise<Opened>;
      f.sql.exec("DELETE FROM wires WHERE who='jo'");
      const share = {
        targetKind: "card",
        who: "jo",
        ops: null,
        asks: null,
        needsPasskey: false,
        endsAt: null,
      };
      putWire(f.sql, { ...share, id: "jo-sees", targetId: "site", level: "view" } as never);
      expect((await press()).data).toBeUndefined();
      putWire(f.sql, { ...share, id: "jo-uses", targetId: SCREEN, level: "use" } as never);
      expect(await press("kim")).toMatchObject({ ok: false });
      expect(got).toHaveLength(0);
      const pressed = await press();
      expect(pressed, JSON.stringify(pressed)).toMatchObject({ ok: true, data: { result: "opened" } });
      expect(got).toMatchObject([{ from: { id: "site", name: "site" }, asks: null }]);
      f.shareAll([
        {
          id: "jo-uses",
          targetKind: "card",
          targetId: SCREEN,
          who: "jo",
          level: "use",
          requirements: [{ kind: "page" }],
        },
      ]);
      await press();
      expect(got[1]?.asks).not.toBeNull();
    },
  );

  scenario("reaches somebody else, or every page of the Screen, only with control", async (f) => {
    agent(f);
    const mine = await pageOf(f, "owner");
    const theirs = await pageOf(f, "jo", { device: "display" });
    const any = (on: unknown) =>
      call(f, "screen.open_any", { ...open, on }) as unknown as Promise<{ data: unknown }>;
    expect(await any("all")).toMatchObject({ ok: false });
    f.sql.exec("UPDATE wires SET level='control' WHERE id='agent'");
    expect(await any({ person: "jo" })).toMatchObject({
      data: { pages: [{ person: "jo", device: "display", result: "opened" }] },
    });
    expect([mine.length, theirs.length]).toEqual([0, 1]);
    const { pages: all } = (await any("all")).data as { pages: unknown[] };
    expect(all).toHaveLength(2);
    expect([mine.length, theirs.length]).toEqual([1, 2]);
  });

  scenario("selects and searches on that page too", async (f) => {
    agent(f);
    const got = await pageOf(f, "owner");
    await call(f, "screen.select", { cardId: SCREEN, cardIds: ["site", "app"] });
    await call(f, "screen.search", { cardId: SCREEN, text: "shop" });
    expect(got.map(({ does }) => does)).toEqual([{ select: ["site", "app"] }, { search: "shop" }]);
  });

  scenario("asks no page that shows no Screen, and believes nobody who was not asked", async (f) => {
    agent(f);
    await pageOf(f, "owner", { idleMs: 1 }, "/ws");
    expect(await call(f)).toMatchObject({
      error: { message: expect.stringContaining("no page of kitshn open") },
    });
  });

  scenario("writes no row", async (f) => {
    agent(f);
    await pageOf(f, "owner");
    await call(f);
    const cost = await f.costOf(() => call(f));
    expect(cost.rowsWritten).toBe(0);
    expect(cost.rowsRead).toBeLessThan(200);
  });
});

scenario("names nobody and no card that its caller does not see", async (f) => {
  agent(f);
  f.sql.exec("DELETE FROM wires WHERE who='bot'");
  f.sql.exec("DELETE FROM member_edges");
  const control = { id: "all", targetKind: "card", targetId: SCREEN, who: "bot", level: "control" };
  f.shareAll([{ ...control, requirements: [] }] as never);
  await pageOf(f, "kim");
  const answer = (await call(f, "screen.open_any", {
    cardId: SCREEN,
    on: "all",
    open: { cardId: SCREEN },
  })) as unknown as { data: { pages: object[] } };
  expect(answer.data.pages).toEqual([{ device: "computer", inFront: true, result: "opened" }]);
  // As every operation, it says that a hidden card is out of reach, and not whether that is a Screen.
  putCard(f.sql, card("hall", { roomId: "shed", capabilities: { screen: {} } } as never));
  for (const cardId of ["box", "hall"])
    for (const open of [{ history: "all" }, { cardId: "api" }, { memberId: "jo" }])
      expect(await call(f, "screen.open", { cardId, open }, "kim")).toMatchObject({
        error: { code: "refused", message: `Refused: needs use on card:${cardId}.` },
      });
});
