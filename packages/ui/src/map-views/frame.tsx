// The frame around every view of the Rooms. It gives a view its state and answers what it asks for (view-contract.ts of
// core). Menus, dialogs, moves, sharing and the drops from outside live here, so each view does them through the same
// code and none of them holds a right of its own.
import {
  PRIVATE_ROOM_ID,
  cardTarget,
  roomTarget,
  targetKey,
  workloadDriver,
  type AskId,
  type Card,
  type CardId,
  type Graph,
  type KernelCall,
  type MemberId,
  type Room,
  type RoomId,
  type Target,
  VIEW_CONTRACT,
  type ViewAnswer,
  type ViewProps,
  type ViewRequest,
  type ViewState,
} from "@kitshn/core/client";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import type { AskAnswer, AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import type { MovingRequest } from "../ask/use-identity.ts";
import { useUiPrefs } from "../lib/prefs.ts";
import { useHold } from "../lib/reload.ts";
import { useMachineBadges } from "../panels/Connection.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import { AccessMatrix } from "../rooms/AccessMatrix.tsx";
import { GATE_GLYPH, gateSentence } from "../rooms/ActionGate.tsx";
import type { Activity } from "../rooms/activity.ts";
import { kernelCall } from "../rooms/apply.ts";
import { appKindOf } from "../rooms/app-ops.ts";
import { AppDeleteDialog } from "../rooms/AppOps.tsx";
import type { TakenDrop } from "../rooms/drop/take.ts";
import { cardFace } from "../rooms/face.ts";
import { MOBILE_BREAKPOINT } from "../rooms/grid.ts";
import { gateOptionsOf, kernelGate } from "../rooms/impact.ts";
import { cardDeleteBlock, topRooms } from "../rooms/model.ts";
import { MoveTo } from "../rooms/MoveTo.tsx";
import { accessPending, type PendingAction } from "../rooms/pending-actions.ts";
import { pendingMoves, requestedMoves, subjectName, type PendingMove } from "../rooms/pending-moves.ts";
import { PendingMoveDialog, answerMove as answerMoveAsk } from "../rooms/PendingMoves.tsx";
import { checksAddress } from "../rooms/site-face.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";
import { moveCards, undoable, type MoveOptions, type useRooms } from "../rooms/store.ts";
import type { NewShare } from "../rooms/WireEditor.tsx";
import { useEnvAnswers, useEnvRound, type EnvChecks } from "../rooms/use-env-checks.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";
import type { StoresSource } from "../viewers/stores.ts";
import type { Issue } from "../views/health.ts";
import { useCovered, type Covered } from "./covered.ts";
import { useOutsideDrop, type OutsideDropHandlers } from "./outside-drop.tsx";
import { roomsAndCards, searchOf } from "./state.ts";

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
  readonly now: number;
  readonly store: { readonly access?: ReturnType<typeof useRooms>["access"] } & Pick<
    ReturnType<typeof useRooms>,
    "run" | "runCall" | "runBatch" | "setNotice" | "siteMeta" | "trackAction"
  >;
  /**
   * The changes of this tab under way (`useRooms().actions`): a move draws as a pending move, a new card, Folder or
   * Room as a ghost, and a delete, rename or access change as a mark on its tile, until it ends.
   */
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
  readonly onRunAction?: (card: Card, action: string) => void;
  /** The app cards whose app this tab removed: their delete needs no warning. */
  readonly removedApps: ReadonlySet<CardId>;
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
  /** One passive read for store connectors and env badges. */
  readonly checkMany?: StoresSource["checkMany"];
  readonly onNewRoom?: () => void;
  /** Opens the dialog of a new card, for this Room or for one that the dialog proposes. */
  readonly onNewCard?: (roomId: RoomId | null) => void;
  readonly onClearSearch?: () => void;
  /** Opens the History on one card or Room ("View history" in their menus). */
  readonly onOpenHistory?: (init: { readonly cardId?: CardId; readonly roomId?: RoomId }) => void;
  /** Opens the Who panel on a Member. */
  readonly onInspectMember?: (memberId: MemberId | null) => void;
  /** Opens the New Member wizard from the Wire editor of the Access Matrix, with its target and level. */
  readonly onNewMember?: (share: NewShare) => void;
}

