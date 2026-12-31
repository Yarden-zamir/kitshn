// Every request of the Map and the List, from the real frame of the page to the real Worker and back, with combined approvals
// on. Each half was right by itself when a rename from the Map ended with 403: the page sent it to an address that took no
// view, and no test sent what the page sends.
import {
  buildGraph,
  type CardId,
  type MemberId,
  type RoomId,
  VIEW_HEADER,
  VIEW_REQUESTS,
  viewMemberId,
  type ViewAnswer,
  type ViewAsk,
  type ViewProps,
  type ViewState,
} from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageQuestions } from "../ask/PageQuestions.tsx";
import { identityEnabled } from "../lib/identity-enabled.ts";
import { CLEAN } from "../rooms/lenses.ts";
import { gateOptionsOf, kernelGate } from "../rooms/impact.ts";
import { resetPageViewer } from "../lib/page-viewer.ts";
import { httpRoomsSource, type RoomsSnapshot, type RoomsSource } from "../rooms/source.ts";
import { createSiteMetaStore, httpFetchMeta } from "../rooms/site-meta.ts";
import { useRooms } from "../rooms/store.ts";
import { ViewFrame } from "./frame.tsx";

/** `real-kernel.ts`. The types of the Worker do not go with those of the page, so its path stays hidden from the type check. */
export interface RealKernel {
  /** The browser of the owner: each call has its cookie and its login. */
  readonly owner: (path: string, init: RequestInit) => Promise<Response>;
  /** The share of this view asks the person at the page. `free`: cards and Rooms where another one does not. */
  readonly asksFirst: (view: MemberId, free?: readonly string[]) => void;
  /** The browser of Kim, who holds nothing but this share, and control where it does not say. */
  readonly kimHolds: (
    targetId: RoomId,
    share: { readonly level?: "use"; readonly requirements?: readonly object[] },
  ) => Promise<RealKernel["owner"]>;
}
const REAL_KERNEL = "./real-kernel.ts";
const { realKernel } = (await import(REAL_KERNEL)) as { readonly realKernel: () => Promise<RealKernel> };

const HOME = "https://home.example.com";
const [SITE, APP, NOTE, BELL] = ["site", "app", "note", "bell"] as string[] as [
  CardId,
  CardId,
  CardId,
  CardId,
];
const [GARDEN, SHED, FOLDER] = ["garden", "shed", "folder"] as string[] as [RoomId, RoomId, RoomId];
const of = { cardId: SITE };

/** Something of the page alone: it reaches no address of kitshn, so only its answer counts. */
const PAGE = [] as const;
/** What the page sends for a request, and the request itself. A new row of \`VIEW_REQUESTS\` has to say it here. */
type Row<Ask extends ViewAsk["ask"]> = readonly [Extract<ViewAsk, { ask: Ask }>, readonly string[]];
const ROWS: { readonly [Ask in keyof typeof VIEW_REQUESTS]: Row<Ask> } = {
  knows: [{ ask: "knows", things: ["fit"] }, PAGE],
  select: [{ ask: "select", cardIds: [SITE] }, PAGE],
  lens: [{ ask: "lens", lens: CLEAN }, PAGE],
  highlight: [{ ask: "highlight", memberId: "jo" as MemberId }, PAGE],
  "open-card": [{ ask: "open-card", cardId: SITE }, PAGE],
  "open-member": [{ ask: "open-member", memberId: null }, PAGE],
  "open-history": [{ ask: "open-history", of }, PAGE],
  "open-icons": [{ ask: "open-icons", cardId: SITE }, PAGE],
  "what-to-do": [{ ask: "what-to-do", cardId: SITE }, PAGE],
  visit: [{ ask: "visit", cardId: SITE }, PAGE],
  "open-request": [{ ask: "open-request", askId: "gone" as never }, PAGE],
  menu: [{ ask: "menu", of, at: { x: 1, y: 1 } }, PAGE],
  share: [{ ask: "share", of }, PAGE],
  "edit-name": [{ ask: "edit-name", of }, PAGE],
  "choose-room": [{ ask: "choose-room", cardIds: [SITE] }, PAGE],
  new: [{ ask: "new", what: "card", roomId: null }, PAGE],
  search: [{ ask: "search", text: "x" }, PAGE],
  "place-tiles": [
    { ask: "place-tiles", tiles: { rooms: { garden: { x: 1, y: 2, cols: 4 } } } },
    ["PUT /api/layout"],
  ],
  "show-previews": [
    { ask: "show-previews", previews: [{ cardId: APP, at: { x: 0, y: 0, width: 160, height: 90 } }] },
    PAGE,
  ],
  "read-pages": [{ ask: "read-pages", cardIds: [APP] }, ["GET /api/cards/app/meta"]],
  "run-action": [{ ask: "run-action", cardId: BELL }, PAGE],
  "move-cards": [{ ask: "move-cards", cardIds: [SITE], roomId: SHED }, ["POST /op/card.move"]],
  "move-room": [{ ask: "move-room", roomId: FOLDER, toRoomId: SHED }, ["POST /op/room.move"]],
  "turn-into-room": [{ ask: "turn-into-room", folderId: FOLDER }, ["POST /op/room.turn_into_room"]],
  "rename-card": [{ ask: "rename-card", cardId: SITE, name: "Other" }, ["POST /op/card.set_data"]],
  "rename-room": [{ ask: "rename-room", roomId: SHED, name: "Other" }, ["POST /op/room.rename"]],
  "new-folder": [{ ask: "new-folder", roomId: GARDEN }, ["POST /op/room.create"]],
  "make-folder": [
    { ask: "make-folder", cardIds: [SITE, NOTE], roomId: GARDEN },
    ["POST /op/organize.createRoomAndMove"],
  ],
  "make-room": [{ ask: "make-room", cardId: SITE, wiresOf: SHED }, ["POST /op/organize.createRoomAndMove"]],
  "delete-card": [{ ask: "delete-card", cardId: NOTE }, ["POST /op/card.delete"]],
  "delete-room": [{ ask: "delete-room", roomId: FOLDER }, ["POST /op/room.delete"]],
  "give-access": [
    { ask: "give-access", of, memberId: "kim" as MemberId, level: "view" },
    ["POST /op/wire.set"],
  ],
};

