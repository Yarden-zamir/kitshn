// The Group Detail panel of 2 or more selected cards (in the slot of the card panel): the list, their Rooms with the
// Move picker and its merged matrix diff, the direct Wires they share, Hoist, a new Room from them (Extract, or Promote
// Wires → Room), a Folder, and Public. One card has Hoist and New Room in its Access Matrix instead.
import {
  askedName,
  type Card,
  type CardId,
  cardTarget,
  describedConditions,
  getMember,
  type Graph,
} from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Checkbox, Switch } from "../primitives/Toggle.tsx";
import { memberIcon, timeLeft } from "./MatrixDiff.tsx";
import {
  commonRoom,
  extraction,
  grantAll,
  groupIntoFolder,
  hoistToParent,
  hoistToParentPlan,
  revokeAll,
  roomPlan,
  setPublicAll,
  sharedWires,
  type HoistOption,
  type WireFields,
} from "./batch.ts";
import { organize, organizeGate } from "./organize.ts";
import { cardFace } from "./face.ts";
import { LEVEL_MARK, opsLabel } from "./model.ts";
import { MoveTo, RoomLine, roomLabel } from "./MoveTo.tsx";
import { ActionGate } from "./ActionGate.tsx";
import { publicCalls } from "./apply.ts";
import { publicGate } from "./impact.ts";
import type { SiteMetaStore } from "./site-meta.ts";
import { SiteCardMark } from "./CardMark.tsx";
import { PUBLIC_TIP } from "./RoomCard.tsx";
import type { RoomsSnapshot } from "./source.ts";
import { moveCards, type RoomsStore } from "./store.ts";
import { WireEditor } from "./WireEditor.tsx";
import { useDraftHold } from "../lib/reload.ts";
import { plural } from "../lib/format.ts";

const MAX_NAME = 80;
/** A Wire as a chip: Member, level, and its ops, end and Asks when it has them. */
function WireChip({
  graph,
  fields,
  now,
}: {
  readonly graph: Graph;
  readonly fields: WireFields;
  readonly now: number;
}) {
  const name = (id: WireFields["who"]) => graph.members.get(id)?.name ?? id;
  return (
    <span className="chip">
      <Icon name={memberIcon(getMember(graph, fields.who))} />
      <span className="clip">{name(fields.who)}</span>
      <span className="chip-tag">{LEVEL_MARK[fields.level]}</span>
      {fields.ops !== null && <span className="chip-tag">{opsLabel(fields.ops)}</span>}
      {fields.endsAt !== null && <span className="chip-tag">{timeLeft(fields.endsAt, now)}</span>}
      {fields.asks !== null && <span className="chip-tag">{`asks ${askedName(fields.asks, name)}`}</span>}
    </span>
  );
}

interface RoomFromCardsProps {
  readonly snapshot: RoomsSnapshot;
  readonly graph: Graph;
  readonly now: number;
  readonly store: RoomsStore;
  readonly cardIds: readonly CardId[];
  /** Promote Wires → Room: the shared Wires always move. Else a switch picks it (Extract). */
  readonly promote: boolean;
  readonly defaultName: string;
}

