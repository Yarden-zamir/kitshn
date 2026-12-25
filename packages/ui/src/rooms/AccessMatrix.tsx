// The Access Matrix of one Room, Folder or card: its Wires by tier (those of `everyone` in green), the rollup
// of the direct Wires inside, and K-105 feedback before an edit leaves the owner locked out. On a card it also holds
// the Room line with the Move picker, and Hoist and New Room. While one of them is previewed, the read-only matrix
// diff (MatrixDiff.tsx) stands in for the editable tiers.
import { maybeLook } from "./face.ts";
import {
  targetKey,
  LEVELS,
  lookRequest,
  effectiveWires,
  getMember,
  effectiveAudience,
  everyoneViews,
  isActive,
  type Card,
  type Graph,
  type Level,
  type MemberId,
  type Room,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import {
  Activity,
  memo,
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon } from "../primitives/Icons.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { resultNotice } from "../lib/plugin-op.ts";
import { kernelCall, localRefusal, wireSetInput } from "./apply.ts";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import { GATE_GLYPH, GateTag, gateSentence } from "./ActionGate.tsx";
import {
  gateOptionsOf,
  diffNarrows,
  diffWidens,
  kernelGate,
  worstGate,
  type Gate,
  type TierDiff,
} from "./impact.ts";
import {
  cardHoist,
  cardRoom,
  cardRoomGate,
  grantKey,
  hoistCalls,
  hoistOptionsCalls,
  hoistToParent,
  hoistToParentPlan,
  hoistable,
  type Hoist,
} from "./batch.ts";
import { organize } from "./organize.ts";
import { tierDrop } from "./drop.ts";
import { CardChip, EntityText, RoomChip, type EntityNav } from "./EntityText.tsx";
import { cardFace } from "./face.ts";
import { MatrixDiff, TIERS, TIER_ICON, WireTags, memberIcon, tierOf } from "./MatrixDiff.tsx";
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  LEVEL_MARK,
  PRIVATE_ROOM_ID,
  directWires,
  holdsEveryone,
  isConnectedApp,
  opensToAnyone,
  rollup,
} from "./model.ts";
import { RequiresRow } from "./Impact.tsx";
import { RoomLine, RoomPicker, movePreview, roomLabel } from "./MoveTo.tsx";
import type { PendingAction } from "./pending-actions.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { RoomsStore, useRooms } from "./store.ts";
import { matchesSource, type IdentitySharing } from "./identity-sharing.ts";
import { useSharingSurface } from "./MapSharing.tsx";
import { useSharing, WireInfo } from "./Share.tsx";
import { nameOf } from "./sharing.ts";
import { WireEditor } from "./WireEditor.tsx";
import { plural } from "../lib/format.ts";

/** How far a press on a Wire chip moves before it is a drag and not a click. */
const DRAG_SLOP = 5;
const MAX_ROOM_NAME = 80;
const TIER_HELP = "One Member can hold several tiers. Click a chip to edit it, or drag it to another tier.";

/** `CTRL 1 · USE 2`: the direct Wires of a room by tier, for its head. */
export function tierCounts(wires: readonly Wire[]): string {
  const parts = TIERS.flatMap((level) => {
    const count = wires.filter((wire) => tierOf(wire) === level).length;
    return count > 0 ? [`${LEVEL_MARK[level]} ${count}`] : [];
  });
  return parts.length > 0 ? parts.join(" · ") : "No Wires";
}

export function targetName(graph: Graph, target: Target): string {
  if (target.targetKind === "room") return graph.rooms.get(target.targetId)?.name ?? target.targetId;
  const card = graph.cards.get(target.targetId);
  return card ? cardFace(card).title : target.targetId;
}

/**
 * `3 via Home lab · 0 direct`: where the Wires of a target come from, nearest Room first. The Wires of the top Room
 * are not counted: they reach every card, and their chips say "via kitshn".
 */
export function wireCounts(graph: Graph, direct: readonly Wire[], inherited: readonly Wire[]): string {
  const via = new Map<string, number>();
  for (const wire of inherited) {
    if (wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID) continue;
    const name = targetName(graph, wire);
    via.set(name, (via.get(name) ?? 0) + 1);
  }
  return [...[...via].map(([name, count]) => `${count} via ${name}`), `${direct.length} direct`].join(" · ");
}

/** The call that moves `wire` to `level`: the same Wire with every other field kept. */
export function wireLevelCall(wire: Wire, level: Level): Call {
  const { who, ops, needsPasskey, asks, endsAt } = wire;
  return {
    name: "wire.set",
    input: wireSetInput(wire, wire.id, { who, level, ops, needsPasskey, asks, endsAt }),
  };
}

/** A direct Wire chip in a drag to another tier, or onto the Room chip (hoist). */
interface WireDrag {
  readonly wireId: Wire["id"];
  readonly start: { readonly x: number; readonly y: number };
  readonly dx: number;
  readonly dy: number;
  readonly moved: boolean;
  /** The tier under the pointer. */
  readonly over: Level | null;
  /** The Room chip of the Room line is under the pointer. */
  readonly overRoom: boolean;
}

/**
 * The tier row under a viewport point, from its `data-level`, as the map finds drop targets (`elementsFromPoint`).
 * The dragged chip sits on top and belongs to its old row, so only the rows themselves count.
 */
function tierAt(x: number, y: number, matrix: HTMLElement | null): Level | null {
  const row = document
    .elementsFromPoint(x, y)
    .find(
      (element): element is HTMLElement =>
        element instanceof HTMLElement && element.matches(".tier[data-level]"),
    );
  if (!row || !matrix?.contains(row)) return null;
  return LEVELS.find((level) => level === row.dataset.level) ?? null;
}

/** Whether the Room chip of `around` is under a viewport point. */
const roomChipAt = (x: number, y: number, around: HTMLElement | null) =>
  document
    .elementsFromPoint(x, y)
    .some((element) => element.matches("[data-hoist-drop]") && around?.contains(element) === true);