interface Sent {
  readonly to: string;
  readonly status: number;
  readonly view: string | null;
  readonly said: string;
}
/** The page of the owner in front of this kitshn: each call goes to the Worker with the cookie and login of a browser. */
async function pageOf({ owner }: Pick<RealKernel, "owner">, id: string) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input), HOME);
    // The kernel looks for the title and the icon of a page itself, and nothing outside answers here.
    if (url.origin !== HOME) return new Response(null, { status: 503 });
    const headers = new Headers(init.headers);
    const answer = await owner(url.pathname + url.search, { ...init, headers });
    sent.push({
      to: `${init.method ?? "GET"} ${url.pathname}`,
      status: answer.status,
      view: headers.get(VIEW_HEADER),
      said: (await answer.clone().text()).slice(0, 300),
    });
    return answer;
  }) as typeof fetch);
  const source: RoomsSource = {
    ...httpRoomsSource,
    subscribe: () => () => {},
    // The page keeps the title of an address for as long as it is open.
    siteMeta: createSiteMetaStore(httpFetchMeta),
  };
  const seen: { snapshot?: RoomsSnapshot; state?: ViewState; ask?: ViewProps["ask"]; notice?: unknown } = {};
  const View = ({ state, ask }: ViewProps) => {
    seen.state = state;
    seen.ask = ask;
    return <div data-testid="view" />;
  };
  function Page() {
    const store = useRooms(source, () => {});
    const { snapshot } = store;
    seen.notice = store.notice;
    if (!snapshot) return null;
    seen.snapshot = snapshot;
    return (
      <ViewFrame
        member={viewMemberId(id)}
        name="the Map"
        view={View}
        graph={buildGraph(snapshot.graph)}
        snapshot={snapshot}
        search=""
        now={Date.now()}
        store={store}
        activity={new Map()}
        selection={new Set()}
        onSelect={() => {}}
        onOpenCard={() => {}}
        openCard={null}
        onSearch={() => {}}
        onChangeIcon={() => {}}
        onOpenHistory={() => {}}
        onInspectMember={() => {}}
        onNewCard={() => {}}
        apps={{} as never}
        onDrop={() => {}}
        layout={snapshot.layout}
        // As the App: what the frame places goes to the Screen that is open.
        onLayout={(update, by, heard) => {
          const next = update(snapshot.layout);
          void source.saveTiles({ rooms: next.rooms }, snapshot.screen!.id, by).then(
            () => heard?.(true),
            () => heard?.(false),
          );
        }}
        page={{
          lens: CLEAN,
          setLens: () => {},
          highlight: () => {},
          who: null,
          knows: () => false,
          onKnows: () => {},
          command: null,
        }}
      />
    );
  }
  render(
    <>
      <Page />
      <PageQuestions />
    </>,
  );
  await screen.findByTestId("view", undefined, { timeout: 5_000 });
  sent.length = 0;
  return { sent, seen };
}

