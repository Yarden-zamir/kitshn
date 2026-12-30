// What a view hears from the frame: an answer for each request, and never a refusal that the person did not read.
import {
  buildGraph,
  viewMemberId,
  type CardId,
  type RoomId,
  type ViewAsk,
  type ViewProps,
} from "@kitshn/core/client";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import { CLEAN } from "../rooms/lenses.ts";
import { createSiteMetaStore } from "../rooms/site-meta.ts";
import { ViewFrame, type FrameFacts } from "./frame.tsx";
import { withView } from "./view-fixture.ts";

const CARD = "minecraft" as CardId;
const GONE_CARD = "gone" as CardId;
const GONE_ROOM = "gone" as RoomId;

/** The frame around a view that only keeps what it gets. `moves`: what kitshn answers to a change. */
async function frame(moves: () => Promise<unknown> = async () => ({ ok: true, data: { changeId: "1" } })) {
  const snapshot = withView(await demoRoomsSource({ latencyMs: 0, live: false }).load(), "test");
  const setNotice = vi.fn();
  const change = vi.fn(async (calls: readonly unknown[]) => Promise.all(calls.map(moves)));
  const store = {
    run: async () => (await change([null]))[0],
    runCall: async () => (await change([null]))[0],
    runBatch: change,
    setNotice,
    trackAction: vi.fn(),
    siteMeta: createSiteMetaStore(() => new Promise(() => {})),
  } as unknown as FrameFacts["store"];
  let props!: ViewProps;
  const view = (given: ViewProps) => {
    props = given;
    return <button data-into="games">in the view</button>;
  };
  render(
    <ViewFrame
      member={viewMemberId("test")}
      name="the Map"
      view={view}
      shown={{ roomId: null, turn: 0 }}
      graph={buildGraph(snapshot.graph)}
      snapshot={snapshot}
      search=""
      now={Date.now()}
      store={store}
      activity={new Map()}
      selection={new Set()}
      onSelect={() => {}}
      onOpenCard={() => {}}
      removedApps={new Set()}
      onAppRemoved={() => {}}
      apps={{} as never}
      onDrop={() => {}}
      layout={snapshot.layout}
      onLayout={(_update, _by, heard) => heard?.(true)}
      page={{
        lens: CLEAN,
        setLens: () => {},
        highlight: () => {},
        who: null,
        knows: () => false,
        onKnows: () => {},
        command: null,
      }}
    />,
  );
  const ask = (request: ViewAsk) => props.ask({ ...request, screen: props.state.screen });
  return { ask, state: () => props.state, setNotice, change };
}

it.each<ViewAsk>([
  { ask: "open-card", cardId: GONE_CARD },
  { ask: "visit", cardId: GONE_CARD },
  { ask: "run-action", cardId: GONE_CARD },
  { ask: "move-cards", cardIds: [CARD, GONE_CARD], roomId: "machines" as RoomId },
  { ask: "move-cards", cardIds: [CARD], roomId: GONE_ROOM },
  { ask: "choose-room", cardIds: [GONE_CARD] },
  { ask: "move-room", roomId: GONE_ROOM, toRoomId: "games" as RoomId },
  { ask: "menu", of: { cardId: GONE_CARD }, at: { x: 1, y: 1 } },
  { ask: "menu", of: { roomId: GONE_ROOM }, at: { x: 1, y: 1 } },
  { ask: "new-folder", roomId: GONE_ROOM },
  { ask: "new", what: "card", roomId: GONE_ROOM },
  { ask: "open-request", askId: "gone" as never },
])("says why it refuses $ask of something that is gone, and changes nothing", async (request) => {
  const { ask, setNotice, change } = await frame();
  await act(async () => expect(await ask(request)).toBe("refused"));
  expect(setNotice).toHaveBeenCalledTimes(1);
  expect(setNotice).toHaveBeenCalledWith("This is not here any more, so nothing changed.");
  expect(change).not.toHaveBeenCalled();
});

it("answers choose-room with what came of the move, after it ran", async () => {
  let land!: (result: unknown) => void;
  const { ask } = await frame(() => new Promise((resolve) => (land = resolve)));
  const heard = vi.fn();
  act(() => void ask({ ask: "choose-room", cardIds: [CARD] }).then(heard));
  await act(async () => {});
  const machines = screen
    .getByRole("group", { name: "Move to" })
    .querySelector("button:not([aria-pressed='true'])")!;
  await act(async () => void fireEvent.click(machines));
  const why = screen.queryByRole("button", { name: /^(Send|Ask)/ });
  if (why) await act(async () => void fireEvent.click(why));
  expect(heard).not.toHaveBeenCalled();
  await act(async () => land({ ok: false, error: { code: "refused", message: "No." } }));
  expect(heard).toHaveBeenCalledWith("refused");
});

it("tells the view which Room a file from outside goes to", async () => {
  const { state } = await frame();
  const into = screen.getByRole("button", { name: "in the view" });
  document.elementsFromPoint = () => [into];
  const dataTransfer = { types: ["Files"], dropEffect: "none" };
  fireEvent.dragEnter(into, { dataTransfer });
  fireEvent.dragOver(into, { dataTransfer });
  expect(state().dropRoom).toBe("games");
  fireEvent.dragLeave(into, { dataTransfer, relatedTarget: document.body });
  expect(state().dropRoom).toBeNull();
});
