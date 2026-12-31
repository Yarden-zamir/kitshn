// The one read-only Access Matrix of a change: who holds each tier after it, with what it gains and loses. The card
// panel, `Move to…`, the drag bar, the group panel and a pending move all show this component, so a move reads the
// same wherever it shows. The model comes from `tierDiff` (impact.ts).
import {
  AT_PAGE,
  AT_PAGE_NAME,
  askedMember,
  askedName,
  approverList,
  type Card,
  type Graph,
  type Level,
  type Member,
  type Room,
  type Wire,
  type WireRequirement,
} from "@kitshn/core/client";
import { memberName } from "./face.ts";
import { Fragment, useState, type ReactNode } from "react";
import { roomPath } from "../primitives/room-path.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { CardChip, RoomChip } from "./EntityText.tsx";
import type { DiffChip, DiffTone, TierDiff } from "./impact.ts";
import { LEVEL_MARK, holdsEveryone, opensToAnyone, opsLabel } from "./model.ts";
import "./matrix-diff.css";

const MINUTE = 60_000;
/** Strongest tier first, as the matrix shows them. */
export const TIERS = ["control", "use", "view"] as const satisfies readonly Level[];
/** The icon of each tier, next to its mark. */
export const TIER_ICON: Record<Level, IconName> = { control: "admin", use: "bolt", view: "eye" };

export const memberIcon = (member: Member): IconName =>
  member.kind === "set"
    ? "people"
    : member.kind === "identity"
      ? "key"
      : (
          {
            person: "person",
            token: "token",
            repo: "branch",
            place: "machine",
            everyone: "globe",
            oauth: "plug",
            view: "eye",
          } as const
        )[member.verifier];