/** A new Room made from cards, with a preview of every change before it runs. */
export function RoomFromCards({
  graph,
  snapshot,
  now,
  store,
  cardIds,
  promote,
  defaultName,
}: RoomFromCardsProps) {
  const plan = roomPlan(graph, cardIds, now);
  const [name, setName] = useState(defaultName);
  const [withWires, setWithWires] = useState(true);
  useDraftHold([name, withWires]);
  const [sending, setSending] = useState(false);
  const moving = plan.grants.length > 0 && (promote || withWires);
  const trimmed = name.trim();
  const input = extraction(plan, trimmed, moving);
  const gate = organizeGate(graph, snapshot, input, now);
  const run = async (intent?: string) => {
    setSending(true);
    await organize(store, input, { gate, intent }).finally(() => setSending(false));
  };
  return (
    <div className="room-from" role="group" aria-label={promote ? "Promote Wires to a Room" : "New Room"}>
      <Field
        label="New Room name"
        value={name}
        maxLength={MAX_NAME}
        onChange={(event) => setName(event.target.value)}
      />
      {!promote && plan.grants.length > 0 && (
        <Switch
          label={`Move ${plural(plan.grants.length, "shared Wire")} onto the Room`}
          checked={withWires}
          onChange={(event) => setWithWires(event.target.checked)}
        />
      )}
      <ul className="plan" aria-label="What changes">
        <li>
          Makes the Room {trimmed === "" ? "…" : trimmed} and moves {plural(plan.cards.length, "card")} into
          it.
        </li>
        {moving &&
          plan.grants.map((group) => (
            <li key={JSON.stringify(group.fields)} className="plan-wire">
              <span>Grants on the Room</span>
              <WireChip graph={graph} fields={group.fields} now={now} />
              <span>and removes {plural(group.wires.length, "card copy", "card copies")}.</span>
            </li>
          ))}
        {moving && plan.kept > 0 && (
          <li>
            {plural(plan.kept, "other direct Wire")} {plan.kept === 1 ? "stays" : "stay"} on the selected
            cards.
          </li>
        )}
        {plan.leaves.map(({ room, wires }) => (
          <li key={room.id} className="plan-warn">
            Leaves {roomLabel(graph, room)}. Its {plural(wires.length, "Wire")}{" "}
            {wires.length === 1 ? "stops" : "stop"} reaching these cards.
          </li>
        ))}
      </ul>
      <ActionGate
        variant="primary"
        gate={gate}
        disabled={trimmed === "" || sending}
        onRun={(_, intent) => void run(intent)}
      >
        {moving ? "Promote Wires → Room" : "Extract into new Room"}
      </ActionGate>
    </div>
  );
}

export interface HoistToParentProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: RoomsStore;
  readonly cardIds: readonly CardId[];
  readonly onDone?: () => void;
}

