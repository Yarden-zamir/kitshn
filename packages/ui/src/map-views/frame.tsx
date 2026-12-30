// The frame around every view of the Rooms. It gives a view its state and answers what it asks for (view-contract.ts of
// core). Menus, dialogs, moves, sharing and the drops from outside live here, so each view does them through the same
// code and none of them holds a right of its own.
import {
  VIEW_CONTRACT,
  isViewAsk,
  cardTarget,
  refusalMessage,
  roomTarget,
  targetKey,
  workloadDriver,
  type AskId,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type OpName,
  type OpResult,
  type RoomId,
  type ViewAnswer,
  type ViewAsk,
  type ViewFacts,
  type ViewProps,
  type ViewRect,
  type ViewRequest,
  type ViewSettings,
  type ViewSpot,
  type ViewState,
  type ViewSubject,
  type ViewTiles,
  leftOnMachine,
} from "@kitshn/core/client";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import {
  confirmedBy,
  didWords,
  endQuestions,
  isPausedView,
  pauseView,
  watchQuestions,
} from "../lib/page-questions.ts";
import type { Placed } from "../rooms/layout.ts";
import type { PluginOpName } from "../lib/op.ts";
import type { AskAnswer, AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import type { MovingRequest } from "../ask/use-identity.ts";
import { readPlace, writePlace } from "../lib/place.ts";
import { useUiPrefs, writeUiPrefs } from "../lib/prefs.ts";
import { useHold } from "../lib/reload.ts";
import { useMachineBadges } from "../panels/Connection.tsx";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import { AccessMatrix } from "../rooms/AccessMatrix.tsx";
import type { Activity } from "../rooms/activity.ts";
import { newWireCall } from "../rooms/apply.ts";
import { appKindOf, mayRemoveWithCard, type AppOpsSource } from "../rooms/app-ops.ts";
import { AppDeleteDialog, type Removed } from "../rooms/AppOps.tsx";
import { resultNotice } from "../lib/plugin-op.ts";
import type { TakenDrop } from "../rooms/drop/take.ts";
import { cardFace } from "../rooms/face.ts";
import { MOBILE_BREAKPOINT, toSpan } from "../rooms/grid.ts";
import { gateOptionsOf, targetName } from "../rooms/impact.ts";
import { LensMenu } from "../rooms/LensMenu.tsx";
import { MoveTo } from "../rooms/MoveTo.tsx";
import { organize, organizeGate } from "../rooms/organize.ts";
import { accessPending, type PendingAction } from "../rooms/pending-actions.ts";
import {
  pendingMoves,
  requestedMoves,
  shownMove,
  subjectName,
  type PendingMove,
} from "../rooms/pending-moves.ts";
import { PendingMoveDialog, answerMove as answerMoveAsk } from "../rooms/PendingMoves.tsx";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";
import { moveCards, undoable, type useRooms, type ViewNotice } from "../rooms/store.ts";
import type { NewShare } from "../rooms/WireEditor.tsx";
import { cardLevels } from "../rooms/card-level.ts";
import type { EnvChecks } from "../rooms/use-env-checks.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { viewAdvice } from "../views/advice.ts";
import type { Issue } from "../views/health.ts";
import { useOpenProblem } from "../views/Problems.tsx";
import { CardViewContext } from "./CardView.tsx";
import { useCovered } from "./covered.ts";
import { reasonFor, useCut } from "./cut.ts";
import { useMemberDrag, type MemberDrop } from "./member-drag.tsx";
import {
  cardItems,
  folderItems,
  folderMoveItems,
  mainItems,
  pickedItems,
  roomItems,
  withEntries,
  type MenuFacts,
} from "./menus.ts";
import { useOutsideDrop } from "./outside-drop.tsx";
import type { ViewPageState } from "./page.ts";
import { pageAddresses, useKnownPages } from "./pages.ts";
import {
  accessRefusal,
  folderPlan,
  isHere,
  NO_SCREEN,
  readableOnly,
  mayAsk,
  mayShareView,
  refusalOf,
  renameCall,
  roomPlan,
  sameSubject,
  subjectOf,
  targetOf,
  viewMayPart,
  viewRefusesOnly,
  asksForBoth,
  leavesToPerson,
  viewRefusalOf,
  type Rights,
  GONE,
} from "./rights.ts";
import { PreviewLayer, type PlacedPreviews } from "./PreviewLayer.tsx";
import { roomsAndCards, searchOf, withSites } from "./state.ts";
import { folderKey, landTiles, patchTiles, slotIsFree, type Coming } from "./tiles.ts";

const media = (query: string) => ({
  subscribe: (onChange: () => void) => {
    const list = window.matchMedia(query);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  },
  now: () => window.matchMedia(query).matches,
});
const PHONE = media(`(max-width: ${MOBILE_BREAKPOINT}px)`);
const TOUCH = media("(pointer: coarse)");
const STILL = media("(prefers-reduced-motion: reduce)");
export const usePhone = () => useSyncExternalStore(PHONE.subscribe, PHONE.now);
/** A finger moves it, so it is a phone or a tablet. */
export const isTouchDevice = () => TOUCH.now();
/** A phone by its kind, also when somebody turns it: a finger on a small screen. */
export const isPhoneDevice = () =>
  TOUCH.now() && Math.min(window.screen.width, window.screen.height) <= MOBILE_BREAKPOINT;

const DARK = media("(prefers-color-scheme: dark)");
/** The theme of the page as it shows now: the choice of the viewer, else that of the system. */
const isDark = () => {
  const chosen = document.documentElement.dataset["theme"];
  return chosen === undefined ? DARK.now() : chosen === "dark";
};
const onTheme = (onChange: () => void) => {
  const chosen = new MutationObserver(onChange);
  chosen.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  const end = DARK.subscribe(onChange);
  return () => {
    chosen.disconnect();
    end();
  };
};

/** What the page gives the frame, for every view. */
export interface FrameFacts {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly search: string;
  /** One card that a panel points at, such as the target of a History entry. It wins over the search. */
  readonly spotlight?: CardId | null;
  /** The card of a link that opened the page. */
  readonly linkedId?: CardId | null;
  /** A Room that the page wants in view. `turn` rises each time. */
  readonly shown?: { readonly roomId: RoomId | null; readonly turn: number };
  readonly now: number;
  readonly store: {
    readonly access?: ReturnType<typeof useRooms>["access"];
    readonly operate?: ReturnType<typeof useRooms>["operate"];
  } & Pick<
    ReturnType<typeof useRooms>,
    "run" | "runCall" | "runBatch" | "setNotice" | "siteMeta" | "trackAction"
  >;
  /** The changes of this tab under way (`useRooms().actions`). A view shows each one until it ends. */
  readonly actions?: readonly PendingAction[];
  /** The job or upload that runs on each card. */
  readonly activity: ReadonlyMap<CardId, Activity>;
  /** The selected cards: a click selects one and opens it, Shift, ⌘ or Ctrl and a click or a marquee select several. */
  readonly selection: ReadonlySet<CardId>;
  readonly onSelect: (cards: ReadonlySet<CardId>) => void;
  /** The card whose panel is open. */
  readonly openCard?: CardId | null;
  /** A click on a card (no drag, no modifier) or Enter: select it alone and open its panel. */
  readonly onOpenCard: (cardId: CardId) => void;
  readonly onChangeIcon?: (cardId: CardId) => void;
  /** Opens the question of an Action, or starts one that needs none. */
  readonly onRunAction?: (card: Card, action: string, view: MemberId) => void;
  /** Removes the app of a card before the card goes. */
  readonly apps: AppOpsSource;
  /**
   * Files, a folder, links or text from outside the page. An explicit drop picks its Room or Folder. A drop beside
   * them only goes to Private. Pause and the card creation gate apply to both.
   */
  readonly onDrop: (roomId: RoomId, taken: TakenDrop) => void;
  /** The pending Asks that the viewer answers: a move among them shows in the view. */
  readonly asksToAnswer?: readonly AskView[];
  /** The pending Asks that the viewer made: a move among them shows in the view, and the viewer can cancel it. */
  readonly myAsks?: readonly AskView[];
  /** The same moves among the requests of combined approvals. A tap opens one in the Inbox. */
  readonly requested?:
    | {
        readonly mine: readonly MovingRequest[];
        readonly toAnswer: readonly MovingRequest[];
        readonly open: (id: AskId) => void;
      }
    | undefined;
  /** Answers an Ask from a view. Without it, the move dialog offers no Approve or Deny. */
  readonly askSource?: AskSource;
  /** An Ask was answered or cancelled from a view: re-read the Asks. */
  readonly onAsksChanged?: () => void;
  /** What Health says now, "Fix now" first. */
  readonly issues?: readonly Issue[];
  /** The env of the apps, which the page reads once for Health and every view (`useEnvChecks`). */
  readonly checks?: EnvChecks;
  readonly onNewRoom?: () => void;
  /** Opens the dialog of a new card, for this Room or for one that the dialog proposes. */
  readonly onNewCard?: (roomId: RoomId | null) => void;
  readonly onSearch?: (text: string) => void;
  /** Opens the History on one card or Room ("View history" in their menus). */
  readonly onOpenHistory?: (init: { readonly cardId?: CardId; readonly roomId?: RoomId }) => void;
  /** Opens the Who panel on a Member. */
  readonly onInspectMember?: (memberId: MemberId | null) => void;
  /** Opens the New Member wizard from the Wire editor of the Access Matrix, with its target and level. */
  readonly onNewMember?: (share: NewShare) => void;
  /** Shows a Room (`shown`). */
  readonly onFocusRoom?: (roomId: RoomId) => void;
  /** The places of the Screen. */
  readonly layout: ViewTiles;
  readonly onLayout: (
    update: (current: ViewTiles) => ViewTiles,
    view?: MemberId,
    heard?: Placed,
    /** What stands also when kitshn refuses the place, as a sentence. */
    stands?: string,
  ) => void;
  /** Every Room got a new place: the places before, for the Undo of the page, and the new ones. */
  readonly onArranged?: (arranged: Arranged) => void;
  /** The lens and the commands of the page (page.ts). */
  readonly page: Pick<
    ViewPageState,
    "lens" | "setLens" | "highlight" | "who" | "knows" | "onKnows" | "command"
  >;
  /** The slot of the topbar for the lens menu, which shows for a view that knows lenses. */
  readonly lensHost?: HTMLElement | null;
  /** Starts the drag of a Member from a panel onto the view (member-drag.tsx). */
  readonly dragMember?: Ref<DragMember>;
}

export type DragMember = ReturnType<typeof useMemberDrag>["start"];
export interface Arranged {
  readonly before: ViewTiles;
  readonly rooms: ViewTiles["rooms"];
}

const NO_ASKS: readonly AskView[] = [];
const NO_ACTIONS: readonly PendingAction[] = [];
const NO_REQUESTS: readonly MovingRequest[] = [];
const NO_ISSUES: readonly Issue[] = [];
const NOWHERE = { roomId: null, turn: 0 } as const;
const NO_CHECKS: EnvChecks = new Map();
const NO_RECORD = {} as const;
const NO_LIST = [] as const;

/** What came of a request. A refusal says why, or null when the person knows already: they said no, or read it. */
type Answer = Exclude<ViewAnswer, "refused"> | { readonly refused: string | null };
const TOLD: Answer = { refused: null };
/** The name goes into an address, so nothing else may stand there. */
const isOperation = (name: string): name is PluginOpName => /^[a-z][a-z0-9-]*(\.[A-Za-z0-9_-]+)+$/.test(name);
/** What a view asks for by itself, as it draws. Nobody waits for it, so a refusal shows no message each time. */
const BY_ITSELF: ReadonlySet<ViewAsk["ask"]> = new Set(["knows", "read-pages", "show-previews"]);
const NO_PREVIEWS: PlacedPreviews = [];
/** Where the view itself is. The page of a card has a bar of kitshn above it. */
const viewBoxIn = (frame: Element) =>
  frame.querySelector(".card-view-body") ?? frame.querySelector(":scope > :not(.view-paused)")!;
const told = (answer: ViewAnswer): Answer => (answer === "refused" ? TOLD : answer);
/** The store said already why it refused. */
const answerOf = (result: OpResult<OpName> | undefined): Answer =>
  result?.ok === true ? "done" : result && "askId" in result ? "waits" : TOLD;

/** Keeps a menu on the page, whatever spot a view names. */
const inside = ({ x, y }: ViewSpot): MenuAnchor => ({
  x: Number.isFinite(x) ? Math.max(0, Math.min(x, window.innerWidth)) : 0,
  y: Number.isFinite(y) ? Math.max(0, Math.min(y, window.innerHeight)) : 0,
});

interface OpenMenu {
  readonly label: string;
  readonly items: readonly MenuItem[];
  readonly anchor: MenuAnchor;
  readonly of: ViewSubject | null;
  /** It closed: with no choice, the view that opened it hears so. */
  readonly closed: () => void;
}

/** The width of the sharing panel, and the space that it keeps to the edge of the view (rooms.css). */
const SHARE_WIDTH = 460;
const SHARE_EDGE = 8;
/** The panel starts high enough to show this much of it. */
const SHARE_HEIGHT = 720;
/** Where this tab keeps the sharing panel that was open. */
const SHARE_PLACE = "share";

const nameOf = (graph: Graph, of: ViewSubject): string | undefined => {
  if ("roomId" in of) return graph.rooms.get(of.roomId)?.name;
  const card = graph.cards.get(of.cardId);
  return card && cardFace(card).title;
};

/** The facts of a view (view-facts.ts of core), from what the page holds. */
function useFacts(facts: FrameFacts, moves: readonly PendingMove[]) {
  const { graph, snapshot, now, activity, store } = facts;
  const { admin: complete, viewer, approvers, looks } = snapshot;
  const { cardHealth: health, cardAlerts: alerts, recipeNeeds: needs, placements } = snapshot;
  const { siteReleases: releases, emptySites } = snapshot;
  const changes = facts.actions ?? NO_ACTIONS;
  const machines = useMachineBadges(graph);
  const checks = facts.checks ?? NO_CHECKS;
  const env = useMemo(
    () =>
      new Map(
        [...checks].map(([cardId, { keys, blocksDeploy }]) => [
          cardId,
          {
            keys: keys.map(({ key, status, source, candidates }) => ({
              key,
              status,
              source: source && { storeId: source.storeId },
              candidates,
            })),
            blocksDeploy,
          },
        ]),
      ),
    [checks],
  );
  const addresses = useMemo(() => pageAddresses(graph, releases, emptySites), [graph, releases, emptySites]);
  const pages = useKnownPages(store.siteMeta, addresses);
  const shown = useMemo<ViewFacts>(
    () => ({
      graph,
      moreWires: false,
      viewer,
      complete,
      now,
      approvers: approvers ?? NO_RECORD,
      looks: looks ?? NO_LIST,
      health,
      alerts,
      needs,
      placements: placements ?? NO_RECORD,
      releases,
      emptySites: emptySites ?? NO_LIST,
      machines,
      activity,
      env,
      pages,
      moves: moves.map(shownMove),
      changes,
    }),
    [
      graph,
      viewer,
      complete,
      now,
      approvers,
      looks,
      health,
      alerts,
      needs,
      placements,
      releases,
      emptySites,
      machines,
      activity,
      env,
      pages,
      moves,
      changes,
    ],
  );
  return { shown, addresses };
}

function useSettings(): ViewSettings {
  const prefs = useUiPrefs();
  return useMemo(() => {
    const {
      screen: _screen,
      roomsViews: _views,
      cardViews: _cards,
      wantedViews: _wanted,
      knowsViews: _knows,
      ...settings
    } = prefs;
    return settings;
  }, [prefs]);
}

/** A view that knows only the contract, with all that kitshn shows over it. */
export function ViewFrame({
  member: by,
  name,
  view: View,
  ...facts
}: FrameFacts & {
  /**
   * The Member of the view. What the view asks for goes out under its name, and what somebody does in a panel of kitshn
   * does not.
   */
  readonly member: MemberId;
  /** The view in the middle of a sentence, such as `the Map`. */
  readonly name: string;
  readonly view: ComponentType<ViewProps>;
}) {
  const { graph, snapshot, now, store, activity, selection, onOpenCard, requested, page, layout } = facts;
  const screen = snapshot.screen?.id ?? NO_SCREEN;
  const rights: Rights = { graph, snapshot, view: by };
  /** The view of a card has a bar of kitshn, which says there that it is paused. */
  const hasBar = useContext(CardViewContext) !== null;
  const may = useMemo(() => mayAsk({ graph, snapshot, view: by }), [graph, snapshot, by]);
  const pausedHere = useSyncExternalStore(watchQuestions, () => isPausedView(by));
  // Whoever goes to another view answers the questions of this one with no.
  useEffect(() => () => endQuestions((question) => question.view?.id === by), [by]);
  const { askSource, onAsksChanged, onOpenHistory, onInspectMember, onChangeIcon } = facts;
  const asksToAnswer = facts.asksToAnswer ?? NO_ASKS;
  const myAsks = facts.myAsks ?? NO_ASKS;
  const actions = facts.actions ?? NO_ACTIONS;
  const frame = useRef<HTMLDivElement>(null);
  /** A view can hold `ask` for as long as it likes: it always works with what the last render knew (`serve`). */
  const serving = useRef<ViewProps["ask"]>(async () => "unknown");
  const ask = useCallback((request: ViewRequest) => serving.current(request), []);

  // --- what a view reads ------------------------------------------------------------------------------------
  const pending = useMemo(
    () => [
      ...pendingMoves(graph, asksToAnswer, myAsks, now),
      ...requestedMoves(graph, requested?.toAnswer ?? NO_REQUESTS, requested?.mine ?? NO_REQUESTS, now),
    ],
    [graph, asksToAnswer, myAsks, now, requested?.mine, requested?.toAnswer],
  );
  const { shown: viewFacts, addresses } = useFacts(facts, pending);
  const settings = useSettings();
  const covered = useCovered(frame);
  const narrow = usePhone();
  const touch = useSyncExternalStore(TOUCH.subscribe, TOUCH.now);
  const stillness = useSyncExternalStore(STILL.subscribe, STILL.now);
  const dark = useSyncExternalStore(onTheme, isDark);
  const issues = facts.issues ?? NO_ISSUES;
  const { machines, env } = viewFacts;
  const levels = useMemo(
    () =>
      cardLevels({
        graph,
        snapshot,
        machines,
        issues,
        advise: (issue: Issue) =>
          viewAdvice(issue, { graph, snapshot, now, gateOptions: gateOptionsOf(snapshot), version: null }),
      }),
    [graph, snapshot, machines, issues, now],
  );
  const openProblem = useOpenProblem();
  const drawn = useMemo(
    () => roomsAndCards({ graph, snapshot, now, activity, actions, pending, levels }),
    [graph, snapshot, now, activity, actions, pending, levels],
  );
  const { pages } = viewFacts;
  const cards = useMemo(
    () => withSites(drawn.cards, graph, layout, pages, settings, levels),
    [drawn.cards, graph, layout, pages, settings, levels],
  );
  const [previews, setPreviews] = useState<PlacedPreviews>(NO_PREVIEWS);
  /** Where the view itself is, when it asked for its previews. */
  const [previewsOver, setPreviewsOver] = useState<Element | null>(null);
  const isCard = (cardId: CardId | null | undefined) =>
    cardId != null && graph.cards.has(cardId) ? cardId : null;
  const spotlight = isCard(facts.spotlight);
  const pointed = spotlight ?? isCard(facts.linkedId);
  const searchText = facts.search.trim() === "" ? null : facts.search.trim();
  const found = useMemo(
    () => (searchText === null ? null : searchOf(graph, searchText)),
    [graph, searchText],
  );
  const selected = useMemo(() => [...selection], [selection]);
  const shown = facts.shown ?? NOWHERE;
  const show = useMemo(
    () =>
      pointed === null && shown.roomId === null
        ? null
        : { cardId: pointed, roomId: shown.roomId, turn: shown.turn },
    [pointed, shown.roomId, shown.turn],
  );
  const outside = useOutsideDrop({
    graph,
    snapshot,
    now,
    setNotice: store.setNotice,
    onDrop: facts.onDrop,
  });
  const [naming, setNaming] = useState<ViewState["naming"]>(null);
  useHold(naming !== null);
  const [moved, setMoved] = useState<ViewState["moved"]>(null);
  const [made, setMade] = useState<ViewState["made"]>(null);

  // --- the sharing panel ------------------------------------------------------------------------------------
  // The one that was open before a reload. A link opens its card with nothing over it.
  const [share, setShare] = useState<ViewState["share"]>(() => {
    const { of } = facts.linkedId == null ? (readPlace(SHARE_PLACE) as { of?: ViewSubject | null }) : {};
    return of ? { of, turn: 0 } : null;
  });
  const isLinked = facts.linkedId != null;
  useEffect(() => {
    if (!isLinked || share !== null) writePlace(SHARE_PLACE, { of: share?.of ?? null });
  }, [share, isLinked]);
  const shared = share !== null && isHere(graph, share.of) ? share : null;
  const sharedTarget = shared && targetOf(shared.of);
  const matrix = useRef<HTMLDivElement>(null);
  const spot = useRef<ViewSpot | null>(null);
  /** On a phone the panel is a sheet at the bottom. */
  const isSheet = useRef(narrow);
  /** The box of the view, measured once until it moves: a view can place the panel on every frame of a pan. */
  const viewBox = useRef<{
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
    /** Inside its border, which a screen draws in whole pixels. */
    readonly margin: string;
  } | null>(null);
  const placeShare = useCallback(() => {
    const [panel, view] = [matrix.current, frame.current?.firstElementChild];
    if (!panel || !view) return;
    const at = spot.current;
    panel.toggleAttribute("data-placed", at !== null);
    if (viewBox.current === null) {
      const { left, top, width, height } = view.getBoundingClientRect();
      viewBox.current = {
        left,
        top,
        width: width || view.clientWidth,
        height: height || view.clientHeight,
        margin: `${view.clientTop}px ${view.clientLeft}px`,
      };
    }
    const { width, height, margin, ...box } = viewBox.current;
    panel.style.margin = at === null ? "" : margin;
    if (at === null || isSheet.current) {
      panel.style.left = panel.style.top = panel.style.maxHeight = "";
      return;
    }
    const left = Math.max(SHARE_EDGE, Math.min(width - SHARE_WIDTH - SHARE_EDGE, at.x - box.left));
    const top = Math.max(SHARE_EDGE, Math.min(Math.max(SHARE_EDGE, height - SHARE_HEIGHT), at.y - box.top));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.maxHeight = `${height - top - SHARE_EDGE}px`;
  }, []);
  const bindShare = useCallback(
    (element: HTMLDivElement | null) => {
      matrix.current = element;
      if (element === null) return;
      viewBox.current = null;
      placeShare();
      // A pinch over the panel would zoom the whole page.
      const onWheel = (event: WheelEvent) => {
        if (event.ctrlKey || event.metaKey) event.preventDefault();
      };
      element.addEventListener("wheel", onWheel, { passive: false });
      return () => {
        matrix.current = null;
        element.removeEventListener("wheel", onWheel);
      };
    },
    [placeShare],
  );
  useEffect(() => {
    const forget = () => (viewBox.current = null);
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(forget);
    if (frame.current) sizes?.observe(frame.current);
    window.addEventListener("resize", forget);
    window.addEventListener("scroll", forget, true);
    return () => {
      sizes?.disconnect();
      window.removeEventListener("resize", forget);
      window.removeEventListener("scroll", forget, true);
    };
  }, []);
  useInsertionEffect(() => {
    isSheet.current = narrow;
  }, [narrow]);
  useEffect(placeShare, [placeShare, narrow]);
  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || shared === null) return;
    // The sharing panel is a dialog too, and has the focus when it opens.
    const over =
      event.target instanceof Element && event.target.closest("dialog, [role='dialog'], [role='menu']");
    if (over && over !== matrix.current) return;
    if (matrix.current?.getAttribute("aria-busy") !== "true") setShare(null);
  });
  useEffect(() => {
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, []);

  // --- a Member that somebody drags in ----------------------------------------------------------------------
  const reviewDrop = useRef<((target: MemberDrop["target"], call: Call) => void) | null>(null);
  /** Gives a Member a full Wire. */
  const giveAccess = async (
    of: ViewSubject,
    memberId: MemberId,
    level: Level,
    view?: MemberId,
  ): Promise<Answer> => {
    const target = targetOf(of);
    const result = await store.runCall(newWireCall(target, memberId, level), { click: true, view });
    if (result.ok) {
      const name = graph.members.get(memberId)?.name ?? memberId;
      store.setNotice(undoable(`${name} now has ${level} on ${targetName(graph, target)}.`, [result]));
    }
    return answerOf(result);
  };
  // The drag starts in a panel of kitshn, so it is the person who gives access here, and not the view.
  const member = useMemberDrag(graph, ({ memberId, target, tier }) => {
    if (tier !== null && store.access) {
      reviewDrop.current?.(target, newWireCall(target, memberId, tier));
      return;
    }
    const of = subjectOf(target);
    const level = tier ?? "view";
    const refused = accessRefusal({ graph, snapshot }, of, memberId, level);
    if (refused === null) void giveAccess(of, memberId, level);
    else store.setNotice(refused);
  });
  useImperativeHandle(facts.dragMember, () => member.start);
  const dropTier =
    member.over !== null && sharedTarget && targetKey(member.over.target) === targetKey(sharedTarget)
      ? member.over.tier
      : null;
  const { memberId: carried, over: carriedOver } = member;
  const dropMember = useMemo<ViewState["dropMember"]>(() => {
    if (carried === null) return null;
    const over = carriedOver === null || carriedOver.tier !== null ? null : subjectOf(carriedOver.target);
    return { memberId: carried, over };
  }, [carried, carriedOver]);

  // --- moves ------------------------------------------------------------------------------------------------
  /** The cards whose "Move to…" is open, and the view that waits for the choice. */
  const [moving, setMoving] = useState<{
    readonly cardIds: readonly CardId[];
    readonly chosen: (answer: ViewAnswer) => void;
  } | null>(null);
  const movingCards = (moving?.cardIds ?? []).flatMap((cardId) => graph.cards.get(cardId) ?? []);
  // Somebody else can delete or hide the cards meanwhile. Then nothing is left to choose for.
  const nothingToMove = moving !== null && movingCards.length === 0;
  useEffect(() => {
    if (!nothingToMove) return;
    moving?.chosen("refused");
    setMoving(null);
  }, [nothingToMove, moving]);
  /** The Ask of the pending move whose dialog is open. */
  const [openMoveId, setOpenMoveId] = useState<AskId | null>(null);
  const openMove = pending.find((move) => move.ask.id === openMoveId);
  const answerMove = async (move: PendingMove, input: AskAnswer) => {
    if (!askSource) return;
    store.setNotice(await answerMoveAsk(askSource, move, input));
    onAsksChanged?.();
  };
  const cancelMove = async (move: PendingMove) => {
    const result = await store.run("ask.cancel", { askId: move.ask.id });
    if (result.ok) store.setNotice(`Cancelled the move of ${subjectName(move.subject)}.`);
    onAsksChanged?.();
  };
  /** The places as the last render drew them, for tiles that land later. */
  const drawnTiles = useRef({ graph, layout });
  useInsertionEffect(() => {
    drawnTiles.current = { graph, layout };
  });
  /** Saves the places of tiles that came into a Room, in the render that shows them there. */
  const land = (roomId: RoomId, coming: readonly Coming[], what: string, asked: boolean) => {
    const { graph: seen } = drawnTiles.current;
    facts.onLayout(
      (current) => landTiles(seen, current, roomId, coming),
      // The yes to the move was for this place, so the person puts it there and the view asks no second time.
      asked ? undefined : by,
      undefined,
      `${what} now in ${nameOf(seen, { roomId }) ?? "the Room"}, at a free place.`,
    );
  };

  /** Where the share of the view stands in the way, whoever may change that gets there with one press. */
  const sayNo = (request: ViewAsk, refused: string): string | ViewNotice => {
    const message = viewRefusesOnly(request, rights);
    return message !== null && mayShareView(rights, by)
      ? { message, view: by, change: `Change what ${name} may do` }
      : refused;
  };

  // --- deletes ----------------------------------------------------------------------------------------------
  /** The app card whose delete waits for the warning dialog. */
  const [deleting, setDeleting] = useState<{
    readonly cardId: CardId;
    readonly answered: (answer: ViewAnswer) => void;
  } | null>(null);
  const deletingCard = deleting === null ? undefined : graph.cards.get(deleting.cardId);
  const deletingPlace = deletingCard && graph.cards.get(leftOnMachine(deletingCard)?.placeId as CardId);
  const endDeleting = (answer: ViewAnswer) => {
    deleting?.answered(answer);
    setDeleting(null);
  };
  const deleteCard = async (card: Card, removed: Removed = null): Promise<Answer> => {
    // Its person said yes to both in the dialog. A second question could keep a card whose app is gone.
    const asked = removed !== null && leavesToPerson("card.delete", cardTarget(card.id), rights);
    const deleted = await store.run("card.delete", { cardId: card.id }, asked ? {} : { view: by });
    const { title } = cardFace(card);
    if (deleted.ok)
      store.setNotice(
        undoable(
          removed
            ? `Removed the app${removed === "data" ? " and its data" : ""} and deleted ${title}. Undo brings back only the card.`
            : `Deleted ${title}.`,
          [deleted],
        ),
      );
    else if (removed) store.setNotice(cardStays(card, removed, resultNotice(deleted)));
    return answerOf(deleted);
  };
  /** Its app went just before, so nobody may think that nothing happened. */
  const cardStays = (card: Card, removed: Removed, why: string | null) =>
    `Removed the app of ${cardFace(card).title}${removed === "data" ? " and its data" : ". Its data stays on the machine"}. The card is still there: ${why}`;
  /** Checks the right again: the dialog can have been open for a while. */
  const confirmDelete = async (card: Card, removed: Removed) => {
    const refused = refusalOf({ ask: "delete-card", cardId: card.id }, rights);
    if (refused !== null)
      store.setNotice(
        removed ? cardStays(card, removed, refused) : sayNo({ ask: "delete-card", cardId: card.id }, refused),
      );
    const answered = deleting?.answered;
    setDeleting(null);
    const answer = refused === null ? await deleteCard(card, removed) : TOLD;
    answered?.(typeof answer === "object" && "refused" in answer ? "refused" : answer);
  };

  // --- menus ------------------------------------------------------------------------------------------------
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  /** What the open menu is about, as `JSON`. */
  const menuKey = useRef("");
  /** What had the focus when a view opened a menu: the focus goes back there. */
  const menuOpener = useRef<HTMLElement | null>(null);
  /** The same when it is the button of the menu. A press on it closes the menu, and not once more by itself. */
  const menuButton = useRef<HTMLElement | null>(null);
  const closeMenu = (refocus: boolean) => {
    menu?.closed();
    setMenu(null);
    if (!refocus || menu === null) return;
    const { of } = menu;
    if (of !== null && "cardId" in of)
      document.querySelector<HTMLElement>(`[data-card="${CSS.escape(of.cardId)}"]`)?.focus();
    else menuOpener.current?.focus();
  };
  const copy = (text: string) => {
    if (!navigator.clipboard) {
      store.setNotice("This browser gives no clipboard to the page.");
      return;
    }
    navigator.clipboard.writeText(text).then(
      () => store.setNotice(`Copied ${text}.`),
      (error: unknown) => store.setNotice(`Could not copy ${text}: ${String(error)}`),
    );
  };
  /** Opens a menu, and one after the other when an entry opens the next. */
  const openMenu = (
    first: Omit<OpenMenu, "closed" | "items">,
    itemsOf: (next: (label: string, items: readonly MenuItem[]) => void) => readonly MenuItem[],
  ) =>
    new Promise<ViewAnswer>((answer) => {
      const open = (label: string, items: readonly MenuItem[]) => {
        let chosen = false;
        setMenu({
          ...first,
          label,
          items: items.map((item) => ({
            ...item,
            onSelect: () => {
              chosen = true;
              followed = false;
              item.onSelect();
              if (!followed) answer({ picked: item.id });
            },
          })),
          // The menu closes right before it runs a choice.
          closed: () => queueMicrotask(() => !chosen && answer("refused")),
        });
      };
      let followed = false;
      open(
        first.label,
        itemsOf((label, items) => {
          followed = true;
          open(label, items);
        }),
      );
    });
  const showMenu = (request: Extract<ViewAsk, { ask: "menu" }>): Promise<ViewAnswer> | "refused" => {
    const { of } = request;
    const entries = request.entries ?? NO_LIST;
    const also = request.also ?? NO_LIST;
    const nameHere = request.nameHere === true;
    const key = JSON.stringify(of);
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // A second press on the button of the open menu closes it.
    const button = focused?.getAttribute("aria-haspopup") === "menu" ? focused : null;
    const again = menu !== null && menuKey.current === key && button !== null;
    menu?.closed();
    if (again) {
      setMenu(null);
      return "refused";
    }
    menuKey.current = key;
    menuOpener.current = focused;
    menuButton.current = button;
    const menuFacts: MenuFacts = {
      graph,
      snapshot,
      now,
      shares: store.access !== undefined,
      history: onOpenHistory !== undefined,
      icons: onChangeIcon !== undefined,
      ask: (each) => void ask({ ...each, screen }),
      stops: (each) => refusalOf(each, rights, refusalMessage),
      copy,
    };
    const anchor = inside(request.at);
    const start = (
      label: string,
      subject: ViewSubject | null,
      items:
        readonly MenuItem[] | ((next: (label: string, items: readonly MenuItem[]) => void) => MenuItem[]),
    ) =>
      openMenu({ label, anchor, of: subject }, (next) => {
        const more = (after: NonNullable<(typeof entries)[number]["more"]>) =>
          next(after.title, withEntries(NO_LIST, after.entries, more));
        return withEntries(typeof items === "function" ? items(next) : items, entries, more);
      });
    if ("title" in of) return start(of.title, null, NO_LIST);
    if ("cardIds" in of) {
      const cardIds = of.cardIds.filter((cardId) => graph.cards.has(cardId));
      const card = graph.cards.get(cardIds[0]!)!;
      return start(`${cardIds.length} cards`, null, pickedItems(menuFacts, cardIds, card));
    }
    if ("cardId" in of) {
      const card = graph.cards.get(of.cardId)!;
      const main = drawn.cards.find((each) => each.id === of.cardId)?.main ?? null;
      return start(`${cardFace(card).title} actions`, of, [
        ...(also.includes("main") ? mainItems(menuFacts, of.cardId, main) : []),
        ...cardItems(menuFacts, card),
      ]);
    }
    const room = graph.rooms.get(of.roomId)!;
    const here: MenuItem[] =
      also.includes("new-card") && facts.onNewCard
        ? [
            {
              id: "new",
              label: "New card here",
              onSelect: () => menuFacts.ask({ ask: "new", what: "card", roomId: room.id }),
            },
          ]
        : [];
    if (room.parentRoomId === null)
      return start(`Room ${room.name} actions`, of, [...here, ...roomItems(menuFacts, room, nameHere)]);
    return start(`Folder ${room.name} actions`, of, (next) => [
      ...here,
      ...folderItems(menuFacts, room, nameHere, () =>
        next(`Move ${room.name} to`, folderMoveItems(menuFacts, room)),
      ),
    ]);
  };

  // --- what a view asks for ---------------------------------------------------------------------------------
  /** Does a request that `refusalOf` let through, so what it names is there. */
  const answer = async (request: ViewAsk): Promise<Answer> => {
    switch (request.ask) {
      case "knows":
        page.onKnows(request.things);
        return "done";
      case "select":
        facts.onSelect(new Set(request.cardIds.filter((cardId) => graph.cards.has(cardId))));
        return "done";
      case "lens":
        if (request.lens) page.setLens(request.lens);
        if (request.show) writeUiPrefs(request.show);
        return "done";
      case "highlight":
        page.highlight(request.memberId);
        return "done";
      case "open-card":
        onOpenCard(request.cardId);
        return "done";
      case "open-member":
        if (!onInspectMember) return "unknown";
        onInspectMember(request.memberId);
        return "done";
      case "open-history":
        if (!onOpenHistory) return "unknown";
        onOpenHistory(request.of);
        return "done";
      case "open-icons":
        if (!onChangeIcon) return "unknown";
        onChangeIcon(request.cardId);
        return "done";
      case "what-to-do":
        if (openProblem === null) return "unknown";
        if (drawn.cards.find((each) => each.id === request.cardId)?.advice == null)
          return { refused: "Nothing is wrong with this card any more." };
        openProblem({ cardId: request.cardId });
        return "done";
      case "visit": {
        const main = drawn.cards.find((each) => each.id === request.cardId)?.main;
        const url = main?.kind === "visit" ? addressUrl(main.url) : null;
        if (url === null) return { refused: "This address does not open in a browser." };
        window.open(url, "_blank", "noopener,noreferrer");
        return "done";
      }
      case "run-action": {
        const card = graph.cards.get(request.cardId);
        const main = drawn.cards.find((each) => each.id === request.cardId)?.main;
        if (!card || main?.kind !== "action") return { refused: GONE };
        if (!facts.onRunAction) return "unknown";
        facts.onRunAction(card, main.name, by);
        return "done";
      }
      case "open-request": {
        const move = pending.find((each) => each.ask.id === request.askId);
        if (!move) return { refused: GONE };
        if (move.view === null) requested?.open(request.askId);
        else setOpenMoveId(request.askId);
        return "done";
      }
      case "menu":
        return told(await showMenu(request));
      case "share": {
        const { of } = request;
        const at = request.at ?? null;
        spot.current = at;
        if (of === null) setShare(null);
        else if (at !== null && share !== null && sameSubject(share.of, of)) placeShare();
        // Sharing always starts at the list of who has access, and not in an editor that was left open.
        else setShare({ of, turn: (share?.turn ?? 0) + 1 });
        return "done";
      }
      case "edit-name": {
        const { of } = request;
        setNaming(of === null ? null : { of, name: nameOf(graph, of) ?? "", here: request.here === true });
        return "done";
      }
      case "choose-room":
        // The list opens once: a second request takes the place of the first.
        moving?.chosen("refused");
        return told(
          await new Promise<ViewAnswer>((chosen) => setMoving({ cardIds: request.cardIds, chosen })),
        );
      case "new":
        if (request.what === "room") facts.onNewRoom?.();
        else facts.onNewCard?.(request.roomId);
        return "done";
      case "search":
        facts.onSearch?.(request.text);
        return "done";
      case "place-tiles": {
        const { tiles } = request;
        // They show at once, with the Undo of the page. The answer waits for kitshn, because a question or a refusal takes
        // them back.
        const kept = new Promise<boolean>((heard) =>
          facts.onLayout((current) => patchTiles(current, tiles), by, heard),
        );
        if (request.all === true)
          facts.onArranged?.({ before: layout, rooms: patchTiles(layout, tiles).rooms });
        return (await kept) ? "done" : TOLD;
      }
      case "read-pages":
        for (const cardId of request.cardIds) {
          const address = addresses.get(cardId);
          if (address !== undefined) store.siteMeta.load(cardId, address, by);
        }
        return "done";
      case "show-previews":
        setPreviews(request.previews);
        setPreviewsOver(viewBoxIn(frame.current!));
        return "done";
      case "move-cards": {
        const { cardIds, roomId, reason } = request;
        // Without the right on the Screen the cards still move, and find a place of their own.
        const slots = viewMayPart("move-cards", "slots", rights) ? request.slots : undefined;
        const cards = cardIds.flatMap((cardId) => graph.cards.get(cardId) ?? []);
        const leaving = cards.filter((card) => card.roomId !== roomId);
        if (leaving.length === 0) return "done";
        const coming = slots?.map(({ cardId, ...rect }) => ({ ...rect, key: targetKey(cardTarget(cardId)) }));
        const [first] = slots ?? NO_LIST;
        const asked = asksForBoth(request, rights);
        const waitsThere =
          coming !== undefined &&
          first !== undefined &&
          leaving.some((card) => card.id === first.cardId) &&
          slotIsFree(graph, layout, roomId, coming);
        setMoved((before) => ({ cardIds, turn: (before?.turn ?? 0) + 1 }));
        const { ok, waits } = await moveCards(store, graph, cards, roomId, {
          click: true,
          intent: reason,
          view: by,
          keeps: (folder) => !viewMayPart("move-cards", "folders", rights, roomTarget(folder.id)),
          slots: waitsThere ? new Map([[first.cardId, rectIn(first)]]) : undefined,
          onLanded:
            coming &&
            (() =>
              land(
                roomId,
                coming,
                cards.length === 1
                  ? `${nameOf(graph, { cardId: cards[0]!.id }) ?? "The card"} is`
                  : `${cards.length} cards are`,
                asked,
              )),
        });
        return ok ? "done" : waits ? "waits" : TOLD;
      }
      case "move-room": {
        const { roomId, toRoomId } = request;
        const slot = viewMayPart("move-room", "slots", rights) ? request.slot : undefined;
        if (graph.rooms.get(roomId)?.parentRoomId === toRoomId) return "done";
        const asked = asksForBoth(request, rights);
        const [result] = await store.runBatch(
          [{ name: "room.move", input: { roomId, toParentRoomId: toRoomId } }],
          {
            click: true,
            view: by,
            onCommit: ([done]) => {
              if (done?.ok === true && slot)
                land(
                  toRoomId,
                  [{ ...rectIn(slot), key: folderKey(roomId) }],
                  `${nameOf(graph, { roomId }) ?? "The Folder"} is`,
                  asked,
                );
            },
          },
        );
        return answerOf(result);
      }
      case "turn-into-room":
        return answerOf(await store.run("room.turn_into_room", { roomId: request.folderId }, { view: by }));
      case "rename-card":
      case "rename-room": {
        const name = request.name.trim();
        const current = nameOf(graph, request);
        const started = naming !== null && sameSubject(naming.of, request) ? naming.name : current;
        if (name === "" || name === started) return "done";
        if (current !== started)
          return { refused: "The name changed or disappeared. Look at it again and try once more." };
        return answerOf(await store.runCall(renameCall(request, name), { view: by }));
      }
      case "new-folder":
        return answerOf(
          await store.run("room.create", { name: "New folder", parentRoomId: request.roomId }, { view: by }),
        );
      case "make-folder":
      case "make-room": {
        const cards =
          request.ask === "make-room"
            ? [graph.cards.get(request.cardId)!]
            : request.cardIds.flatMap((cardId) => graph.cards.get(cardId) ?? []);
        const slot =
          request.ask === "make-folder" && request.slot && viewMayPart("make-folder", "slots", rights)
            ? rectIn(request.slot)
            : undefined;
        const plan =
          request.ask === "make-room"
            ? roomPlan(graph, cards[0]!, request.wiresOf, Date.now())
            : folderPlan(cards, request.roomId);
        let result: OpResult<OpName> | undefined;
        await organize(store, plan, {
          gate: organizeGate(graph, snapshot, plan, Date.now()),
          view: by,
          ...(slot && { slot }),
          onAnswer: (given) => (result = given),
          onCommit: (roomId) => {
            const key = folderKey(roomId);
            if (slot)
              facts.onLayout(
                (current) => patchTiles(current, { slots: { [key]: slot } }),
                by,
                undefined,
                `The Folder “${plan.name}” is made. It is at a free place${plan.parentRoomId === null ? "" : ` in ${nameOf(graph, { roomId: plan.parentRoomId }) ?? "its Room"}`}.`,
              );
            setMade((before) => ({ roomId, turn: (before?.turn ?? 0) + 1 }));
          },
        });
        return answerOf(result);
      }
      case "delete-card": {
        const card = graph.cards.get(request.cardId)!;
        // `card.delete` alone leaves an app where it runs, so an app card asks first.
        const known = appKindOf(card) !== null || leftOnMachine(card) !== null;
        if (!known && workloadDriver(card) !== "unknown") return deleteCard(card);
        deleting?.answered("refused");
        return told(await new Promise<ViewAnswer>((answered) => setDeleting({ cardId: card.id, answered })));
      }
      case "delete-room": {
        const deleted = await store.run("room.delete", { roomId: request.roomId }, { view: by });
        const name = graph.rooms.get(request.roomId)?.name;
        if (deleted.ok) store.setNotice(undoable(`Deleted ${name}.`, [deleted]));
        return answerOf(deleted);
      }
      case "give-access":
        return giveAccess(request.of, request.memberId, request.level, by);
      case "call": {
        const { op, input } = request;
        if (!store.operate || !isOperation(op)) return "unknown";
        // A view can ask by itself, such as each second. Only somebody who presses something gets a question from it.
        const pressed = navigator.userActivation?.isActive !== false;
        const result = await store.operate(op, input, by, pressed);
        const question = confirmedBy(result);
        if (question !== undefined) store.setNotice(didWords(question, result));
        if (result.ok) return { result: result.data };
        // kitshn shows the button for the next step itself. The view hears what is wrong.
        const why = "error" in result ? (result.error.needs?.what ?? result.error.message) : "";
        return "askId" in result ? "waits" : { why: reasonFor(why, by, graph, snapshot) };
      }
    }
  };
  /**
   * The one way in and out for every request of every view. It looks at the right now, with the graph of now, also when
   * the request comes from a menu or a dialog that was open for a while. And nothing is refused without a word.
   */
  const serve = async (sent: ViewRequest): Promise<ViewAnswer> => {
    if (!isViewAsk(sent.ask)) return "unknown";
    if (isPausedView(by) && !BY_ITSELF.has(sent.ask)) {
      // A view can ask by itself all the time. Only somebody who presses something wonders why nothing happens.
      if (navigator.userActivation?.isActive !== false)
        store.setNotice(`You paused ${name}, so nothing happened. Press "Let it go on" first.`);
      return "refused";
    }
    const request = { ...sent, ...readableOnly(sent, rights) };
    const named = request.ask === "rename-card" || request.ask === "rename-room";
    if (named && naming !== null && sameSubject(naming.of, request)) setNaming(null);
    const refused =
      request.screen === screen
        ? refusalOf(request, rights)
        : "This Screen is not here any more, so nothing changed.";
    if (refused !== null && request.ask === "show-previews") setPreviews(NO_PREVIEWS);
    const given = refused === null ? await answer(request) : { refused };
    if (typeof given === "string" || !("refused" in given)) return given;
    if (given.refused !== null && !BY_ITSELF.has(request.ask))
      store.setNotice(refused === null ? given.refused : sayNo(request, refused));
    return "refused";
  };
  // Before the layout effects of the view, which can ask already.
  useInsertionEffect(() => {
    serving.current = serve;
  });

  const state: ViewState = {
    contract: VIEW_CONTRACT,
    screen,
    ...drawn,
    cards,
    facts: viewFacts,
    tiles: layout,
    selected,
    openCard: facts.openCard ?? null,
    spotlight,
    linked: isLinked,
    searchText,
    found,
    lens: page.lens,
    show,
    command: page.command,
    share: shared,
    naming,
    // A card can go while its list of Rooms is open, and then nothing is open any more.
    busy: naming !== null || movingCards.length > 0,
    moved,
    made,
    dropRoom: outside.dropRoom,
    dropMember,
    may,
    paused: snapshot.pauseMode === "off" ? null : snapshot.pauseMode === "pause" ? "pause" : "lockdown",
    look: { dark, phone: narrow || isPhoneDevice(), narrow, touch, stillness, covered },
    settings,
  };
  const cut = useCut(by, state, snapshot);
  const [firstMoving] = movingCards;
  const inFolder = (card: Card | undefined) =>
    card !== undefined && graph.rooms.get(card.roomId)?.parentRoomId != null;
  /** Only a Folder shows the env of its apps. A card has its "!". */
  const envCount =
    env.size === 0
      ? null
      : [...env].filter(([id, { blocksDeploy }]) => blocksDeploy.length > 0 && inFolder(graph.cards.get(id)))
          .length;
  const hasApps = [...graph.cards.values()].some((card) => inFolder(card) && appKindOf(card) !== null);
  const knowsLens = page.knows("lens");
  return (
    // The panel of the drag fades, so a drop reaches what lies under it (who-panel.css).
    <div ref={frame} className={cx("view-frame", carried !== null && "who-drag")} {...outside.handlers}>
      {pausedHere && !hasBar && (
        <div className="view-paused" role="status">
          <span>You paused {name}. It changes and opens nothing.</span>
          <Button size="sm" onClick={() => pauseView(by, false)}>
            Let it go on
          </Button>
        </div>
      )}
      <View state={cut} ask={ask} />
      {previews.length > 0 && previewsOver && (
        <PreviewLayer previews={previews} state={cut} over={previewsOver} />
      )}
      {outside.pill}
      {member.pill}
      {menu && (menu.of === null || isHere(graph, menu.of)) && (
        <MenuPopover
          key={menu.label}
          label={menu.label}
          items={menu.items}
          anchor={menu.anchor}
          onClose={closeMenu}
          opener={menuButton}
        />
      )}
      {naming && !naming.here && (
        <NameDialog
          naming={naming}
          onRename={(name) => void ask({ ...renameOf(naming.of, name), screen })}
          onClose={() => setNaming(null)}
        />
      )}
      {openMove && (
        <PendingMoveDialog
          move={openMove}
          graph={graph}
          complete={snapshot.admin}
          viewer={snapshot.viewer}
          now={now}
          onAnswer={answerMove}
          onCancel={cancelMove}
          canAnswer={askSource !== undefined}
          onClose={() => setOpenMoveId(null)}
        />
      )}
      {moving && firstMoving && (
        <Dialog
          open
          onClose={() => {
            moving.chosen("refused");
            setMoving(null);
          }}
          heading={`Move ${movingCards.length === 1 ? cardFace(firstMoving).title : `${movingCards.length} cards`} to…`}
          footer={
            <Button
              onClick={() => {
                moving.chosen("refused");
                setMoving(null);
              }}
            >
              Cancel
            </Button>
          }
        >
          <MoveTo
            graph={graph}
            cards={movingCards}
            viewer={snapshot.viewer}
            now={now}
            admin={snapshot.admin}
            pauseMode={snapshot.pauseMode}
            stops={(roomId) =>
              viewRefusalOf(
                { ask: "move-cards", cardIds: movingCards.map((card) => card.id), roomId },
                rights,
              )
            }
            always
            foot="Read only here. Open the card to edit Wires."
            onMove={(roomId, reason) => {
              setMoving(null);
              const cardIds = movingCards.map((card) => card.id);
              const move = { ask: "move-cards", cardIds, roomId, screen } as const;
              void ask(reason === undefined ? move : { ...move, reason }).then(moving.chosen);
            }}
          />
        </Dialog>
      )}
      {deletingCard && (
        <AppDeleteDialog
          card={deletingCard}
          app={appKindOf(deletingCard)}
          machine={deletingPlace ? cardFace(deletingPlace).title : "its machine"}
          source={facts.apps}
          // This dialog asks the person at the page and nobody else, so both steps have to be theirs alone.
          mayRemove={
            mayRemoveWithCard(graph, snapshot.viewer, deletingCard, now, gateOptionsOf(snapshot)) &&
            [leftOnMachine(deletingCard)!.remove, "card.delete"].every((op) =>
              leavesToPerson(op, cardTarget(deletingCard.id), rights),
            )
          }
          onOpenCard={() => {
            endDeleting("refused");
            onOpenCard(deletingCard.id);
          }}
          onDelete={(removed) => void confirmDelete(deletingCard, removed)}
          onClose={() => endDeleting("refused")}
        />
      )}
      {shared !== null && sharedTarget !== null && (
        <AccessMatrix
          ref={bindShare}
          reviewDrop={reviewDrop}
          key={targetKey(sharedTarget) + shared.turn}
          graph={graph}
          snapshot={snapshot}
          target={sharedTarget}
          now={now}
          runCall={store.runCall}
          runBatch={store.runBatch}
          store={store}
          dropTier={dropTier}
          pending={accessPending(actions, sharedTarget)}
          highlight={page.who}
          nav={{
            onOpenCard,
            ...(facts.onFocusRoom ? { onFocusRoom: facts.onFocusRoom } : {}),
            ...(knowsLens
              ? { onHighlightMember: page.highlight }
              : onInspectMember
                ? { onHighlightMember: onInspectMember }
                : {}),
            ...(onInspectMember ? { onInspectMember } : {}),
          }}
          onNewMember={facts.onNewMember}
          onClose={() => setShare(null)}
        />
      )}
      {/* In a portal, so no event of the lens menu bubbles to the view. */}
      {knowsLens &&
        facts.lensHost &&
        createPortal(
          <LensMenu
            graph={graph}
            lens={page.lens}
            onLens={page.setLens}
            overlays={{ pendingMoves: settings.pendingOnMap, envAlerts: settings.envAlerts }}
            onOverlays={({ pendingMoves: pendingOnMap, envAlerts }) =>
              writeUiPrefs({
                ...(pendingOnMap === undefined ? {} : { pendingOnMap }),
                ...(envAlerts === undefined ? {} : { envAlerts }),
              })
            }
            pendingCount={pending.length}
            envCount={envCount}
            hasApps={hasApps}
          />,
          facts.lensHost,
        )}
    </div>
  );
}

/** A slot without what else its sender put into it. */
const rectIn = ({ col, row, w, h }: ViewRect) => {
  const span = toSpan(w, h);
  return { col, row, w: span.w, h: span.h };
};

const renameOf = (of: ViewSubject, name: string) =>
  "cardId" in of
    ? ({ ask: "rename-card", cardId: of.cardId, name } as const)
    : ({ ask: "rename-room", roomId: of.roomId, name } as const);

function NameDialog({
  naming,
  onRename,
  onClose,
}: {
  readonly naming: NonNullable<ViewState["naming"]>;
  readonly onRename: (name: string) => void;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(naming.name);
  return (
    <Dialog
      open
      onClose={onClose}
      className="rename-dialog"
      heading={`Rename ${naming.name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={name.trim() === ""} onClick={() => onRename(name)}>
            Rename
          </Button>
        </>
      }
    >
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          onRename(name);
        }}
      >
        <Field
          label="Name"
          value={name}
          maxLength={"cardId" in naming.of ? 120 : 80}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setName(event.target.value)}
        />
      </form>
    </Dialog>
  );
}