/** `44m`, `2h 5m`, `3d`: the time left on a timed Wire. */
export function timeLeft(endsAt: number, now: number): string {
  const minutes = Math.max(0, Math.ceil((endsAt - now) / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

/** The tags of a Wire inside its chip: its ops, the Room it comes from, its end, who it asks, and the passkey key. */
export function WireTags({
  graph,
  wire,
  via,
  now,
  requirements,
}: {
  readonly graph: Graph;
  readonly wire: Wire;
  /** What combined approvals check on this Wire. `wire` names only the first approver. */
  readonly requirements?: readonly WireRequirement[] | undefined;
  /** The Room that the Wire sits on, for an inherited chip. */
  readonly via: string | null;
  readonly now: number;
}) {
  const asked = requirements?.length
    ? requirements.flatMap((row) => (row.kind === "approval" ? [row.memberId] : []))
    : [askedMember(wire.asks) ?? []].flat();
  const atPage = requirements?.length
    ? requirements.some((row) => row.kind === "page")
    : wire.asks === AT_PAGE;
  return (
    <>
      {wire.ops !== null && <span className="chip-tag">{opsLabel(wire.ops)}</span>}
      {via !== null && <span className="chip-tag">via {via}</span>}
      {wire.endsAt !== null && (
        <span className="chip-tag">
          <Icon name="clock" />
          <span className="sr-only">ends in </span>
          {timeLeft(wire.endsAt, now)}
        </span>
      )}
      {asked.length > 0 && (
        <span className="chip-tag">
          <Icon name="bell" />
          {`asks ${approverList(asked, (id) => memberName(graph, id))}`}
        </span>
      )}
      {atPage && (
        <span className="chip-tag">
          <Icon name="bell" />
          {`asks ${AT_PAGE_NAME}`}
        </span>
      )}
      {requirements?.some((row) => row.kind === "signed-check") && (
        <span className="chip-tag">needs a signed check</span>
      )}
      {wire.needsPasskey && (
        <span className="chip-key" role="img" aria-label="Needs passkey">
          <Icon name="key" />
        </span>
      )}
    </>
  );
}

/** The mark in front of a changed chip, and the word that a screen reader hears for it. */
const TONE: Record<DiffTone, { readonly mark: string; readonly spoken: string }> = {
  same: { mark: "", spoken: "" },
  gain: { mark: "+", spoken: "gains: " },
  lose: { mark: "", spoken: "loses: " },
  wider: { mark: "⚠", spoken: "wider: " },
  narrower: { mark: "−", spoken: "narrower: " },
  rise: { mark: "↑", spoken: "moves up: " },
  copy: { mark: "⧉", spoken: "copied: " },
};

/**
 * What changed in the grant of a tier that stays, in words: the tags of the chip show the grant after the change, so
 * these name what it was before.
 */
export function grantChanges(graph: Graph, was: Wire, is: Wire): string[] {
  const name = (asks: Exclude<Wire["asks"], null>) =>
    askedName(asks, (id) => graph.members.get(id)?.name ?? id);
  const changes: string[] = [];
  if (was.asks !== is.asks)
    changes.push(
      was.asks === null
        ? "new approval"
        : is.asks === null
          ? `no longer asks ${name(was.asks)}`
          : `asked ${name(was.asks)} before`,
    );
  if (was.asks === is.asks && was.self !== is.self)
    changes.push(is.self === false ? "never for their own request now" : "also for their own request now");
  if (was.needsPasskey !== is.needsPasskey) changes.push(is.needsPasskey ? "new passkey" : "no passkey now");
  if (was.endsAt !== is.endsAt)
    changes.push(
      is.endsAt === null
        ? "no end now"
        : was.endsAt === null
          ? "new end"
          : is.endsAt > was.endsAt
            ? "ends later"
            : "ends sooner",
    );
  if (JSON.stringify(was.ops) !== JSON.stringify(is.ops))
    changes.push(is.ops === null ? "every op now" : was.ops === null ? "fewer ops" : "other ops");
  // The widest Wires can be equal while another Wire of the tier comes or goes.
  return changes.length > 0 ? changes : ["grant changes"];
}

export interface MatrixDiffProps {
  readonly graph: Graph;
  readonly diff: TierDiff;
  readonly now: number;
  /** The small form of the drag bar and of a pending move: no empty tier, no Wire of the top Room. */
  readonly mini?: boolean;
  /** Shows `+ take` on each lost chip of a Wire (New Room). */
  readonly onTake?: ((chip: DiffChip) => void) | undefined;
  /** The last cell of each tier row, such as the inert `+` of the editable matrix that the diff stands in for. */
  readonly tierEnd?: ((level: Level) => ReactNode) | undefined;
  /**
   * The viewer reads only a part of the map (`snapshot.admin` is false). The diff then misses the Wires of other
   * Members that the viewer does not see, so it can hide what they gain; a note says so.
   */
  readonly partial?: boolean;
}

/** The note under a diff of a partial map. */
const PARTIAL_NOTE = "You see a part of the map: other Members may gain access too.";

export function MatrixDiff(props: MatrixDiffProps) {
  if (!props.partial) return <Diff {...props} />;
  return (
    <>
      <Diff {...props} />
      <p className="matrix-diff-none" role="note">
        {PARTIAL_NOTE}
      </p>
    </>
  );
}

/**
 * The chips of one level: whoever the change touches, with every share that they have there, so nobody reads that somebody
 * loses a level that they keep through another share. The others stand behind one button, however few they are and whatever
 * kind of Member, so a preview always reads the same.
 */
function TierChips({
  chips,
  show,
}: {
  readonly chips: readonly DiffChip[];
  readonly show: (chip: DiffChip) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const list = (all: readonly DiffChip[]) =>
    all.map((chip) => <Fragment key={chip.key}>{show(chip)}</Fragment>);
  const changed = new Set(chips.flatMap(({ tone, member }) => (tone === "same" ? [] : [member.id])));
  const others = chips.filter(({ member }) => !changed.has(member.id));
  // Somebody can hold a level through a share of their own and through the Room kitshn.
  const count = new Set(others.map(({ member }) => member.id)).size;
  const who = changed.size === 0 ? `${count}` : count === 1 ? "1 other" : `${count} others`;
  return (
    <>
      {chips.length === 0 && <span className="muted tier-none">None</span>}
      {list(chips.filter(({ tone }) => tone !== "same"))}
      {list(chips.filter(({ tone, member }) => tone === "same" && changed.has(member.id)))}
      {count > 0 && (
        <button type="button" className="tier-same" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          {`${who} ${count === 1 ? "keeps" : "keep"} it`}
        </button>
      )}
      {open && list(others)}
    </>
  );
}

function Diff({ graph, diff, now, mini = false, onTake, tierEnd }: MatrixDiffProps) {
  const rows = TIERS.map((level) => ({
    level,
    chips: mini ? diff.tiers[level].filter((chip) => !chip.top) : diff.tiers[level],
  })).filter((row) => !mini || row.chips.length > 0);
  if (rows.length === 0)
    return (
      <p className="matrix-diff-none" role="note">
        No Wire changes.
      </p>
    );
  /** A chip that gives anyone on the internet more than a view, or the top Room. */
  const risky = rows.flatMap(({ chips }) =>
    chips.filter(
      (chip) =>
        (chip.tone === "gain" || chip.tone === "wider") &&
        opensToAnyone(graph, chip.member.id, chip.level, chip.wire),
    ),
  );
  const chipOf = (chip: DiffChip) => (
    <span
      className={cx(
        "chip",
        chip.tone !== "same" && `diff-${chip.tone}`,
        chip.tone === "same" && chip.via !== null && "inherited",
        holdsEveryone(graph, chip.member.id) && "everyone",
      )}
    >
      <span className="sr-only">{TONE[chip.tone].spoken}</span>
      {TONE[chip.tone].mark !== "" && (
        <span className="diff-mark" aria-hidden="true">
          {TONE[chip.tone].mark}
        </span>
      )}
      <Icon name={memberIcon(chip.member)} />
      <span className="clip">{chip.member.name}</span>
      {/* The small form names a lost Member only: the struck name says it all. */}
      {mini && chip.tone === "lose" ? null : (
        <WireTags graph={graph} wire={chip.wire} via={chip.via} now={now} />
      )}
      {chip.was !== null && (
        <span className="chip-tag chip-change">{grantChanges(graph, chip.was, chip.wire).join(" · ")}</span>
      )}
      {chip.count < diff.total && (
        <span className="chip-tag">
          {chip.count} of {diff.total}
        </span>
      )}
      {onTake && chip.tone === "lose" && (
        <button type="button" className="chip-take" onClick={() => onTake(chip)}>
          <Icon name="plus" /> take
          <span className="sr-only"> {chip.member.name} to the new Room</span>
        </button>
      )}
    </span>
  );
  return (
    <div className={cx("matrix-diff", mini && "mini")} role="group" aria-label="Access after the change">
      {risky.length > 0 && (
        <p className="everyone-danger" role="note">
          {`Anyone on the internet gets ${risky.map((chip) => LEVEL_MARK[chip.level]).join(", ")}.`}
        </p>
      )}
      {rows.map(({ level, chips }) => (
        <div key={level} className={cx("tier", `tier-${level}`)}>
          <span className="tier-key">
            <Icon name={TIER_ICON[level]} />
            <span>{LEVEL_MARK[level]}</span>
          </span>
          <div className="tier-chips">
            <TierChips chips={chips} show={chipOf} />
          </div>
          {tierEnd?.(level)}
        </div>
      ))}
    </div>
  );
}

/** The chip of the cards that move: the card itself, or `3 cards`. */
export function cardsSubject(cards: readonly Card[]): ReactNode {
  const [only] = cards;
  return cards.length === 1 && only ? <CardChip card={only} /> : <strong>{cards.length} cards</strong>;
}

/** The headline of a move: `[riffle] · [Home lab] → [Sites]`. Without `subject` it is `Move [Home lab] → [Sites]`. */
export function MoveHeadline({
  graph,
  subject,
  from,
  to,
  more = 0,
}: {
  readonly graph: Graph;
  readonly subject?: ReactNode;
  /** null: the cards come from several Rooms. */
  readonly from: Room | null;
  readonly to: Room;
  /** How many more Rooms the cards come from, besides `from`. */
  readonly more?: number;
}) {
  return (
    <div className="impact-head">
      {subject ?? <span>Move</span>}
      {subject !== undefined && from !== null && <span aria-hidden="true">·</span>}
      {from !== null && <RoomChip room={from} label={roomPath(graph.rooms, from)} />}
      {more > 0 && <span className="muted">+{more} more</span>}
      <span role="img" aria-label="to">
        →
      </span>
      <RoomChip room={to} label={roomPath(graph.rooms, to)} />
    </div>
  );
}