/** Form to hoist direct Wires of 1 or more selected cards up to their parent Room or Folder, showing what changes. */
export function HoistToParent(props: HoistToParentProps) {
  const { graph, snapshot, now, store, cardIds, onDone } = props;
  const plan = hoistToParentPlan(graph, cardIds, now);
  // Track explicit user toggles per Wire key so newly added or shared Wires default cleanly without stale state.
  const [overrides, setOverrides] = useState<Readonly<Record<string, boolean>>>({});
  const [sending, setSending] = useState(false);

  if (plan.kind === "none") return null;
  if (plan.kind === "mixed") {
    return (
      <p className="matrix-note">
        Selected cards are in different Rooms. Select cards in one Room to hoist Wires.
      </p>
    );
  }
  if (plan.kind === "private") {
    return <p className="matrix-note">The Private room holds no Wires. Move cards into a Room first.</p>;
  }
  if (plan.items.length === 0) {
    return <p className="matrix-note">No Wires on the selected cards can move to the Room.</p>;
  }

  const label = roomLabel(graph, plan.room);
  // Pre-check only Wires that keep access identical; widening Wires require an explicit opt-in tick.
  const isChecked = (item: HoistOption) => overrides[item.key] ?? item.reached.length === 0;
  const picked = plan.items.filter(isChecked);
  const totalWidened = picked.reduce((sum, item) => sum + item.reached.length, 0);

  const toggle = (key: string, next: boolean) => setOverrides((current) => ({ ...current, [key]: next }));

  const run = async () => {
    if (picked.length === 0) return;
    setSending(true);
    let ok = false;
    try {
      ok = await hoistToParent(store, snapshot, graph, plan.room, picked, Date.now());
    } catch (error) {
      setSending(false);
      throw error;
    }
    setSending(false);
    if (ok && onDone) onDone();
  };

  return (
    <div className="room-from" role="group" aria-label={`Hoist Wires to ${label}`}>
      <ul className="hoist-list" aria-label="Wires to hoist">
        {plan.items.map((item) => (
          <li key={item.key}>
            <Checkbox
              checked={isChecked(item)}
              onChange={(event) => toggle(item.key, event.target.checked)}
              label={
                <span className="plan-wire">
                  <WireChip graph={graph} fields={item.fields} now={now} />
                  {plan.selectedCardCount > 1 && (
                    <span className="muted">
                      {item.allSelected
                        ? `on all ${plan.selectedCardCount} selected`
                        : `on ${item.selectedCount} of ${plan.selectedCardCount} selected`}
                    </span>
                  )}
                  {item.reached.length > 0 && (
                    <span className="muted">{`· +${plural(item.reached.length, "other card")}`}</span>
                  )}
                </span>
              }
            />
          </li>
        ))}
      </ul>
      {picked.length > 0 && (
        <ul className="plan" aria-label="What changes">
          {picked.map((item) => (
            <li key={item.key} className="plan-wire">
              <span>{item.alreadyOnRoom ? `Already on ${label}:` : `Grants on ${label}`}</span>
              <WireChip graph={graph} fields={item.fields} now={now} />
              <span>
                {item.alreadyOnRoom
                  ? `removes ${plural(item.wires.length, "redundant card copy", "redundant card copies")}.`
                  : `and removes ${plural(item.wires.length, "card copy", "card copies")}.`}
              </span>
            </li>
          ))}
          {picked
            .filter((item) => item.reached.length > 0)
            .map((item) => (
              <li key={`warn-${item.key}`} className="plan-warn">
                {`${plural(item.reached.length, "other card")} in ${label} also ${
                  item.reached.length === 1 ? "gets" : "get"
                } ${graph.members.get(item.fields.who)?.name ?? item.fields.who} (${LEVEL_MARK[item.fields.level]}).`}
              </li>
            ))}
          {totalWidened === 0 && (
            <li className="plan-ok">No card gains or loses access: every card in {label} already has it.</li>
          )}
        </ul>
      )}
      <Button variant="primary" disabled={picked.length === 0 || sending} onClick={() => void run()}>
        {picked.length === 0
          ? `Hoist to ${label}`
          : `Hoist ${picked.length === 1 ? "Wire" : `${picked.length} Wires`} → ${label}`}
      </Button>
    </div>
  );
}

export interface GroupPanelProps {
  readonly siteMeta: SiteMetaStore;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: RoomsStore;
  readonly cards: readonly Card[];
  readonly onDeselect: (cardId: CardId) => void;
  readonly onClose: () => void;
}