beforeEach(() => {
  resetPageViewer();
  localStorage.clear();
  sessionStorage.clear();
  // Only a page of a kitshn with combined approvals has this, and only over HTTPS.
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(`${HOME}/`);
  document.head.innerHTML = '<meta name="kitshn-identity" content="1">';
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.head.innerHTML = "";
});

/** Each kind of condition that a share can have. The rule of the page checks none of them, and only kitshn can. */
const approval = (memberId: string) => ({ kind: "approval", memberId, self: true });
const proof = (methods: readonly string[], maxAgeMs: number | null) => ({
  kind: "verification",
  methods,
  maxAgeMs,
});
const CONDITIONS = {
  none: [],
  "one approver": [approval("jo")],
  "two approvers": [approval("owner"), approval("jo")],
  "a passkey": [proof(["access-passkey"], null)],
  "a passkey of five minutes": [proof(["access-passkey", "trusted-device"], 300_000)],
  "a trusted device": [proof(["trusted-device"], null)],
  "an approver and a passkey": [approval("owner"), proof(["access-passkey"], 300_000)],
};
/** What the page would keep off for this person, by its own rule. */
async function off(kernel: RealKernel, on: RoomId, share: Parameters<RealKernel["kimHolds"]>[1]) {
  const { seen } = await pageOf({ owner: await kernel.kimHolds(on, share) }, "map");
  const snapshot = seen.snapshot!;
  const input = { cardId: NOTE };
  const wire = {
    wireId: null,
    targetKind: "card",
    targetId: NOTE,
    who: "jo" as MemberId,
    level: "view",
  } as const;
  const calls = {
    rename: { op: "card.set_data", input },
    move: { op: "card.move", input: { ...input, toRoomId: GARDEN } },
    delete: { op: "card.delete", input },
    share: {
      op: "wire.set",
      input: { ...wire, ops: null, needsPasskey: false, asks: null, endsAt: null },
    },
    "new Room": { op: "room.create", input: { name: "New", parentRoomId: null } },
  } as const;
  const graph = buildGraph(snapshot.graph);
  return Object.entries(calls)
    .filter(([, call]) => {
      const options = gateOptionsOf(snapshot);
      return kernelGate(graph, snapshot.viewer, call as never, Date.now(), options).kind === "deny";
    })
    .map(([name]) => name);
}
describe("the page of somebody whose only share", () => {
  for (const [what, requirements] of Object.entries(CONDITIONS)) {
    it(`gives control of a Room with ${what}: it leaves the answer to kitshn`, async () =>
      expect(await off(await realKernel(), GARDEN, { requirements })).toEqual(["new Room"]));
    it(`gives control of the whole map with ${what}: nothing is off`, async () =>
      expect(await off(await realKernel(), "kitshn" as RoomId, { requirements })).toEqual([]));
  }
  it("gives use of a Room: all of it is off", async () =>
    expect(await off(await realKernel(), GARDEN, { level: "use" })).toEqual([
      "rename",
      "move",
      "delete",
      "share",
      "new Room",
    ]));
});

it("has a row for each request of the contract", () => {
  expect(Object.keys(ROWS).toSorted()).toEqual(Object.keys(VIEW_REQUESTS).toSorted());
});

/** Says yes to each question that comes, as somebody at the page does. */
async function sayYes(until: () => boolean): Promise<number> {
  let said = 0;
  await waitFor(
    async () => {
      const yes = screen.queryByRole("button", { name: "Yes, do it" }) as HTMLButtonElement | null;
      if (yes && !yes.disabled) {
        said += 1;
        await act(async () => void fireEvent.click(yes));
      }
      expect(until()).toBe(true);
    },
    { timeout: 8_000 },
  );
  return said;
}

