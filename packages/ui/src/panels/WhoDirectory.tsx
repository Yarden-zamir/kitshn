// The directory of the Who panel: a search, kind filter chips and the Members as a listbox. Arrow keys, Home and End
// move the selection; Enter moves the focus to the Inspector. The automated sets (`all:*`, `place:*`) sit in a
// collapsed Auto sets group, so the Groups that people made stay in view.
import { EVERYONE_MEMBER_ID, isGuest, KERNEL_SETS, type Graph, type MemberId } from "@kitshn/core/client";
import { useId, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { cx } from "../primitives/cx.ts";
import { Icon } from "../primitives/Icons.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { WHO_KINDS, type FoundMember, type MemberSummary, type WhoFilter } from "../rooms/who-model.ts";
import { KindTile } from "./WhoInspector.tsx";

export interface WhoDirectoryProps {
  readonly graph: Graph;
  readonly summaries: readonly MemberSummary[];
  /** What the search keeps of them, the best match first. */
  readonly found: readonly FoundMember[];
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly filter: WhoFilter;
  readonly onFilter: (filter: WhoFilter) => void;
  readonly selected: MemberId | null;
  /** `open: false` for the arrow keys, which keep the focus in the list. */
  readonly onSelect: (memberId: MemberId, open?: boolean) => void;
  /** Enter on a row: the Inspector takes the focus. */
  readonly onOpen: () => void;
  /** The viewer sees every share. */
  readonly complete: boolean;
  readonly searchRef: RefObject<HTMLInputElement | null>;
  /** A press on a row: a drag of it wires the Member onto the map, a click still selects it. */
  readonly onDragMember?: ((memberId: MemberId, event: PointerEvent<HTMLElement>) => void) | undefined;
}

/** The kind chips: everyone last, as the spec of the panel orders them, unlike the sections. */
const FILTERS: readonly { readonly kind: WhoFilter; readonly label: string }[] = [
  { kind: "all", label: "All" },
  ...(["person", "identity", "set", "token", "place", "repo", "oauth", "everyone"] as const).map((kind) => ({
    kind,
    label: WHO_KINDS.find((each) => each.kind === kind)?.label ?? kind,
  })),
];

/** `complete`: the viewer sees every share. */
const reachText = (reach: MemberSummary["reach"], complete: boolean) =>
  reach === "global"
    ? "Global"
    : reach === 0
      ? complete
        ? "No access"
        : "Nothing that you can see"
      : `${reach} ${reach === 1 ? "room" : "rooms"}`;

/** A set that the kernel or the `place` plugin keeps: its keeper holds its members. */
const isAutoSet = (row: MemberSummary) => row.member.kind === "set" && row.member.managedBy !== undefined;

/** The groups that stay closed until somebody opens them. */
type Fold = "auto" | "views";
const foldOf = (row: MemberSummary): Fold | null =>
  isAutoSet(row) ? "auto" : row.kind === "view" ? "views" : null;
const FOLD_NOTE: Readonly<Record<Fold, string>> = {
  auto: "kept by kitshn",
  views: "they give nobody access",
};

interface Section {
  readonly title: string | null;
  readonly rows: readonly FoundMember[];
  readonly fold?: Fold;
}

export function WhoDirectory(props: WhoDirectoryProps) {
  const { graph, summaries, found, query, filter, selected } = props;
  const listId = useId();
  const foldId = useId();
  // Opens with the panel when it opens on an automated set, as a Member chip of `place:docker` does.
  const [open, setOpen] = useState<ReadonlySet<Fold>>(
    () => new Set(summaries.flatMap((row) => (row.member.id === selected ? (foldOf(row) ?? []) : []))),
  );
  const rows = filter === "all" ? found : found.filter((row) => row.kind === filter);
  const grouped = filter === "all" && query.trim() === "";
  const sections: readonly Section[] = grouped
    ? [
        ...WHO_KINDS.map(({ kind, section }) => ({
          title: section,
          rows: rows.filter((row) => row.kind === kind && foldOf(row) === null),
        })),
        { title: "Views", rows: rows.filter((row) => foldOf(row) === "views"), fold: "views" as const },
        { title: "Auto sets", rows: rows.filter((row) => foldOf(row) === "auto"), fold: "auto" as const },
      ].filter((section) => section.rows.length > 0)
    : [{ title: null, rows }];
  const shown = ({ fold }: Section) => fold === undefined || open.has(fold);
  const toggle = (fold: Fold) =>
    setOpen((before) =>
      before.has(fold) ? new Set([...before].filter((each) => each !== fold)) : new Set([...before, fold]),
    );
  const ordered = sections.flatMap((section) => (shown(section) ? section.rows : []));
  const optionId = (id: MemberId) => `${listId}-${id}`;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = ordered.findIndex((row) => row.member.id === selected);
    const next =
      event.key === "ArrowDown"
        ? Math.min(ordered.length - 1, at + 1)
        : event.key === "ArrowUp"
          ? Math.max(0, at - 1)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? ordered.length - 1
              : null;
    if (event.key === "Enter" && selected !== null) {
      event.preventDefault();
      props.onOpen();
      return;
    }
    if (next === null) return;
    event.preventDefault();
    const row = ordered[next];
    if (row) {
      props.onSelect(row.member.id, false);
      document.getElementById(optionId(row.member.id))?.scrollIntoView?.({ block: "nearest" });
    }
  };

  const counts = new Map<WhoFilter, number>([["all", found.length]]);
  for (const row of found) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);

  return (
    <div className="who-dir">
      <div className="who-dir-controls">
        <div className="who-search">
          <Icon name="search" />
          <input
            ref={props.searchRef}
            className="field"
            type="search"
            aria-label="Search members"
            placeholder="Search name, email, repo…"
            value={query}
            onChange={(event) => props.onQuery(event.target.value)}
            onKeyDown={(event) => {
              const [best] = ordered;
              if (event.key === "Enter" && query.trim() !== "" && best) props.onSelect(best.member.id);
            }}
          />
        </div>
        <div className="who-filters" role="group" aria-label="Kind">
          {FILTERS.filter(
            ({ kind }) =>
              kind !== "oauth" || filter === "oauth" || summaries.some((row) => row.kind === "oauth"),
          ).map(({ kind, label }) => (
            <button
              key={kind}
              type="button"
              className={cx("who-filter", kind === "everyone" && "everyone")}
              aria-pressed={filter === kind}
              onClick={() => props.onFilter(filter === kind ? "all" : kind)}
            >
              {kind === "everyone" && <Icon name="globe" />}
              {label}
              <span className="mono">{counts.get(kind) ?? 0}</span>
            </button>
          ))}
        </div>
        {props.onDragMember && (
          <p className="who-drag-hint">Drag a Member onto a Room, card or tier to wire it.</p>
        )}
      </div>
      <div
        className="who-list"
        role="listbox"
        tabIndex={0}
        aria-label="Members"
        aria-activedescendant={
          selected !== null && ordered.some((row) => row.member.id === selected)
            ? optionId(selected)
            : undefined
        }
        onKeyDown={onKeyDown}
      >
        {ordered.length === 0 && <p className="muted who-empty">No Member matches.</p>}
        {sections.map((section) => (
          <div key={section.title ?? "all"} role="group" aria-label={section.title ?? "Members"}>
            {section.fold !== undefined ? (
              <button
                type="button"
                className="label who-list-label who-auto-toggle"
                aria-expanded={shown(section)}
                aria-controls={foldId + section.fold}
                onClick={() => toggle(section.fold!)}
              >
                <span aria-hidden="true">{shown(section) ? "▾" : "▸"}</span>
                {section.title}
                <Tag tone="plain">{section.rows.length}</Tag>
                <span className="who-auto-note">{FOLD_NOTE[section.fold]}</span>
              </button>
            ) : (
              section.title !== null && <div className="label who-list-label">{section.title}</div>
            )}
            {shown(section) && (
              <div id={section.fold === undefined ? undefined : foldId + section.fold}>
                {section.rows.map((row) => (
                  <Row
                    key={row.member.id}
                    id={optionId(row.member.id)}
                    graph={graph}
                    row={row}
                    complete={props.complete}
                    selected={row.member.id === selected}
                    onSelect={() => props.onSelect(row.member.id)}
                    onDrag={props.onDragMember}
                  />
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Row(props: {
  readonly id: string;
  readonly graph: Graph;
  readonly row: FoundMember;
  readonly complete: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onDrag: WhoDirectoryProps["onDragMember"];
}) {
  const { graph, row } = props;
  const { member } = row;
  // A sign-in of an account names it, so a leaf row reads as part of that person.
  const accountId = graph.identityOf.get(member.id);
  const account = accountId === undefined ? undefined : graph.members.get(accountId);
  return (
    <div
      id={props.id}
      role="option"
      aria-selected={props.selected}
      className={cx("who-row", props.onDrag && "who-drag-handle")}
      onClick={props.onSelect}
      onPointerDown={(event) => props.onDrag?.(member.id, event)}
    >
      <KindTile graph={graph} member={member} />
      <span className="who-row-main">
        <span className="who-row-top">
          <strong className="clip">{member.name}</strong>
          {row.owner && (
            <Tag tone="accent">
              <Icon name="admin" />
              OWNER
            </Tag>
          )}
          {isGuest(member) && <Tag tone="violet">Guest</Tag>}
          {member.id === EVERYONE_MEMBER_ID && <Tag tone="green">PUBLIC</Tag>}
          {member.kind === "set" && member.id !== KERNEL_SETS.signedIn.id && (
            <Tag tone="violet">{member.memberIds.length}</Tag>
          )}
          {member.kind === "identity" && <Tag tone="accent">{member.leafIds.length}</Tag>}
          {account !== undefined && (
            <Tag tone="plain">
              <Icon name="key" />
              {account.name}
            </Tag>
          )}
          {row.pendingAsks > 0 && <Tag tone="warning">{`${row.pendingAsks} ask`}</Tag>}
        </span>
        {(row.holds ?? row.sub) && (
          <span
            className={cx(
              "who-row-sub clip",
              row.holds === null &&
                member.kind === "leaf" &&
                (member.verifier === "person" || member.verifier === "repo") &&
                "mono",
            )}
          >
            {row.holds === null ? row.sub : `Holds ${row.holds}`}
          </span>
        )}
      </span>
      <span className="who-row-right">
        <span className={cx("who-row-reach", row.reach === 0 && "muted")}>
          {reachText(row.reach, props.complete)}
        </span>
        {row.passkey && (
          <Tooltip content="Uses passkey on at least one Wire">
            <span className="who-row-key" role="img" aria-label="Passkey" tabIndex={-1}>
              <Icon name="key" />
            </span>
          </Tooltip>
        )}
      </span>
    </div>
  );
}