export function GroupPanel({
  siteMeta,
  graph,
  snapshot,
  now,
  store,
  cards,
  onDeselect,
  onClose,
}: GroupPanelProps) {
  const [adding, setAdding] = useState(false);
  const [picking, setPicking] = useState(false);
  const [folderName, setFolderName] = useState("New folder");
  useDraftHold(folderName);
  const ids = cards.map((card) => card.id);
  const shared = sharedWires(graph, ids, now);
  const home = commonRoom(graph, cards);
  const first = cards[0];
  /** "Make all public" adds nothing to a card with an `everyone` Wire; "Turn public off" deletes only those. */
  const allPublic = cards.every((card) => publicCalls(graph, cardTarget(card.id), true).length === 0);
  const nonePublic = cards.every((card) => publicCalls(graph, cardTarget(card.id), false).length === 0);

  return (
    <OverlayPanel heading={`${cards.length} cards selected`} takesFocus={false} onClose={onClose}>
      <div className="card-panel">
        <ul className="group-list" aria-label="Selected cards">
          {cards.map((card) => {
            const face = cardFace(card);
            const room = graph.rooms.get(card.roomId);
            return (
              <li key={card.id}>
                <span className="group-icon" aria-hidden="true">
                  <SiteCardMark card={card} siteMeta={siteMeta} />
                </span>
                <strong className="clip">{face.title}</strong>
                <span className="muted clip">{room ? roomLabel(graph, room) : card.roomId}</span>
                <Button
                  size="sm"
                  icon
                  aria-label={`Remove ${face.title} from the selection`}
                  onClick={() => onDeselect(card.id)}
                >
                  ✕
                </Button>
              </li>
            );
          })}
        </ul>

        <RoomLine graph={graph} cards={cards} open={picking} onToggle={() => setPicking(!picking)} />
        {picking && (
          <MoveTo
            graph={graph}
            cards={cards}
            viewer={snapshot.viewer}
            now={now}
            admin={snapshot.admin}
            pauseMode={snapshot.pauseMode}
            onMove={(toRoomId, intent) => void moveCards(store, graph, cards, toRoomId, { intent })}
          />
        )}

        <div className="label">Shared direct Wires</div>
        {shared.length === 0 ? (
          <p className="matrix-note">No direct Wire is on every selected card.</p>
        ) : (
          <ul className="group-wires">
            {shared.map((group) => (
              <li key={JSON.stringify(group.fields)}>
                <WireChip graph={graph} fields={group.fields} now={now} />
                <Button size="sm" variant="danger" onClick={() => void revokeAll(store, group.wires)}>
                  Revoke from all
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Button size="sm" pressed={adding} aria-expanded={adding} onClick={() => setAdding(!adding)}>
          <Icon name="plus" /> Add a Wire to all
        </Button>
        {adding && first && (
          <WireEditor
            graph={graph}
            target={cardTarget(first.id)}
            wire={null}
            level="view"
            now={now}
            memberIcon={(id) => memberIcon(getMember(graph, id))}
            onSend={(call) => {
              if (call.name !== "wire.set") throw new Error(`GroupPanel: the Wire editor sent ${call.name}`);
              const { who, level, ops, endsAt } = call.input;
              // Without combined approvals the editor writes only these two.
              const { needsPasskey, asks } = describedConditions(call.input);
              void grantAll(store, graph, ids, { who, level, ops, needsPasskey, asks, endsAt });
            }}
            onClose={() => setAdding(false)}
          />
        )}

        <div className="label">Hoist Wires to parent</div>
        <HoistToParent
          key={ids.join(",")}
          graph={graph}
          snapshot={snapshot}
          now={now}
          store={store}
          cardIds={ids}
        />

        <div className="label">New Room</div>
        <RoomFromCards
          snapshot={snapshot}
          graph={graph}
          now={now}
          store={store}
          cardIds={ids}
          promote={false}
          defaultName="New room"
        />

        <div className="label">Group into Folder</div>
        <div className="room-from" role="group" aria-label="Group into Folder">
          <Field
            label="Folder name"
            value={folderName}
            maxLength={MAX_NAME}
            onChange={(event) => setFolderName(event.target.value)}
          />
          {home === null && (
            <p className="matrix-note">
              A Folder holds cards of one Room. Move the cards into one top-level Room first.
            </p>
          )}
          <Button
            disabled={home === null || folderName.trim() === ""}
            onClick={() =>
              void groupIntoFolder(store, snapshot, graph, cards, folderName.trim(), now, {
                complete: snapshot.admin,
                pauseMode: snapshot.pauseMode,
              })
            }
          >
            Group into Folder
          </Button>
        </div>

        <div className="label">Public</div>
        <p className="matrix-note">{PUBLIC_TIP}.</p>
        <div className="card-panel-row">
          <ActionGate
            size="sm"
            disabled={allPublic}
            gate={publicGate(graph, snapshot.viewer, cards, true, now, {
              complete: snapshot.admin,
              pauseMode: snapshot.pauseMode,
            })}
            onRun={() => void setPublicAll(store, graph, cards, true)}
          >
            Make all public
          </ActionGate>
          <ActionGate
            size="sm"
            disabled={nonePublic}
            gate={publicGate(graph, snapshot.viewer, cards, false, now, {
              complete: snapshot.admin,
              pauseMode: snapshot.pauseMode,
            })}
            onRun={() => void setPublicAll(store, graph, cards, false)}
          >
            Turn public off
          </ActionGate>
        </div>
      </div>
    </OverlayPanel>
  );
}