describe.each(["map", "list"])("the view %s, whose share asks first", (id) => {
  for (const [ask, [request, calls]] of Object.entries(ROWS) as [string, Row<ViewAsk["ask"]>][])
    if (calls.some((call) => call.includes("/op/")))
      it(`${ask}: runs after the yes, and not before`, async () => {
        const kernel = await realKernel();
        kernel.asksFirst(viewMemberId(id));
        const { sent, seen } = await pageOf(kernel, id);
        const heard: { answer?: ViewAnswer } = {};
        act(
          () =>
            void seen.ask!({ ...request, screen: seen.state!.screen }).then(
              (answer) => (heard.answer = answer),
            ),
        );
        const why = () => JSON.stringify([heard, seen.notice, sent]);
        expect(await sayYes(() => heard.answer !== undefined), why()).toBeGreaterThan(0);
        expect(heard.answer, why()).toBe("done");
        // Each call came twice: with the question as its answer, and then with the yes.
        const statuses = sent.filter(({ to }) => calls.includes(to)).map(({ status }) => status);
        expect(statuses.slice(0, 2), why()).toEqual([409, 200]);
      });
});

it("asks once for a move and the place of its tile", async () => {
  const kernel = await realKernel();
  kernel.asksFirst(viewMemberId("map"));
  const { sent, seen } = await pageOf(kernel, "map");
  const slots = [{ cardId: SITE, col: 2, row: 1, w: 2, h: 1 }];
  const move = {
    ask: "move-cards",
    cardIds: [SITE],
    roomId: SHED,
    slots,
    screen: seen.state!.screen,
  } as const;
  act(() => void seen.ask!(move));
  const placed = () => sent.filter(({ to }) => to === "PUT /api/layout");
  expect(await sayYes(() => placed().length > 0), JSON.stringify(sent)).toBe(1);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(placed().map(({ status, view }) => [status, view])).toEqual([[200, null]]);
  expect(screen.queryByRole("button", { name: "Yes, do it" })).toBeNull();
});

describe("a move of the view asks again for a place that nobody said yes to", () => {
  const at = (cardId: CardId, col: number) => ({ cardId, col, row: 1, w: 1, h: 1 });
  for (const [what, cardIds, slots, free, questions] of [
    ["a card that it does not move", [SITE], [at(SITE, 1), at(NOTE, 3)], [], 2],
    ["a card whose own move asks nobody", [SITE, NOTE], [at(SITE, 1), at(NOTE, 3)], [NOTE, SHED], 2],
    ["none, where each move of a group asked", [SITE, NOTE], [at(SITE, 1), at(NOTE, 3)], [], 2],
  ] as const)
    it(what, async () => {
      const kernel = await realKernel();
      const map = viewMemberId("map");
      kernel.asksFirst(map, free);
      const { sent, seen } = await pageOf(kernel, "map");
      const { screen: on } = seen.state!;
      act(() => void seen.ask!({ ask: "move-cards", cardIds, roomId: SHED, slots, screen: on }));
      const placed = () => sent.filter(({ to, status }) => to === "PUT /api/layout" && status === 200);
      expect(await sayYes(() => placed().length > 0), JSON.stringify(sent)).toBe(questions);
      expect(placed().map(({ view }) => view)).toEqual([what.startsWith("none") ? null : map]);
    });
});

describe.each(["map", "list"])("the view %s, with combined approvals on", (id) => {
  for (const [ask, [request, calls]] of Object.entries(ROWS) as [string, Row<ViewAsk["ask"]>][])
    it(`${ask}: ${calls.join(", ") || "stays on the page"}`, async () => {
      const { sent, seen } = await pageOf(await realKernel(), id);
      expect(identityEnabled()).toBe(true);
      const heard: { answer?: ViewAnswer } = {};
      await act(async () => {
        void seen.ask!({ ...request, screen: seen.state!.screen }).then((answer) => (heard.answer = answer));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (calls.length > 0) await waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 3_000 });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      const ofView = sent.filter(({ view }) => view !== null);
      const why = JSON.stringify([heard, seen.notice, sent]);
      // kitshn refused none of it, on whichever address the page sent it to.
      expect(
        sent.filter(({ status }) => status >= 400).map(({ to, said }) => [to, said]),
        why,
      ).toEqual([]);
      for (const call of calls)
        expect(
          ofView.map(({ to }) => to),
          why,
        ).toContain(call);
      expect(new Set(ofView.map(({ view }) => view)).size, why).toBeLessThan(2);
      if (ofView.length > 0) expect(ofView[0]!.view).toBe(viewMemberId(id));
      if (calls.some((call) => call.includes("/op/")))
        await waitFor(() => expect(heard.answer, why).toBe("done"));
    });
});