/** The nearest ancestor that scrolls up and down. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let each = element.parentElement; each; each = each.parentElement) {
    const { overflowY } = getComputedStyle(each);
    if ((overflowY === "auto" || overflowY === "scroll") && each.scrollHeight > each.clientHeight)
      return each;
  }
  return null;
}

/**
 * Hoist or New Room, previewed in the matrix before it runs. A hover or keyboard focus starts a preview at once that
 * ends when the pointer leaves the matrix. `sticky`: a tap, a click, a drop or the menu started it, so the preview
 * stays with a Confirm bar until Confirm runs it, or until Cancel or Escape.
 */
type Action =
  | {
      readonly kind: "hoist";
      /** The grants to hoist (`grantKey`). null: every direct Wire of the card. */
      readonly keys: readonly string[] | null;
      readonly sticky: boolean;
    }
  | {
      readonly kind: "room";
      /** The Wires of the Room that the new Room takes a copy of. */
      readonly taken: ReadonlySet<WireId>;
      readonly sticky: boolean;
    };

const NO_WIRES: ReadonlySet<WireId> = new Set();

/** What the matrix shows in place of its editable tiers. */
interface Preview {
  readonly tag: string;
  readonly diff: TierDiff;
  readonly tone: "same" | "widens" | "leaves" | "note";
  readonly strip: ReactNode;
  readonly onTake?: (wire: Wire) => void;
}

export interface AccessMatrixProps {
  readonly identity?: IdentitySharing | undefined;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly target: Target;
  readonly now: number;
  readonly runCall: ReturnType<typeof useRooms>["runCall"];
  readonly runBatch?: ReturnType<typeof useRooms>["runBatch"];
  /** Runs Hoist and New Room of a card. Without it the matrix of a card has no footer. */
  readonly store?: RoomsStore | undefined;
  /** Moves the card: the matrix then starts with the Room line and the Move picker. */
  readonly onMove?: ((toRoomId: RoomId, intent?: string) => void) | undefined;
  /** The map hands a Who drop to the same reviewer as the Matrix editor. */
  readonly reviewDrop?: Ref<(target: Target, call: Call) => void>;
  /** The tier under a dragged Member from the Who panel. */
  readonly dropTier: Level | null;
  readonly highlight: MemberId | null;
  /** Absent when a panel around the matrix has its own Close. */
  readonly onClose?: () => void;
  readonly nav?: EntityNav | undefined;
  /** Adds `+ Someone new…` to the Who picker of a new Wire. */
  readonly onNewMember?: ((target: Target, level: Level) => void) | undefined;
  readonly style?: CSSProperties;
  readonly ref?: Ref<HTMLDivElement> | undefined;
  /**
   * A change of the Wires of `target` under way (`accessPending`): the matrix says that it waits, and shows the Wires
   * as they are until the Worker answers.
   */
  readonly pending?: PendingAction | null | undefined;
}

export const AccessMatrix = memo(function AccessMatrix({ ref, ...props }: AccessMatrixProps) {
  const surface = useSharingSurface(props.store?.access);
  if (surface) {
    const status = (
      <div
        className="matrix"
        role="dialog"
        aria-label="Sharing"
        ref={ref}
        onPointerDown={(event) => event.stopPropagation()}
      >
        {surface.message ?? (
          <p role="status">{surface.refreshing ? "Checking sharing…" : "Access unavailable."}</p>
        )}
        {props.onClose && <Button onClick={props.onClose}>Close access</Button>}
      </div>
    );
    if (
      !surface.identity ||
      !props.store ||
      !surface.access ||
      surface.identity.viewer !== props.snapshot.viewer
    )
      return status;
    // A graph reload must preserve the invitation, draft and pending result without
    // displaying a legacy projection while the matching source is unavailable.
    return (
      <>
        {surface.refreshing && status}
        <Activity mode={surface.refreshing ? "hidden" : "visible"}>
          <MatrixNavigation
            key={surface.key + targetKey(props.target)}
            ref={ref}
            {...props}
            identity={surface.identity}
            store={{ ...props.store, access: surface.access }}
          />
        </Activity>
      </>
    );
  }
  if (props.identity && props.identity.viewer !== props.snapshot.viewer)
    return <p role="alert">Access changed. Reload the map.</p>;
  return (
    <MatrixNavigation ref={ref} key={props.snapshot.viewer + ":" + targetKey(props.target)} {...props} />
  );
});

function MatrixNavigation(props: AccessMatrixProps) {
  const [source, navigate] = useState<Target | null>(null);
  const target = source ?? props.target;
  return (
    <MatrixBody
      key={targetKey(target)}
      {...props}
      target={target}
      navigate={navigate}
      back={source ? () => navigate(null) : null}
      onMove={source ? undefined : props.onMove}
    />
  );
}