/** A name that somebody edits. `inline`: in the title of its Room on the Map, and not in a dialog. */
export interface Renaming {
  readonly target: Target;
  readonly original: string;
  readonly value: string;
  readonly inline: boolean;
}

/** What the Map puts into the menu of a Room or Folder. Another view has no names to edit in place, windows or tiles. */
export interface MapMenuExtras {
  readonly renameInline?: boolean;
  readonly window?: { readonly open: boolean; readonly toggle: () => void; readonly close: () => void };
  readonly sizes?: () => readonly MenuItem[];
}

/**
 * NOT part of the contract of a view: what only the Map of kitshn gets besides `state` and `ask`. The Map draws Wires,
 * places tiles and drags them to a slot, so it calls the parts of the frame directly. Never give this to another view.
 */
export interface MapOnlyInput {
  readonly pending: readonly PendingMove[];
  readonly showMove: (id: AskId) => void;
  readonly moveAll: (
    cards: readonly Card[],
    toRoomId: RoomId,
    intent?: string,
    options?: Omit<MoveOptions, "intent">,
  ) => Promise<ViewAnswer>;
  /** What the Map wants to hear, to play a landing or to close the window of a Folder that is gone. */
  readonly listen: (heard: MapHears) => void;
  readonly renaming: Renaming | null;
  readonly setRenaming: (next: Renaming | null) => void;
  readonly startRename: (target: Target, inline?: boolean) => void;
  readonly commitRename: () => void;
  /** The target of the Access Matrix, which the Map places beside its Room. `turn` rises with each Share. */
  readonly share: { readonly target: Target | null; readonly turn: number };
  readonly setShare: (target: Target | null) => void;
  readonly cardItems: (card: Card) => MenuItem[];
  readonly roomItems: (room: Room, extras?: MapMenuExtras) => MenuItem[];
  readonly folderItems: (folder: Room, anchor: MenuAnchor, extras?: MapMenuExtras) => MenuItem[];
  readonly openCardMenu: (cardId: CardId, anchor: MenuAnchor) => void;
  readonly openMenu: (menu: OpenMenu) => void;
  /** A dialog of the frame has the keys now. */
  readonly busy: boolean;
  readonly dropHandlers: OutsideDropHandlers;
}

export interface MapHears {
  readonly moved?: (card: Card) => void;
  readonly dismantled?: (folders: readonly RoomId[]) => void;
}

interface OpenMenu {
  readonly label: string;
  readonly items: readonly MenuItem[];
  readonly anchor: MenuAnchor;
}

const NO_ASKS: readonly AskView[] = [];
const NO_ACTIONS: readonly PendingAction[] = [];
const NO_REQUESTS: readonly MovingRequest[] = [];
const NO_ISSUES: readonly Issue[] = [];
const NO_CHECKS: EnvChecks = new Map();
const NOT_COVERED: Covered = { right: 0, bottom: 0 };
const NOWHERE = { roomId: null, turn: 0 } as const;

/** What came of a request. A refusal says why, or null when the person knows already: they said no, or read it. */
type Answer = Exclude<ViewAnswer, "refused"> | { readonly refused: string | null };
const TOLD: Answer = { refused: null };
/** The same words for what is gone and for what this viewer may not see. */
const GONE: Answer = { refused: "This is not here any more, so nothing changed." };
const told = (answer: ViewAnswer): Answer => (answer === "refused" ? TOLD : answer);

/** Keeps a menu on the page, whatever spot a view names. */
const inside = ({ x, y }: MenuAnchor): MenuAnchor => ({
  x: Number.isFinite(x) ? Math.max(0, Math.min(x, window.innerWidth)) : 0,
  y: Number.isFinite(y) ? Math.max(0, Math.min(y, window.innerHeight)) : 0,
});

/**
 * One view and what it needs. `initialShare`: the Access Matrix that a reload brings back. `shown`: a Room that the page
 * wants in view.
 */
