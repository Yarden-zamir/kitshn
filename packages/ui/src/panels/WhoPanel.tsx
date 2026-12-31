// The Who panel: every Member in a directory, and the Inspector of the picked one. It opens wide (Split view), turns
// narrow beside the map in Lens mode (`Focus on map`), and on a phone shows one pane at a time. `/` finds, `f` toggles
// the map lens. A Member row, or the name in the Inspector, drags onto the map to wire the Member there.
import type { Graph, MemberId, RoomId } from "@kitshn/core/client";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { AskView } from "../ask/model.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { DevicesSource } from "../rooms/devices.ts";
import type { EntityNav } from "../rooms/EntityText.tsx";
import type { NewMemberLaunch } from "../rooms/NewMemberWizard.tsx";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { memberPending, type PendingAction } from "../rooms/pending-actions.ts";
import type { RoomsStore } from "../rooms/store.ts";
import { WHO_KINDS, filterMembers, memberSummaries, type WhoFilter } from "../rooms/who-model.ts";
import { WhoDirectory } from "./WhoDirectory.tsx";
import { WhoInspector } from "./WhoInspector.tsx";
import "./who-panel.css";

export interface WhoPanelProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: RoomsStore;
  /** The changes of this tab under way (`useRooms().actions`): the inspector says when one changes its Member. */
  readonly actions?: readonly PendingAction[] | undefined;
  readonly devices: DevicesSource;
  /** The pending Asks that the viewer answers and those that the viewer made. */
  readonly asks: readonly AskView[];
  /** The Member that the panel opens on. */
  readonly initialMemberId: MemberId | null;
  /** A new value asks an open panel to show `initialMemberId` again, as a Member chip or highlight pill does. */
  readonly initialNonce?: number;
  /** The Member that the map highlights. */
  readonly focused: MemberId | null;
  readonly onFocusMember: (memberId: MemberId | null) => void;
  /**
   * A press on a Member row or on the name in the Inspector, which the map turns into a drag-to-wire past its slop
   * (map-views/member-drag.tsx). While it drags, who-panel.css lets a Split view panel fade and pass the drop.
   */
  readonly onDragMember?: ((memberId: MemberId, event: PointerEvent<HTMLElement>) => void) | undefined;
  readonly onOpenNewMember: (launch: NewMemberLaunch) => void;
  readonly onEditMember: (memberId: MemberId) => void;
  readonly onOpenInbox: () => void;
  readonly onJumpRoom: (roomId: RoomId) => void;
  readonly nav: EntityNav;
  readonly onClose: () => void;
}

const PHONE = "(max-width: 720px)";
const isPhone = () => typeof window.matchMedia === "function" && window.matchMedia(PHONE).matches;
const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && target.closest("input, textarea, [contenteditable='true']") !== null;