function MatrixBody({
  identity,
  navigate,
  back,
  reviewDrop,
  graph,
  snapshot,
  target,
  now,
  runCall,
  runBatch,
  store,
  onMove,
  dropTier,
  highlight,
  onClose,
  nav,
  onNewMember,
  style,
  ref,
  pending,
}: AccessMatrixProps & { navigate: (source: Target) => void; back: (() => void) | null }) {
  const protectedWire = (w: Wire) =>
    !!identity &&
    (identity.viewer !== snapshot.viewer ||
      !matchesSource(w, identity.wires.get(w.id)) ||
      identity.wires.get(w.id)?.requirements !== undefined);
  const share = useSharing({
    identity,
    graph,
    snapshot,
    target,
    now,
    runCall,
    read: store?.access,
    onNewMember,
    onClose: () => onClose?.(),
  });
  const editable = !pending && (!store?.access || !!share.canInvite);
  const removable = !pending && (!store?.access || !!share.lookup?.canRemove);
  useImperativeHandle(reviewDrop, () => (to, call) => {
    if (editable && !share.active && targetKey(to) === targetKey(target)) share.start(call);
  });
  const [via, setVia] = useState<WireId | null>(null);
  const [selected, setSelected] = useState<Wire["id"] | null>(null);
  const [adding, setAdding] = useState<Level | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [wireDrag, setWireDrag] = useState<WireDrag | null>(null);
  const [chipMenu, setChipMenu] = useState<{
    readonly wireId: Wire["id"];
    readonly anchor: MenuAnchor;
  } | null>(null);
  const [picking, setPicking] = useState(false);
  const [moveTo, setMoveTo] = useState<RoomId | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [roomMenu, setRoomMenu] = useState<MenuAnchor | null>(null);
  /** The matrix element, for the tier hit test; `ref` belongs to the map. */
  const matrixEl = useRef<HTMLDivElement | null>(null);
  /** The Room line, the picker and the matrix of a card: the Room chip is the drop target of a hoist. */
  const around = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (onClose && store?.access) matrixEl.current?.focus({ preventScroll: true });
  }, []);
  /** A drag just ended on a chip: its click must not open the editor. */
  const dragged = useRef(false);
  const actions = useRef<HTMLDivElement | null>(null);
  /** Where the footer was before a preview opened its strip, so the footer stays under the pointer. */
  const footTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    const before = footTop.current;
    footTop.current = null;
    const foot = actions.current?.querySelector<HTMLElement>(".matrix-footer");
    if (before === null || !foot) return;
    const delta = foot.getBoundingClientRect().top - before;
    if (delta !== 0) scrollParent(foot)?.scrollBy(0, delta);
  });

  const name = targetName(graph, target);
  const room = target.targetKind === "room" ? graph.rooms.get(target.targetId) : undefined;
  const card = target.targetKind === "card" ? graph.cards.get(target.targetId) : undefined;
  const isPrivate = room?.id === PRIVATE_ROOM_ID;
  const kind = card ? "Card" : room?.parentRoomId ? "Folder" : "Room";
  const direct = share.lookup ? (share.lookup.wires as readonly Wire[]) : directWires(graph, target);
  const inherited = share.lookup
    ? (share.lookup.inheritedWires as readonly Wire[])
    : effectiveWires(graph, target).filter((wire) => !direct.includes(wire));
  const selectedWire = direct.find((wire) => wire.id === selected) ?? null;
  const everyoneSees = share.publicAccess ?? everyoneViews(effectiveAudience(graph, target, now));
  /** The active Wires that open more than a view to anyone, or the top Room: each gets a danger line. */
  const risky = [...direct, ...inherited].filter(
    (wire) => isActive(wire, now) && opensToAnyone(graph, wire.who, wire.level, wire),
  );
  const inside = room ? rollup(graph, room.id) : null;
  const hoists =
    room && !direct.some(protectedWire)
      ? hoistable(graph, room.id, now)
          .filter((group) => !group.wires.some(protectedWire))
          .sort((a, b) => {
            const aFull = new Set(a.wires.map((w) => w.targetId)).size === a.reach;
            const bFull = new Set(b.wires.map((w) => w.targetId)).size === b.reach;
            return Number(bFull) - Number(aFull);
          })
      : [];
  const memberName = (id: MemberId) => nameOf(graph, id);

  /** Sends one call after the local checks. Resolves true when the Worker took it. */
  const send = async (call: Call, partOfHoist = false) => {
    if (pending) return false;
    if (identity && (call.name === "wire.set" || call.name === "wire.delete") && call.input.wireId !== null) {
      const wire = graph.wires.get(call.input.wireId as WireId);
      if (!wire || protectedWire(wire)) return false;
    }
    if (!partOfHoist && store?.access && (call.name === "wire.set" || call.name === "wire.delete")) {
      share.start(call);
      return false;
    }
    const refusal = localRefusal(snapshot, call, Date.now());
    if (refusal !== null) {
      setAlert(refusal);
      return false;
    }
    setAlert(null);
    const result = await runCall(call);
    setAlert(resultNotice(result));
    return result.ok;
  };
  /** Hoist to Room: the calls run as one batch (or in order when `runBatch` is omitted) and stop at the first refusal. */
  const hoist = async (shared: Hoist) => {
    if (pending || !room) return;
    const calls = hoistCalls(graph, room.id, shared);
    if (runBatch) {
      const at = Date.now();
      for (const call of calls) {
        const refusal = localRefusal(snapshot, call, at);
        if (refusal !== null) {
          setAlert(refusal);
          return;
        }
      }
      setAlert(null);
      const results = await runBatch(calls);
      const last = results.at(-1);
      setAlert(last === undefined ? null : resultNotice(last));
      return;
    }
    for (const call of calls) if (!(await send(call, true))) return;
  };

  const closeEditor = () => {
    setAdding(null);
    setSelected(null);
  };

  const gateOpts = gateOptionsOf(snapshot);
  const gateOf = (call: Call): Gate => kernelGate(graph, snapshot.viewer, kernelCall(call), now, gateOpts);
  const draggedWire = wireDrag?.moved ? direct.find((wire) => wire.id === wireDrag.wireId) : undefined;
  /** What a drop of the dragged Wire on its hovered tier does: the K-105 refusal, or the gate of the one rule. */
  const dropPreview = (() => {
    if (!draggedWire || !wireDrag || wireDrag.over === null || wireDrag.over === draggedWire.level)
      return null;
    const call = wireLevelCall(draggedWire, wireDrag.over);
    const refusal = localRefusal(snapshot, call, now);
    return { level: wireDrag.over, call, refusal, gate: gateOf(call) };
  })();

  // --- Hoist and New Room of a card ---------------------------------------------------------------------------
  const cardRoomNow = card ? graph.rooms.get(card.roomId) : undefined;
  /** The direct Wires of the card that can go up to its Room. Private holds no Wires. */
  const protectedCard = direct.some(protectedWire) || directWires(graph, target).some(protectedWire);
  const hoistPlan = card && store && !protectedCard ? hoistToParentPlan(graph, [card.id], now) : null;
  const canHoist =
    hoistPlan?.kind === "ready" &&
    hoistPlan.items.length > 0 &&
    !hoistPlan.items.some((item) => item.wires.some(protectedWire)) &&
    !inherited.some(protectedWire)
      ? hoistPlan
      : null;
  const hoistGate = canHoist
    ? worstGate(hoistOptionsCalls(graph, canHoist.room.id, canHoist.items, now).map(gateOf))
    : null;
  const roomName = card ? cardFace(card).title.slice(0, MAX_ROOM_NAME) : "";
  /** The new Room as the footer would make it now: with the Wires that a preview took, else with none. */
  const roomMade =
    card && store && !protectedCard
      ? cardRoom(snapshot, graph, card, roomName, action?.kind === "room" ? action.taken : NO_WIRES, now)
      : null;
  const roomGate = roomMade ? cardRoomGate(snapshot, graph, roomMade, now, gateOpts) : null;
  const hoisting =
    card && canHoist && action?.kind === "hoist"
      ? cardHoist(snapshot, graph, card, action.keys === null ? null : new Set(action.keys), now)
      : null;
  const making = action?.kind === "room" ? roomMade : null;
  const moving =
    card && onMove
      ? {
          graph,
          cards: [card],
          viewer: snapshot.viewer,
          now,
          admin: snapshot.admin,
          pauseMode: snapshot.pauseMode,
        }
      : null;
  const moveShown = moving && action === null ? movePreview(moving, moveTo) : null;

  const hasArmedPlan =
    action?.sticky === true && (hoisting !== null || (making !== null && roomGate !== null));

  /**
   * Starts a preview from a hover or keyboard focus, at once. A sticky preview (one with a Confirm bar) stays as it is,
   * so a pointer that crosses the other footer button does not swap what Confirm runs.
   */
  const preview = (next: Action["kind"]) => {
    if (hasArmedPlan || (action?.kind === next && (hoisting !== null || making !== null))) return;
    footTop.current = actions.current?.querySelector(".matrix-footer")?.getBoundingClientRect().top ?? null;
    setAction(
      next === "hoist"
        ? { kind: "hoist", keys: null, sticky: false }
        : { kind: "room", taken: NO_WIRES, sticky: false },
    );
  };
  /** Ends a preview that a hover or focus started. `kind`: only that preview. */
  const endPreview = (only?: Action["kind"]) => {
    setAction((current) =>
      current === null || hasArmedPlan || (only !== undefined && current.kind !== only) ? current : null,
    );
  };
  const cancel = () => {
    setAction(null);
    setMoveTo(null);
  };
  /** Escape is Cancel: it ends every preview, a sticky one too. */
  const onEscape = (event: ReactKeyboardEvent) => {
    if (event.key !== "Escape") return;
    if (share.active) {
      event.stopPropagation();
      share.back();
      return;
    }
    if (action === null && moveTo === null) {
      if (via || back || adding || selected) {
        event.stopPropagation();
        if (via) setVia(null);
        else if (adding || selected) closeEditor();
        else back?.();
      }
      return;
    }
    event.stopPropagation();
    cancel();
  };

  /**
   * Hoists the grants of `keys` (null: all). `confirmed`: Confirm ran it. Else a hoist that widens access stops at the
   * Confirm bar first; one that keeps access (the ↑ of one chip, a drop on the Room) runs at once.
   */
  const runHoist = (keys: readonly string[] | null, confirmed: boolean) => {
    if (!card || !store || !canHoist) return;
    const plan = cardHoist(snapshot, graph, card, keys === null ? null : new Set(keys), now);
    if (plan === null) return;
    if (plan.widens && !confirmed) {
      setAction({ kind: "hoist", keys, sticky: true });
      return;
    }
    setAction(null);
    void hoistToParent(store, snapshot, graph, plan.room, plan.items, Date.now());
  };
  /** A click on `↑ Hoist to` or `New Room` keeps its preview with a Confirm bar; only Confirm runs it. */
  const arm = (kindOf: Action["kind"]) =>
    setAction((current) =>
      current?.kind === kindOf
        ? { ...current, sticky: true }
        : kindOf === "hoist"
          ? { kind: "hoist", keys: null, sticky: true }
          : { kind: "room", taken: NO_WIRES, sticky: true },
    );
  const confirmAction = () => {
    if (action?.kind === "hoist") runHoist(action.keys, true);
    if (action?.kind === "room" && card && store && roomMade) {
      const plan = roomMade;
      setAction(null);
      if (roomGate) void organize(store, plan.input, { gate: roomGate });
    }
  };

  /** What the Confirm bar names: the gate of the armed action, and the K-105 refusal of a hoist that locks the owner out. */
  const armed = (() => {
    if (!action?.sticky) return null;
    if (hoisting) {
      const refusal = hoisting.calls
        .map((call) => localRefusal(snapshot, call, now))
        .find((each) => each !== null);
      return {
        label: "Confirm hoist",
        gate: worstGate(hoisting.calls.map(gateOf)),
        refusal: refusal ?? null,
        widens: hoisting.widens,
      };
    }
    if (making && roomGate)
      return {
        label: "Confirm new Room",
        gate: roomGate,
        refusal: null,
        widens:
          diffWidens(making.diff) || making.plan.grants.some(({ fields }) => fields.level === "control"),
      };
    return null;
  })();

  const shown = ((): Preview | null => {
    if (!card || share.active) return null;
    if (hoisting) {
      const wires = hoisting.items.map(
        ({ fields }) => `${memberName(fields.who)} ${LEVEL_MARK[fields.level]}`,
      );
      const gains = hoisting.items
        .filter((item) => !item.alreadyOnRoom)
        .map(({ fields }) => `${memberName(fields.who)} ${LEVEL_MARK[fields.level]}`);
      const wide = hoisting.widens;
      const others = hoisting.widened;
      const controls = hoisting.controls.map(({ fields }) => memberName(fields.who));
      return {
        tag: "Preview · hoist",
        diff: hoisting.diff,
        tone: wide ? "widens" : "same",
        strip: wide ? (
          <>
            {others.length > 0 && (
              <>
                <strong>
                  ⚠ {plural(others.length, "other card")} in {hoisting.room.name} also{" "}
                  {others.length === 1 ? "gets" : "get"} {wires.join(", ")}:
                </strong>
                {others.map((each) => (
                  <CardChip key={each.id} card={each} />
                ))}
              </>
            )}
            {controls.length > 0 && (
              <strong>
                ⚠ {controls.join(", ")} {controls.length === 1 ? "gets" : "get"} control of{" "}
                {hoisting.room.name} itself
              </strong>
            )}
            {others.length + controls.length === 0 && <strong>⚠ {name} gets wider access</strong>}
          </>
        ) : (
          <>
            <strong>✓ {name} keeps the same access</strong>
            <span>
              {gains.length > 0
                ? `· ${hoisting.room.name} gains ${gains.join(", ")} · no other card in ${hoisting.room.name} changes`
                : `· ${hoisting.room.name} holds ${wires.join(", ")} already`}
            </span>
          </>
        ),
      };
    }
    if (making && action?.kind === "room") {
      const lost = making.takeable.length - making.taken.length;
      const moved = making.plan.grants.map(({ fields }) => memberName(fields.who));
      const leaves = diffNarrows(making.diff);
      // A `control` Wire that moves to the new Room controls the Room itself, as a `control` hoist does.
      const controllers = making.plan.grants
        .filter(({ fields }) => fields.level === "control")
        .map(({ fields }) => memberName(fields.who));
      const widens = diffWidens(making.diff) || controllers.length > 0;
      const everyone = making.diff.tiers.view.some(
        (chip) => chip.member.id === EVERYONE_MEMBER_ID && chip.tone === "lose",
      );
      const from = cardRoomNow?.name ?? "its Room";
      const taken = action.taken;
      return {
        tag:
          making.takeable.length > 0 && lost === 0
            ? `Preview · new Room + ${from} Wires`
            : "Preview · new Room",
        diff: making.diff,
        tone: leaves ? "leaves" : widens ? "widens" : "same",
        strip: leaves ? (
          <>
            <strong>Leaves {from}</strong>
            <span>
              {lost > 0 && `· its ${plural(lost, "Wire")} ${lost === 1 ? "stops" : "stop"} reaching ${name} `}
              {moved.length > 0 &&
                `· ${moved.length === 1 ? `${moved[0]} moves` : `${moved.length} Wires move`} to the new Room `}
              {everyone && `· ${memberName(EVERYONE_MEMBER_ID)} stops viewing `}
              {lost > 0 && "· + take keeps one"}
            </span>
          </>
        ) : widens ? (
          <>
            <strong>Widens</strong>
            <span>
              {controllers.length > 0
                ? `· ${controllers.join(", ")} ${controllers.length === 1 ? "gets" : "get"} control of the new Room itself`
                : "· see the orange chips"}
            </span>
          </>
        ) : (
          <>
            <strong>✓ {name} keeps the same access</strong>
            <span>
              {making.taken.length > 0
                ? `· ${from} keeps its Wires · the new Room gets copies`
                : moved.length > 0
                  ? "· its Wires move to the new Room"
                  : ""}
            </span>
          </>
        ),
        onTake: (wire) => setAction({ kind: "room", taken: new Set([...taken, wire.id]), sticky: true }),
      };
    }
    if (moveShown)
      return {
        tag: `Preview · in ${moveShown.to.name}`,
        diff: moveShown.diff,
        tone: "note",
        strip: <span>Nothing changes until you click a Room.</span>,
      };
    return null;
  })();

  /** What the Room line shows after the label: the Room, and what a previewed hoist or new Room does to it. */
  const roomLine = (() => {
    if (!card || !cardRoomNow) return null;
    if (making)
      return (
        <>
          <RoomChip room={cardRoomNow} label={roomLabel(graph, cardRoomNow)} className="struck" />
          <span aria-hidden="true">→</span>
          <RoomChip room={making.room} />
          <span className="tag accent as-typed">new</span>
        </>
      );
    return (
      <>
        <span data-hoist-drop="" className={cx("hoist-drop", wireDrag?.overRoom && "over")}>
          <RoomChip room={cardRoomNow} label={roomLabel(graph, cardRoomNow)} nav={nav} />
        </span>
        {hoisting?.items
          .filter((item) => !item.alreadyOnRoom)
          .map(({ key, fields }) => (
            <span key={key} className="tag accent as-typed">
              + {memberName(fields.who)} {LEVEL_MARK[fields.level]}
            </span>
          ))}
        {wireDrag?.overRoom && draggedWire && (
          <span className="tag accent as-typed" role="status">
            Drop: hoist {memberName(draggedWire.who)} to {cardRoomNow.name}
          </span>
        )}
      </>
    );
  })();

  /** A share that nobody edits here: of somebody unknown, of a connected app, or a look inside. It can only go. */
  const fixed = (wire: Wire) =>
    !graph.members.has(wire.who) ||
    isConnectedApp(graph.members.get(wire.who)) ||
    lookRequest(wire.id) !== null;
  const pressChip = (wire: Wire, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    dragged.current = false;
    if (protectedWire(wire) || !editable || fixed(wire)) return;
    // The chip keeps the pointer while it leaves its row. jsdom has no pointer capture.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setWireDrag({
      wireId: wire.id,
      start: { x: event.clientX, y: event.clientY },
      dx: 0,
      dy: 0,
      moved: false,
      over: null,
      overRoom: false,
    });
  };
  const moveChip = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!wireDrag) return;
    const dx = event.clientX - wireDrag.start.x;
    const dy = event.clientY - wireDrag.start.y;
    const moved = wireDrag.moved || Math.hypot(dx, dy) > DRAG_SLOP;
    setWireDrag({
      ...wireDrag,
      dx,
      dy,
      moved,
      over: moved ? tierAt(event.clientX, event.clientY, matrixEl.current) : null,
      overRoom: moved && canHoist !== null && roomChipAt(event.clientX, event.clientY, around.current),
    });
  };
  const releaseChip = () => {
    if (!wireDrag) return;
    setWireDrag(null);
    if (!wireDrag.moved) return;
    dragged.current = true;
    if (wireDrag.overRoom) {
      setSelected(null);
      if (draggedWire) runHoist([grantKey(draggedWire)], false);
      return;
    }
    if (dropPreview === null) return;
    if (dropPreview.refusal !== null) {
      setAlert(dropPreview.refusal);
      return;
    }
    if (dropPreview.gate.kind === "deny") {
      setAlert(dropPreview.gate.reason);
      return;
    }
    setSelected(null);
    void send(dropPreview.call);
  };

  const menuWire = chipMenu === null ? undefined : direct.find((wire) => wire.id === chipMenu.wireId);
  const editItems = (wire: Wire): MenuItem[] => [
    {
      id: "edit",
      label: "Edit Wire",
      onSelect: () => {
        setAdding(null);
        if (store?.access) share.edit(wire);
        else setSelected(wire.id);
      },
    },
    ...TIERS.filter((level) => !protectedWire(wire) && level !== wire.level).map((level): MenuItem => {
      const call = wireLevelCall(wire, level);
      const refusal = localRefusal(snapshot, call, now);
      const gate = gateOf(call);
      return {
        id: `level-${level}`,
        label: `Move to ${LEVEL_MARK[level]}`,
        disabled: refusal !== null || gate.kind === "deny",
        ...(refusal !== null ? { hint: refusal } : gate.kind === "allow" ? {} : { hint: gate.reason }),
        onSelect: () => void send(call),
      };
    }),
  ];
  const chipItems = (wire: Wire): MenuItem[] => [
    ...(!editable || fixed(wire) ? [] : editItems(wire)),
    {
      disabled: !removable,
      id: "delete",
      label: "Delete Wire",
      danger: true,
      onSelect: () =>
        protectedWire(wire)
          ? share.edit(wire)
          : void send({ name: "wire.delete", input: { wireId: wire.id } }),
    },
  ];

  /** A footer button with the glyph of its gate. A blocked one is disabled, with the reason in a tooltip. */
  const actionButton = (kindOf: Action["kind"], gate: Gate, label: ReactNode) => {
    const button = (
      <Button
        size="sm"
        variant={action?.kind === kindOf ? "primary" : "default"}
        className="matrix-action"
        disabled={gate.kind === "deny"}
        onPointerMove={(event) => {
          if (event.pointerType !== "touch") preview(kindOf);
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) preview(kindOf);
        }}
        onClick={() => arm(kindOf)}
      >
        {label}
        {gate.kind !== "allow" && (
          <span className="action-gate-glyph" role="img" aria-label={gateSentence(gate)}>
            {GATE_GLYPH[gate.kind]}
          </span>
        )}
      </Button>
    );
    // A tooltip would cover the strip of the preview, so only a blocked button, which previews nothing, has one.
    return gate.kind === "deny" ? (
      <Tooltip content={gateSentence(gate)}>
        <span tabIndex={0}>{button}</span>
      </Tooltip>
    ) : (
      button
    );
  };

  const roomMenuItems = (taker: Card, from: Room | undefined): MenuItem[] => {
    const all = cardRoom(snapshot, graph, taker, roomName, NO_WIRES, now).takeable;
    const takeAll = new Set(all.map((wire) => wire.id));
    const withAll = cardRoom(snapshot, graph, taker, roomName, takeAll, now).diff;
    const stillLost = LEVELS.flatMap((level) => withAll.tiers[level])
      .filter((chip) => chip.tone === "lose" || chip.tone === "narrower")
      .map((chip) => chip.member.name);
    return [
      {
        id: "own",
        label: "Only this card's Wires",
        hint:
          all.length > 0
            ? `${from?.name ?? "The Room"} Wires stop reaching it.`
            : "No other Wire reaches it.",
        onSelect: () => setAction({ kind: "room", taken: NO_WIRES, sticky: true }),
      },
      {
        id: "take",
        label: `Take the ${from?.name ?? "Room"} Wires too`,
        disabled: all.length === 0,
        hint:
          `${plural(all.length, "Wire")} copied. ` +
          (stillLost.length === 0
            ? "Same access."
            : `${stillLost.join(", ")} still ${stillLost.length === 1 ? "loses" : "lose"} access.`),
        onSelect: () => setAction({ kind: "room", taken: takeAll, sticky: true }),
      },
    ];
  };

  const tiers = (
    <>
      {pending && (
        <p className="matrix-pending" role="status">
          {pending.passkey ? "🔑 Updating access: waits for your passkey…" : "⏳ Updating access…"}
        </p>
      )}

      {maybeLook(card) === "zone" && (
        <p className="matrix-note" role="note">
          A <strong>use</strong> Wire here lets a Member, repo or machine claim new hostnames in this DNS
          zone. Hostnames that a card holds already stay with it.
        </p>
      )}
      {inside && inside.wires > 0 && (
        <p className="matrix-rollup" data-testid="rollup">
          {inside.targets === 1
            ? "1 thing inside has shares of its own."
            : `${inside.targets} things inside have shares of their own.`}
        </p>
      )}
      {room && editable && hoists.length > 0 && (
        <ul className="hoists" aria-label="Direct Wires that cards inside share">
          {hoists.map((shared) => {
            const { who, level } = shared.fields;
            const cards = new Set(shared.wires.map((wire) => wire.targetId)).size;
            const full = cards === shared.reach;
            return (
              <li key={JSON.stringify(shared.fields)}>
                <span className="chip inherited">
                  <Icon name={memberIcon(getMember(graph, who))} />
                  <span className="clip">{memberName(who)}</span>
                  <span className="chip-tag">{LEVEL_MARK[level]}</span>
                </span>
                {full && <span className="tag accent">* Recommended</span>}
                <span className="muted">
                  {full
                    ? `all ${shared.reach} cards · hoisting keeps access identical`
                    : `on ${cards} of ${shared.reach} cards · all ${shared.reach} get it on the ${kind}`}
                </span>
                <Button size="sm" variant={full ? "primary" : "default"} onClick={() => void hoist(shared)}>
                  Hoist to {kind}
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {shown ? (
        <MatrixDiff
          graph={graph}
          diff={shown.diff}
          now={now}
          partial={!snapshot.admin}
          onTake={shown.onTake && ((chip) => shown.onTake?.(chip.wire))}
          tierEnd={() => (
            <span className="tier-plus inert" aria-hidden="true">
              <Icon name="plus" />
            </span>
          )}
        />
      ) : isPrivate && !store?.access ? (
        <p className="matrix-note">The Private room holds no Wires. Grant on a card, or move it to a Room.</p>
      ) : (
        TIERS.map((level) => {
          const own = direct.filter((wire) => tierOf(wire) === level);
          const passed = inherited.filter((wire) => tierOf(wire) === level);
          const hit = highlight !== null && [...own, ...passed].some((wire) => wire.who === highlight);
          const chipOver = dropPreview?.level === level;
          const over = dropTier === level || chipOver;
          const blocked = chipOver
            ? (dropPreview.refusal ?? (dropPreview.gate.kind === "deny" ? dropPreview.gate.reason : null))
            : null;
          return (
            <div
              key={level}
              className={cx(
                "tier",
                `tier-${level}`,
                over && (blocked === null ? "over" : "blocked"),
                hit && "hit",
              )}
              data-drop={editable ? tierDrop(target, level) : undefined}
              data-level={level}
            >
              <Tooltip content={TIER_HELP}>
                <span className="tier-key" tabIndex={0}>
                  <Icon name={TIER_ICON[level]} />
                  <span>{LEVEL_MARK[level]}</span>
                </span>
              </Tooltip>
              <div className="tier-chips">
                {own.length + passed.length === 0 && blocked === null && !chipOver && (
                  <span className="muted tier-none">None</span>
                )}
                {blocked !== null && (
                  <span className="tier-block" role="alert">
                    {blocked}
                  </span>
                )}
                {own.map((wire) => {
                  const lifted = wireDrag?.moved === true && wireDrag.wireId === wire.id;
                  const managed = !editable || fixed(wire);
                  const up = !managed && canHoist !== null && isActive(wire, now) && !lifted;
                  return (
                    <span key={wire.id} className={cx("chip-slot", up && "hoists-up")}>
                      <button
                        type="button"
                        className={cx(
                          "chip",
                          !managed && "wire-chip",
                          holdsEveryone(graph, wire.who) && "everyone",
                          !isActive(wire, now) && "ended",
                          lifted && "dragging",
                        )}
                        style={lifted ? { translate: `${wireDrag.dx}px ${wireDrag.dy}px` } : undefined}
                        disabled={!!pending || (!!store?.access && !share.lookup)}
                        aria-pressed={wire.id === selected}
                        aria-roledescription={managed || protectedWire(wire) ? undefined : "draggable Wire"}
                        onPointerDown={(event) => pressChip(wire, event)}
                        onPointerMove={moveChip}
                        onPointerUp={releaseChip}
                        onPointerCancel={() => setWireDrag(null)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          if (!editable && !removable) return;
                          setChipMenu({ wireId: wire.id, anchor: { x: event.clientX, y: event.clientY } });
                        }}
                        onClick={(event) => {
                          if (dragged.current) {
                            dragged.current = false;
                            return;
                          }
                          if (lookRequest(wire.id) !== null) {
                            const { left, bottom } = event.currentTarget.getBoundingClientRect();
                            if (removable) setChipMenu({ wireId: wire.id, anchor: { x: left, y: bottom } });
                            return;
                          }
                          if (store?.access) {
                            setVia(null);
                            share.edit(wire);
                            return;
                          }
                          setAdding(null);
                          setSelected(wire.id === selected ? null : wire.id);
                        }}
                      >
                        {graph.members.has(wire.who) && (
                          <Icon name={memberIcon(getMember(graph, wire.who))} />
                        )}
                        <span className="clip">{memberName(wire.who)}</span>
                        <WireTags
                          graph={graph}
                          wire={wire}
                          via={null}
                          now={now}
                          requirements={identity?.wires.get(wire.id)?.requirements}
                        />
                      </button>
                      {up && (
                        <Tooltip
                          content={`Hoist to ${canHoist.room.name}: the Room holds this Wire, not the card.`}
                        >
                          <button
                            type="button"
                            className="chip-up"
                            aria-label={`Hoist ${memberName(wire.who)} ${LEVEL_MARK[wire.level]} to ${canHoist.room.name}`}
                            onClick={() => runHoist([grantKey(wire)], false)}
                          >
                            ↑
                          </button>
                        </Tooltip>
                      )}
                    </span>
                  );
                })}
                {passed.map((wire) => {
                  const tags = (
                    <>
                      {graph.members.has(wire.who) && <Icon name={memberIcon(getMember(graph, wire.who))} />}
                      <span className="clip">{memberName(wire.who)}</span>
                      <WireTags
                        graph={graph}
                        wire={wire}
                        via={targetName(graph, wire)}
                        now={now}
                        requirements={identity?.wires.get(wire.id)?.requirements}
                      />
                    </>
                  );
                  const className = cx("chip", "inherited", holdsEveryone(graph, wire.who) && "everyone");
                  return share.lookup ? (
                    <div className="share-source" key={wire.id}>
                      <button
                        type="button"
                        className={className}
                        aria-expanded={via === wire.id}
                        onClick={() => setVia(via === wire.id ? null : wire.id)}
                      >
                        {tags}
                      </button>
                      {via === wire.id && (
                        <>
                          <WireInfo
                            identity={identity}
                            graph={graph}
                            lookup={share.lookup}
                            wire={wire}
                            now={now}
                          />
                          {wire.targetId !== KITSHN_ROOM_ID && (
                            <Button size="sm" onClick={() => navigate(wire)}>
                              Open {targetName(graph, wire)}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  ) : (
                    <span key={wire.id} className={className}>
                      {tags}
                    </span>
                  );
                })}
                {chipOver && blocked === null && draggedWire && (
                  <span className="tier-drop-hint" role="status">
                    {`Drop: ${memberName(draggedWire.who)} → ${LEVEL_MARK[level]}`}
                    <GateTag gate={dropPreview.gate} compact />
                  </span>
                )}
              </div>
              {editable && (
                <button
                  type="button"
                  className="tier-plus"
                  aria-label={`Add a Member at ${LEVEL_MARK[level]}`}
                  aria-expanded={adding === level}
                  onClick={() => {
                    if (store?.access) {
                      setVia(null);
                      share.edit(level);
                      return;
                    }
                    setSelected(null);
                    setAdding(adding === level ? null : level);
                  }}
                >
                  <Icon name="plus" />
                </button>
              )}
            </div>
          );
        })
      )}

      {!shown && (adding !== null || selectedWire !== null) && (
        <WireEditor
          identity={identity}
          key={selectedWire ? JSON.stringify(selectedWire) : `new-${adding}`}
          graph={graph}
          target={target}
          wire={selectedWire}
          level={selectedWire?.level ?? adding ?? "view"}
          now={now}
          memberIcon={(id) => memberIcon(getMember(graph, id))}
          onSend={(call) => void send(call)}
          onClose={closeEditor}
          onNewMember={onNewMember}
        />
      )}

      {!shown && risky.length > 0 && (
        <p className="everyone-danger" role="note">
          {risky.some((wire) => wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID)
            ? "Anyone on the internet holds the Room kitshn, so every Room and card."
            : `Anyone on the internet can ${risky.some((wire) => wire.level === "control") ? "control" : "use"} ${name}.`}
        </p>
      )}
      {alert !== null && (
        <p className="matrix-alert" role="alert">
          <EntityText text={alert} graph={graph} nav={nav} />
        </p>
      )}
    </>
  );
  const matrix = (
    <div
      ref={(element) => {
        matrixEl.current = element;
        if (typeof ref === "function") ref(element);
        else if (ref) ref.current = element;
      }}
      className={cx("matrix", draggedWire && "wire-dragging", shown && "previewing", pending && "pending")}
      tabIndex={-1}
      aria-busy={Boolean(pending) || share.busy}
      role="dialog"
      aria-label={`Access for ${name}`}
      style={style}
      onPointerDown={(event) => event.stopPropagation()}
      onPointerLeave={(event) => {
        // A hover preview ends here, for the matrix of the card panel and for the floating one. A sticky one stays.
        if (event.pointerType !== "touch" && roomMenu === null) endPreview();
      }}
      onKeyDown={onEscape}
    >
      <header className="matrix-head">
        <span className="tag plain">{kind}</span>
        <strong className="clip">{name}</strong>
        {shown ? (
          <span className="tag accent">{shown.tag}</span>
        ) : store?.access ? (
          <span className="matrix-count">{everyoneSees && "Public"}</span>
        ) : (
          <span className="matrix-count">
            {everyoneSees && "Public · "}
            {wireCounts(graph, direct, inherited)}
          </span>
        )}
        {onClose && (
          <Button size="sm" icon disabled={share.busy} aria-label="Close access" onClick={onClose}>
            ✕
          </Button>
        )}
      </header>
      {!share.active && back && (
        <Button size="sm" onClick={back}>
          ← Back to original access
        </Button>
      )}
      {!shown && !share.active && store?.access && (
        <div className="share-line matrix-invite">
          <strong>Who has access</strong>
          {!pending && share.invite}
        </div>
      )}
      {!share.active && tiers}
      {!shown && share.controls}
      {!share.active && card && store && roomGate && (
        <div
          ref={actions}
          className="matrix-actions-zone"
          onPointerLeave={(event) => {
            if (event.pointerType !== "touch") endPreview("hoist");
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) endPreview();
          }}
        >
          {shown && (
            <div className={cx("matrix-strip", `strip-${shown.tone}`)} role="status">
              {shown.strip}
            </div>
          )}
          {armed && (
            <div className="matrix-confirm" role="group" aria-label={armed.label}>
              {armed.refusal !== null ? (
                <span className="tier-block" role="alert">
                  {armed.refusal}
                </span>
              ) : armed.gate.kind === "allow" ? (
                <span className="muted move-no-gate">No gate</span>
              ) : (
                <RequiresRow graph={graph} gate={armed.gate} />
              )}
              <span className="matrix-confirm-actions">
                <Button size="sm" onClick={cancel}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant={armed.widens ? "danger" : "primary"}
                  autoFocus
                  disabled={armed.refusal !== null || armed.gate.kind === "deny"}
                  onClick={confirmAction}
                >
                  Confirm
                </Button>
              </span>
            </div>
          )}
          <footer className="matrix-footer">
            {(!store.access || shown) && (
              <span className="tag plain">
                {shown
                  ? LEVELS.reduce(
                      (sum, level) =>
                        sum +
                        shown.diff.tiers[level].filter(
                          (chip) => chip.tone !== "lose" && chip.wire?.targetKind === "card",
                        ).length,
                      0,
                    )
                  : direct.length}{" "}
                direct
              </span>
            )}
            <span className="matrix-footer-actions">
              {canHoist && hoistGate && actionButton("hoist", hoistGate, `↑ Hoist to ${canHoist.room.name}`)}
              <span className="split">
                {actionButton("room", roomGate, "⇪ New Room")}
                <Button
                  size="sm"
                  icon
                  variant={action?.kind === "room" ? "primary" : "default"}
                  className="split-more"
                  aria-label="New Room options"
                  aria-haspopup="menu"
                  aria-expanded={roomMenu !== null}
                  disabled={roomGate.kind === "deny"}
                  onClick={(event) => {
                    const box = event.currentTarget.getBoundingClientRect();
                    setRoomMenu({ x: box.left, y: box.bottom + 4 });
                  }}
                >
                  ▾
                </Button>
              </span>
            </span>
          </footer>
        </div>
      )}
      {chipMenu && menuWire && (
        <MenuPopover
          label={`Wire of ${memberName(menuWire.who)} actions`}
          items={chipItems(menuWire)}
          anchor={chipMenu.anchor}
          onClose={() => setChipMenu(null)}
        />
      )}
      {roomMenu && card && (
        <MenuPopover
          label="New Room options"
          items={roomMenuItems(card, cardRoomNow)}
          anchor={roomMenu}
          onClose={() => setRoomMenu(null)}
        />
      )}
    </div>
  );

  if (!card || !moving || !onMove) return matrix;
  return (
    <div ref={around} className="card-access" onKeyDown={onEscape}>
      {!share.active && (
        <RoomLine
          graph={graph}
          cards={moving.cards}
          open={picking}
          nav={nav}
          onToggle={() => {
            setPicking(!picking);
            setMoveTo(null);
          }}
        >
          {roomLine}
        </RoomLine>
      )}
      {!share.active && picking && (
        <RoomPicker
          {...moving}
          preview={action === null ? moveTo : null}
          onPreview={(roomId) => {
            setAction(null);
            setMoveTo(roomId);
          }}
          onMove={(toRoomId, intent) => {
            cancel();
            onMove(toRoomId, intent);
          }}
        />
      )}
      {matrix}
    </div>
  );
}