export function useViewFrame(
  facts: FrameFacts,
  given: {
    readonly checks?: EnvChecks;
    readonly covered?: Covered;
    readonly initialShare?: Target | null;
    readonly shown?: { readonly roomId: RoomId | null; readonly turn: number };
  },
): ViewProps & { readonly mapOnly: MapOnlyInput; readonly overlays: ReactNode } {
  const shown = given.shown ?? NOWHERE;
  const checks = given.checks ?? NO_CHECKS;
  const covered = given.covered ?? NOT_COVERED;
  const { graph, snapshot, now, store, activity, selection, onOpenCard, onChangeIcon, requested } = facts;
  const { askSource, onAsksChanged, onOpenHistory, removedApps } = facts;
  const asksToAnswer = facts.asksToAnswer ?? NO_ASKS;
  const myAsks = facts.myAsks ?? NO_ASKS;
  const actions = facts.actions ?? NO_ACTIONS;
  const gateOpts = gateOptionsOf(snapshot);

  // --- what a view reads ------------------------------------------------------------------------------------
  const pending = useMemo(
    () => [
      ...pendingMoves(graph, asksToAnswer, myAsks, now),
      ...requestedMoves(graph, requested?.toAnswer ?? NO_REQUESTS, requested?.mine ?? NO_REQUESTS, now),
    ],
    [graph, asksToAnswer, myAsks, now, requested?.mine, requested?.toAnswer],
  );
  const machines = useMachineBadges(graph);
  const narrow = usePhone();
  const touch = useSyncExternalStore(TOUCH.subscribe, TOUCH.now);
  const stillness = useSyncExternalStore(STILL.subscribe, STILL.now);
  const dark = useSyncExternalStore(onTheme, isDark);
  const issues = facts.issues ?? NO_ISSUES;
  const drawn = useMemo(
    () => roomsAndCards({ graph, snapshot, now, activity, actions, pending, machines, issues, checks }),
    [graph, snapshot, now, activity, actions, pending, machines, issues, checks],
  );
  const spotlight = facts.spotlight ?? null;
  const search = useMemo(
    () => (spotlight !== null && graph.cards.has(spotlight) ? null : searchOf(graph, facts.search)),
    [graph, facts.search, spotlight],
  );
  const selected = useMemo(() => [...selection], [selection]);
  const show = useMemo(
    () =>
      spotlight !== null && graph.cards.has(spotlight)
        ? { cardId: spotlight, roomId: null, turn: shown.turn }
        : shown.roomId === null
          ? null
          : { cardId: null, roomId: shown.roomId, turn: shown.turn },
    [graph, spotlight, shown.roomId, shown.turn],
  );
  // --- drops from outside the page --------------------------------------------------------------------------
  const outside = useOutsideDrop({
    graph,
    snapshot,
    now,
    setNotice: store.setNotice,
    onDrop: facts.onDrop,
  });

  const state: ViewState = {
    contract: VIEW_CONTRACT,
    ...drawn,
    selected,
    openCard: facts.openCard ?? null,
    search,
    show,
    dropRoom: outside.dropRoom,
    paused: snapshot.pauseMode === "off" ? null : snapshot.pauseMode === "pause" ? "pause" : "lockdown",
    look: { dark, phone: narrow || isPhoneDevice(), touch, stillness, covered },
  };

  // --- moves ------------------------------------------------------------------------------------------------
  const hears = useRef<MapHears>({});
  const listen = useCallback((heard: MapHears) => {
    hears.current = heard;
  }, []);
  /**
   * Moves cards; a Folder that they leave empty goes. When the rule preview already says the move needs a passkey, the
   * store sends the first call through the passkey app, so it never shows `Moving…` first.
   */
  const moveAll: MapOnlyInput["moveAll"] = async (cards, toRoomId, intent, options) => {
    const { ok, waits, dismantled } = await moveCards(store, graph, cards, toRoomId, { ...options, intent });
    if (dismantled.length > 0) hears.current.dismantled?.(dismantled);
    return ok ? "done" : waits ? "waits" : "refused";
  };
  /** The cards whose "Move to…" is open, and the view that waits for the choice. */
  const [moving, setMoving] = useState<{
    readonly cardIds: readonly CardId[];
    readonly chosen?: (answer: ViewAnswer) => void;
  } | null>(null);
  const movingCards = (moving?.cardIds ?? []).flatMap((id) => graph.cards.get(id) ?? []);
  const closeMoving = () => {
    moving?.chosen?.("refused");
    setMoving(null);
  };

  /** The Ask of the pending move whose dialog is open. */
  const [openMoveId, setOpenMoveId] = useState<AskId | null>(null);
  const showMove = (id: AskId) =>
    pending.some((move) => move.ask.id === id && move.view === null)
      ? requested?.open(id)
      : setOpenMoveId(id);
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

  // --- names, deletes and sharing ---------------------------------------------------------------------------
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  useHold(renaming !== null);
  const currentName = (target: Target) => {
    if (target.targetKind === "card") {
      const card = graph.cards.get(target.targetId);
      return card && cardFace(card).title;
    }
    return graph.rooms.get(target.targetId)?.name;
  };
  const checkedRename = (target: Target, name: string): Call | null => {
    const call: Call =
      target.targetKind === "card"
        ? { name: "card.set_data", input: { cardId: target.targetId, name } }
        : { name: "room.rename", input: { roomId: target.targetId, name } };
    const gate = kernelGate(graph, snapshot.viewer, kernelCall(call), now, gateOpts);
    if (gate.kind !== "deny") return call;
    store.setNotice(gate.reason);
    return null;
  };
  const startRename = (target: Target, inline = false) => {
    if (target.targetKind === "room" && target.targetId === PRIVATE_ROOM_ID) return;
    const original = currentName(target);
    if (original === undefined || !checkedRename(target, original)) return;
    setRenaming({ target, original, value: original, inline });
  };
  const commitRename = () => {
    if (!renaming) return;
    const { target, original } = renaming;
    const name = renaming.value.trim();
    setRenaming(null);
    if (name === "" || name === original) return;
    if (currentName(target) !== original) {
      store.setNotice("The name changed or disappeared. Look at it again and try once more.");
      return;
    }
    const call = checkedRename(target, name);
    if (call) void store.runCall(call);
  };
  const deleteRoom = async (room: Room) => {
    const deleted = await store.run("room.delete", { roomId: room.id });
    if (deleted.ok) store.setNotice(undoable(`Deleted ${room.name}.`, [deleted]));
  };
  /** The app card whose delete waits for the warning dialog. */
  const [deleting, setDeleting] = useState<CardId | null>(null);
  const deletingCard = deleting === null ? undefined : graph.cards.get(deleting);
  const deleteCard = async (card: Card) => {
    setDeleting(null);
    const deleted = await store.run("card.delete", { cardId: card.id });
    if (deleted.ok) store.setNotice(undoable(`Deleted ${cardFace(card).title}.`, [deleted]));
  };
  /** Share in a menu always starts at the list of who has access, and not in an editor that was left open. */
  const [share, setShareState] = useState<MapOnlyInput["share"]>({
    target: given.initialShare ?? null,
    turn: 0,
  });
  const setShare = (target: Target | null) => setShareState(({ turn }) => ({ target, turn }));

  // --- menus ------------------------------------------------------------------------------------------------
  const [cardMenu, setCardMenu] = useState<{
    readonly cardId: CardId;
    readonly anchor: MenuAnchor;
    /** The view shows the main action of a card, so its menu has it too. */
    readonly withMain?: boolean;
  } | null>(null);
  const mainItem = (cardId: CardId): MenuItem[] => {
    const main = state.cards.find((each) => each.id === cardId)?.main;
    return main
      ? [
          {
            id: "main",
            label: main.kind === "visit" ? "Visit" : main.title,
            onSelect: () => void ask({ ask: "main", cardId }),
          },
        ]
      : [];
  };
  /** The menu of a Room, a Folder or the empty canvas, with its items as they were at the click. */
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  /** What had the focus when a view opened a menu: the focus goes back there. */
  const menuOpener = useRef<HTMLElement | null>(null);
  const menuCard = cardMenu === null ? undefined : graph.cards.get(cardMenu.cardId);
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
  const historyItem = (init: { readonly cardId?: CardId; readonly roomId?: RoomId }): MenuItem[] =>
    onOpenHistory ? [{ id: "history", label: "View history", onSelect: () => onOpenHistory(init) }] : [];
  const shareItem = (target: Target): MenuItem => ({
    id: "access",
    label: store.access ? "Share" : "Access Matrix",
    onSelect: () => setShareState(({ turn }) => ({ target, turn: turn + 1 })),
  });
  const cardItems = (card: Card): MenuItem[] => {
    const address = checksAddress(snapshot.siteReleases[card.id]) ? null : cardFace(card).address;
    return [
      { id: "open", label: "Open", onSelect: () => onOpenCard(card.id) },
      // The card panel holds the name and notes (`CardAbout`).
      { id: "rename", label: "Rename or edit notes", onSelect: () => onOpenCard(card.id) },
      ...(onChangeIcon &&
      kernelGate(graph, snapshot.viewer, { op: "card.set_data", input: { cardId: card.id } }, now, gateOpts)
        .kind !== "deny"
        ? [{ id: "icon", label: "Change icon…", onSelect: () => onChangeIcon(card.id) }]
        : []),
      shareItem(cardTarget(card.id)),
      { id: "move", label: "Move to…", onSelect: () => setMoving({ cardIds: [card.id] }) },
      ...historyItem({ cardId: card.id }),
      { id: "copy-id", label: "Copy card ID", onSelect: () => copy(card.id) },
      {
        id: "copy",
        label: "Copy address",
        disabled: address === null,
        onSelect: () => {
          if (address !== null) copy(addressUrl(address) ?? address);
        },
      },
      {
        id: "delete",
        label: "Delete card",
        danger: true,
        ...cardDeleteBlock(graph, card),
        onSelect: () => {
          // `card.delete` alone leaves an app running, so an app card asks first.
          const known = appKindOf(card) !== null && !removedApps.has(card.id);
          if (known || workloadDriver(card) === "unknown") setDeleting(card.id);
          else void deleteCard(card);
        },
      },
    ];
  };
  /** The Rooms and Folders with something in them. */
  const filled = useMemo(
    () =>
      new Set([
        ...[...graph.cards.values()].map((card) => card.roomId),
        ...[...graph.rooms.values()].flatMap((room) => room.parentRoomId ?? []),
      ]),
    [graph],
  );
  const deleteItem = (room: Room, label: string): MenuItem => {
    const isPrivate = room.id === PRIVATE_ROOM_ID;
    const stays = isPrivate || filled.has(room.id);
    return {
      id: "delete",
      label,
      danger: true,
      disabled: stays,
      ...(stays
        ? { hint: isPrivate ? "The Private room stays." : "Move its cards and folders out first." }
        : {}),
      onSelect: () => void deleteRoom(room),
    };
  };
  const newFolder = (roomId: RoomId) =>
    store.run("room.create", { name: "New folder", parentRoomId: roomId });
  /** The actions of a top-level Room. */
  const roomItems: MapOnlyInput["roomItems"] = (room, extras) => {
    const isPrivate = room.id === PRIVATE_ROOM_ID;
    return [
      ...(isPrivate && store.access ? [shareItem(roomTarget(room.id))] : []),
      // The kernel never wires or renames Private.
      ...(isPrivate
        ? []
        : [
            shareItem(roomTarget(room.id)),
            {
              id: "rename",
              label: "Rename",
              onSelect: () => startRename(roomTarget(room.id), extras?.renameInline === true),
            },
          ]),
      ...historyItem({ roomId: room.id }),
      { id: "copy-id", label: "Copy Room ID", onSelect: () => copy(room.id) },
      { id: "folder", label: "New folder", onSelect: () => void newFolder(room.id) },
      deleteItem(room, "Delete room"),
    ];
  };
  /** The Rooms that a Folder can move into, with the gate of each move under its name. */
  const folderMoveItems = (folder: Room): MenuItem[] =>
    topRooms(graph)
      .filter((room) => room.id !== PRIVATE_ROOM_ID && room.id !== folder.parentRoomId)
      .map((room) => {
        const call: KernelCall = {
          op: "room.move",
          input: { roomId: folder.id, toParentRoomId: room.id },
        };
        const gate = kernelGate(graph, snapshot.viewer, call, now, gateOpts);
        return {
          id: `move-${room.id}`,
          label: gate.kind === "allow" ? room.name : `${room.name} ${GATE_GLYPH[gate.kind]}`,
          disabled: gate.kind === "deny",
          ...(gate.kind === "allow" ? {} : { hint: gateSentence(gate) }),
          onSelect: () => void store.run("room.move", { roomId: folder.id, toParentRoomId: room.id }),
        };
      });
  /** The actions of a Folder: on its tile, on its open window and on its title in the List. */
  const folderItems: MapOnlyInput["folderItems"] = (folder, anchor, extras) => {
    const { window: opened, sizes } = extras ?? {};
    return [
      ...(opened ? [{ id: "open", label: opened.open ? "Close" : "Open", onSelect: opened.toggle }] : []),
      shareItem(roomTarget(folder.id)),
      { id: "rename", label: "Rename", onSelect: () => startRename(roomTarget(folder.id)) },
      ...historyItem({ roomId: folder.id }),
      { id: "copy-id", label: "Copy Folder ID", onSelect: () => copy(folder.id) },
      {
        id: "move",
        label: "Move to…",
        onSelect: () => setMenu({ label: `Move ${folder.name} to`, items: folderMoveItems(folder), anchor }),
      },
      ...(sizes
        ? [
            {
              id: "size",
              label: "Tile size…",
              onSelect: () => setMenu({ label: `Tile size of ${folder.name}`, items: sizes(), anchor }),
            },
          ]
        : []),
      {
        id: "room",
        label: "Turn into Room",
        onSelect: () => {
          opened?.close();
          void store.run("room.turn_into_room", { roomId: folder.id });
        },
      },
      deleteItem(folder, "Delete folder"),
    ];
  };

  // --- what a view asks for ---------------------------------------------------------------------------------
  const answer = async (request: ViewRequest): Promise<Answer> => {
    switch (request.ask) {
      case "open-card":
        if (!graph.cards.has(request.cardId)) return GONE;
        onOpenCard(request.cardId);
        return "done";
      case "select":
        facts.onSelect(new Set(request.cardIds.filter((id) => graph.cards.has(id))));
        return "done";
      case "main": {
        const card = graph.cards.get(request.cardId);
        const main = state.cards.find((each) => each.id === request.cardId)?.main;
        if (!card || !main) return GONE;
        if (main.kind === "visit") {
          const url = addressUrl(main.url);
          if (url === null) return { refused: "This address does not open in a browser." };
          window.open(url, "_blank", "noopener,noreferrer");
          return "done";
        }
        if (!facts.onRunAction) return "unknown";
        facts.onRunAction(card, main.name);
        return "done";
      }
      case "move-cards": {
        const cards = request.cardIds.flatMap((id) => graph.cards.get(id) ?? []);
        if (cards.length !== request.cardIds.length || !graph.rooms.has(request.roomId)) return GONE;
        if (cards.every((card) => card.roomId === request.roomId)) return "done";
        return told(await moveAll(cards, request.roomId, undefined, { click: true }));
      }
      case "choose-room":
        if (!request.cardIds.some((id) => graph.cards.has(id))) return GONE;
        // The list opens once: a second request takes the place of the first.
        moving?.chosen?.("refused");
        return new Promise<ViewAnswer>((chosen) => setMoving({ cardIds: request.cardIds, chosen })).then(
          told,
        );
      case "move-folder": {
        const folder = graph.rooms.get(request.folderId);
        if (folder?.parentRoomId == null || !graph.rooms.has(request.roomId)) return GONE;
        if (folder.parentRoomId === request.roomId) return "done";
        const [moved] = await store.runBatch(
          [{ name: "room.move", input: { roomId: folder.id, toParentRoomId: request.roomId } }],
          { click: true },
        );
        return moved?.ok === true ? "done" : moved && "askId" in moved ? "waits" : TOLD;
      }
      case "menu": {
        const anchor = inside(request.at);
        menuOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if ("cardId" in request.of) {
          if (!graph.cards.has(request.of.cardId)) return GONE;
          const { cardId } = request.of;
          if (selection.size > 1 && selection.has(cardId)) {
            const cardIds = [...selection];
            setMenu({
              label: `${cardIds.length} cards`,
              items: [
                {
                  id: "move",
                  label: `Move ${cardIds.length} cards to…`,
                  onSelect: () => setMoving({ cardIds }),
                },
                {
                  id: "one",
                  label: `Open ${cardFace(graph.cards.get(cardId)!).title}`,
                  onSelect: () => onOpenCard(cardId),
                },
                { id: "clear", label: "Clear the selection", onSelect: () => facts.onSelect(new Set()) },
              ],
              anchor,
            });
            return "done";
          }
          setCardMenu({ cardId, anchor, withMain: true });
          return "done";
        }
        const room = graph.rooms.get(request.of.roomId);
        if (!room) return GONE;
        const here: MenuItem[] = facts.onNewCard
          ? [{ id: "new", label: "New card here", onSelect: () => facts.onNewCard?.(room.id) }]
          : [];
        setMenu(
          room.parentRoomId === null
            ? { label: `Room ${room.name} actions`, items: [...here, ...roomItems(room)], anchor }
            : {
                label: `Folder ${room.name} actions`,
                items: [...here, ...folderItems(room, anchor)],
                anchor,
              },
        );
        return "done";
      }
      case "new":
        if (request.what === "folder") {
          const room = request.roomId === null ? undefined : graph.rooms.get(request.roomId);
          if (!room || room.parentRoomId !== null) return GONE;
          return (await newFolder(room.id)).ok ? "done" : TOLD;
        }
        if (request.roomId !== null && !graph.rooms.has(request.roomId)) return GONE;
        if (request.what === "room") facts.onNewRoom?.();
        else facts.onNewCard?.(request.roomId);
        return "done";
      case "open-request":
        if (!pending.some((move) => move.ask.id === request.askId)) return GONE;
        showMove(request.askId);
        return "done";
      case "clear-search":
        facts.onClearSearch?.();
        return "done";
      default:
        return "unknown";
    }
  };
  /** The one way out for every answer, so a request is never refused without a word. */
  const ask = async (request: ViewRequest): Promise<ViewAnswer> => {
    const given = await answer(request);
    if (typeof given === "string") return given;
    if (given.refused !== null) store.setNotice(given.refused);
    return "refused";
  };

  const [firstMoving] = movingCards;
  const overlays = (
    <>
      {outside.pill}
      {cardMenu && menuCard && (
        <MenuPopover
          label={`${cardFace(menuCard).title} actions`}
          items={[...(cardMenu.withMain ? mainItem(menuCard.id) : []), ...cardItems(menuCard)]}
          anchor={cardMenu.anchor}
          onClose={(refocus) => {
            setCardMenu(null);
            if (refocus)
              document.querySelector<HTMLElement>(`[data-card="${CSS.escape(menuCard.id)}"]`)?.focus();
          }}
        />
      )}
      {renaming && !renaming.inline && (
        <Dialog
          open
          onClose={() => setRenaming(null)}
          className="rename-dialog"
          heading={`Rename ${renaming.original}`}
          footer={
            <>
              <Button onClick={() => setRenaming(null)}>Cancel</Button>
              <Button variant="primary" disabled={renaming.value.trim() === ""} onClick={commitRename}>
                Rename
              </Button>
            </>
          }
        >
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              commitRename();
            }}
          >
            <Field
              label="Name"
              value={renaming.value}
              maxLength={renaming.target.targetKind === "card" ? 120 : 80}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
            />
          </form>
        </Dialog>
      )}
      {menu && (
        <MenuPopover
          label={menu.label}
          items={menu.items}
          anchor={menu.anchor}
          onClose={(refocus) => {
            setMenu(null);
            if (refocus) menuOpener.current?.focus();
          }}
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
      {firstMoving && (
        <Dialog
          open
          onClose={closeMoving}
          heading={`Move ${movingCards.length === 1 ? cardFace(firstMoving).title : `${movingCards.length} cards`} to…`}
        >
          <MoveTo
            graph={graph}
            cards={movingCards}
            viewer={snapshot.viewer}
            now={now}
            admin={snapshot.admin}
            pauseMode={snapshot.pauseMode}
            always
            foot="Read only here. Open the card to edit Wires."
            onMove={(toRoomId, intent) => {
              setMoving(null);
              hears.current.moved?.(firstMoving);
              void moveAll(movingCards, toRoomId, intent).then((answer) => moving?.chosen?.(answer));
            }}
          />
        </Dialog>
      )}
      {deletingCard && (
        <AppDeleteDialog
          card={deletingCard}
          app={appKindOf(deletingCard)}
          onOpenCard={() => {
            setDeleting(null);
            onOpenCard(deletingCard.id);
          }}
          onDelete={() => void deleteCard(deletingCard)}
          onClose={() => setDeleting(null)}
        />
      )}
    </>
  );
  return {
    state,
    ask,
    overlays,
    mapOnly: {
      pending,
      showMove,
      moveAll,
      listen,
      renaming,
      setRenaming,
      startRename,
      commitRename,
      share,
      setShare,
      cardItems,
      roomItems,
      folderItems,
      openCardMenu: (cardId, anchor) => setCardMenu({ cardId, anchor }),
      openMenu: setMenu,
      // A card can go while its list of Rooms is open, and then nothing is open any more.
      busy: renaming !== null || movingCards.length > 0,
      dropHandlers: outside.handlers,
    },
  };
}