export function WhoPanel(props: WhoPanelProps) {
  const { graph, snapshot, now } = props;
  const summaries = useMemo(() => memberSummaries(graph, props.asks, now), [graph, props.asks, now]);
  const [picked, setPicked] = useState<MemberId | null>(props.initialMemberId);
  const [query, setQuery] = useState("");
  const found = useMemo(() => filterMembers(summaries, query), [summaries, query]);
  const [filter, setFilter] = useState<WhoFilter>("all");
  const [lens, setLens] = useState(false);
  /** On a phone or a narrow panel: which pane shows. */
  const [pane, setPane] = useState<"directory" | "inspector">(
    props.initialMemberId === null ? "directory" : "inspector",
  );
  // A new request (Manage, a Member chip) while the panel is open shows that Member.
  const [nonce, setNonce] = useState(props.initialNonce);
  if (nonce !== props.initialNonce) {
    setNonce(props.initialNonce);
    if (props.initialMemberId !== null) {
      setPicked(props.initialMemberId);
      setPane("inspector");
    }
  }
  const searchRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  // Nobody is picked, or somebody deleted the Member: the best match of a search shows, or the first row.
  const best = query.trim() === "" ? undefined : found.find((row) => filter === "all" || row.kind === filter);
  const first = best ?? WHO_KINDS.flatMap(({ kind }) => summaries.filter((row) => row.kind === kind))[0];
  const selected = (picked !== null && graph.members.get(picked)) || first?.member || null;
  const focused = selected !== null && props.focused === selected.id;

  // In Lens mode a new external request (Member chip, highlight pill) moves the map highlight too.
  const lastNonce = useRef(props.initialNonce);
  useEffect(() => {
    if (lastNonce.current === props.initialNonce) return;
    lastNonce.current = props.initialNonce;
    if (lens && props.initialMemberId !== null && props.focused !== props.initialMemberId) {
      props.onFocusMember(props.initialMemberId);
    }
  }, [lens, props.initialNonce, props.initialMemberId, props.focused, props.onFocusMember]);

  // Keep Lens mode synced with external highlight changes: follow a new Member, and leave Lens when cleared.
  const prevFocused = useRef(props.focused);
  useEffect(() => {
    const before = prevFocused.current;
    prevFocused.current = props.focused;
    if (lens && props.focused !== null && props.focused !== picked) setPicked(props.focused);
    else if (lens && before !== null && props.focused === null) setLens(false);
  }, [lens, props.focused]);

  /** `open`: a click or Enter, which shows the Inspector of a narrow panel. Arrow keys stay in the list. */
  const select = (memberId: MemberId, open = true) => {
    setPicked(memberId);
    if (open) setPane("inspector");
    // In Lens mode the map follows the Inspector.
    if (lens) props.onFocusMember(memberId);
  };
  const toggleFocus = () => {
    if (selected === null) return;
    if (focused) {
      props.onFocusMember(null);
      setLens(false);
      return;
    }
    props.onFocusMember(selected.id);
    // On a phone the map needs the whole screen: the panel closes and the highlight pill of the map keeps it.
    if (isPhone()) props.onClose();
    else setLens(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "/") {
      event.preventDefault();
      searchRef.current?.focus();
    } else if (event.key === "f") {
      event.preventDefault();
      toggleFocus();
    }
  };

  return (
    <OverlayPanel
      heading={
        <>
          Who <Tag tone="plain">{graph.members.size}</Tag>
        </>
      }
      className={cx("who-overlay", lens && "lens")}
      // Lens mode has a fixed narrow width.
      resizable={!lens}
      headerActions={
        <Button size="sm" variant="primary" onClick={() => props.onOpenNewMember({ onCreated: select })}>
          + Add member
        </Button>
      }
      onClose={props.onClose}
    >
      <div className={cx("who-split", `pane-${pane}`)} onKeyDown={onKeyDown}>
        <WhoDirectory
          graph={graph}
          summaries={summaries}
          found={found}
          query={query}
          onQuery={setQuery}
          filter={filter}
          onFilter={setFilter}
          selected={selected?.id ?? null}
          onSelect={select}
          onOpen={() => {
            setPane("inspector");
            // The Inspector shows only after the render on a narrow panel.
            requestAnimationFrame(() => document.getElementById(headingId)?.focus());
          }}
          complete={snapshot.admin}
          searchRef={searchRef}
          onDragMember={props.onDragMember}
        />
        <div
          className="who-insp"
          aria-label="Member Inspector"
          role="region"
          // Whoever works on a Member picked it, so a search does not put another one in its place.
          onFocusCapture={() => selected !== null && setPicked(selected.id)}
        >
          {lens && (
            <div className="who-lens-bar">
              <Button size="sm" onClick={() => setLens(false)}>
                ◂ Directory
              </Button>
              <span>Focused on map</span>
            </div>
          )}
          <div className="who-back">
            <Button size="sm" onClick={() => setPane("directory")}>
              ← All members
            </Button>
          </div>
          {selected === null ? (
            <p className="muted">No Members yet.</p>
          ) : (
            <WhoInspector
              // Each Member starts with its editors closed.
              key={selected.id}
              graph={graph}
              snapshot={snapshot}
              now={now}
              member={selected}
              store={props.store}
              changing={memberPending(props.actions ?? [], selected.id)}
              devices={props.devices}
              asks={props.asks}
              focused={focused}
              headingId={headingId}
              onSelect={select}
              onToggleFocus={toggleFocus}
              onOpenNewMember={props.onOpenNewMember}
              onEditMember={props.onEditMember}
              onOpenInbox={props.onOpenInbox}
              onJumpRoom={props.onJumpRoom}
              nav={props.nav}
              // In Split view you drag rows from the directory; in Lens mode the Inspector header drags too.
              onDragMember={lens ? props.onDragMember : undefined}
            />
          )}
        </div>
      </div>
    </OverlayPanel>
  );
}