/** A view that knows only the contract, such as the List, with all that the frame shows over it. */
export function ViewFrame({
  view: View,
  shown,
  ...facts
}: FrameFacts & {
  readonly view: ComponentType<ViewProps>;
  readonly shown: { readonly roomId: RoomId | null; readonly turn: number };
}) {
  const answers = useEnvAnswers(facts.graph, facts.snapshot, facts.now);
  useEnvRound(answers, facts.snapshot.viewer, facts.checkMany, useUiPrefs().envAlerts);
  const frame = useRef<HTMLDivElement>(null);
  const covered = useCovered(frame);
  const { state, ask, mapOnly, overlays } = useViewFrame(facts, { shown, checks: answers.checks, covered });
  const { share, setShare } = mapOnly;
  const { graph, snapshot, now, store, onInspectMember } = facts;
  const matrix = useRef<HTMLDivElement>(null);
  const target = share.target;
  const known =
    target !== null &&
    (target.targetKind === "room" ? graph.rooms.has(target.targetId) : graph.cards.has(target.targetId));
  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || !known) return;
    // The Access Matrix is a dialog too, and has the focus when it opens.
    const over =
      event.target instanceof Element && event.target.closest("dialog, [role='dialog'], [role='menu']");
    if (over && over !== matrix.current) return;
    if (matrix.current?.getAttribute("aria-busy") !== "true") setShare(null);
  });
  useEffect(() => {
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, []);
  return (
    <div
      ref={frame}
      className="view-frame"
      onDragEnter={mapOnly.dropHandlers.onDragEnter}
      onDragOver={mapOnly.dropHandlers.onDragOver}
      onDragLeave={mapOnly.dropHandlers.onDragLeave}
      onDrop={mapOnly.dropHandlers.onDrop}
    >
      <View state={state} ask={ask} />
      {overlays}
      {target !== null && known && (
        <AccessMatrix
          ref={matrix}
          key={targetKey(target) + share.turn}
          graph={graph}
          snapshot={snapshot}
          target={target}
          now={now}
          runCall={store.runCall}
          runBatch={store.runBatch}
          store={store}
          dropTier={null}
          pending={accessPending(facts.actions ?? NO_ACTIONS, target)}
          highlight={null}
          nav={{
            onOpenCard: facts.onOpenCard,
            ...(onInspectMember ? { onHighlightMember: onInspectMember, onInspectMember } : {}),
          }}
          onNewMember={facts.onNewMember}
          onClose={() => setShare(null)}
        />
      )}
    </div>
  );
}
