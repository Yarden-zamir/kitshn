// The Group Detail panel of 2 or more selected cards (in the slot of the card panel): the list, the direct Wires they
// share, Move to, a new Room from them (Extract, or Promote Wires → Room), a Folder, and Public. `PromoteWires` is the
// same new-Room preview for one card, in its panel.
import { cardTarget, getMember, isActive, type Card, type CardId, type Graph } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { memberIcon, timeLeft } from "./AccessMatrix.tsx";
import {
  commonRoom,
  extractToRoom,
  grantAll,
  groupIntoFolder,
  revokeAll,
  roomPlan,
  setPublicAll,
  sharedWires,
  type WireFields,
} from "./batch.ts";
import { cardFace } from "./face.ts";
import { directWires } from "./model.ts";
import { MoveTo, roomLabel } from "./MoveTo.tsx";
import { glyph, LEVEL_MARK, PUBLIC_TIP } from "./RoomCard.tsx";
import { moveCards, type RoomsStore } from "./store.ts";
import { WireEditor } from "./WireEditor.tsx";

const MAX_NAME = 80;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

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
      {fields.ops !== null && <span className="chip-tag">{plural(fields.ops.length, "op")}</span>}
      {fields.endsAt !== null && <span className="chip-tag">{timeLeft(fields.endsAt, now)}</span>}
      {fields.asks !== null && <span className="chip-tag">{`asks ${name(fields.asks)}`}</span>}
    </span>
  );
}

interface RoomFromCardsProps {
  readonly graph: Graph;
  readonly now: number;
  readonly store: RoomsStore;
  readonly cardIds: readonly CardId[];
  /** Promote Wires → Room: the shared Wires always move. Else a switch picks it (Extract). */
  readonly promote: boolean;
  readonly defaultName: string;
}

/** A new Room made from cards, with a preview of every change before it runs. */
export function RoomFromCards({ graph, now, store, cardIds, promote, defaultName }: RoomFromCardsProps) {
  const plan = roomPlan(graph, cardIds, now);
  const [name, setName] = useState(defaultName);
  const [withWires, setWithWires] = useState(true);
  const [sending, setSending] = useState(false);
  const moving = plan.grants.length > 0 && (promote || withWires);
  const trimmed = name.trim();
  const run = async () => {
    setSending(true);
    try {
      await extractToRoom(store, graph, plan, trimmed, moving);
    } catch (error) {
      setSending(false);
      throw error;
    }
    setSending(false);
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
          <li>{plural(plan.kept, "other direct Wire")} stay on their cards: not every card holds them.</li>
        )}
        {plan.leaves.map(({ room, wires }) => (
          <li key={room.id} className="plan-warn">
            Leaves {roomLabel(graph, room)}: its {plural(wires.length, "Wire")} stop reaching these cards.
          </li>
        ))}
      </ul>
      <Button variant="primary" disabled={trimmed === "" || sending} onClick={() => void run()}>
        {moving ? "Promote Wires → Room" : "Extract into new Room"}
      </Button>
    </div>
  );
}

export interface PromoteWiresProps {
  readonly graph: Graph;
  readonly now: number;
  readonly store: RoomsStore;
  readonly card: Card;
}

/** Promote Wires → Room on one card: shown only while the card holds an active direct Wire. */
export function PromoteWires({ graph, now, store, card }: PromoteWiresProps) {
  const [open, setOpen] = useState(false);
  if (!directWires(graph, cardTarget(card.id)).some((wire) => isActive(wire, now))) return null;
  return (
    <div className="promote">
      <Button size="sm" pressed={open} aria-expanded={open} onClick={() => setOpen(!open)}>
        Promote Wires → Room
      </Button>
      {open && (
        <RoomFromCards
          graph={graph}
          now={now}
          store={store}
          cardIds={[card.id]}
          promote
          defaultName={cardFace(card).title.slice(0, MAX_NAME)}
        />
      )}
    </div>
  );
}

export interface GroupPanelProps {
  readonly graph: Graph;
  readonly now: number;
  readonly store: RoomsStore;
  readonly cards: readonly Card[];
  readonly onDeselect: (cardId: CardId) => void;
  readonly onClose: () => void;
}

export function GroupPanel({ graph, now, store, cards, onDeselect, onClose }: GroupPanelProps) {
  const [adding, setAdding] = useState(false);
  const [folderName, setFolderName] = useState("New folder");
  const ids = cards.map((card) => card.id);
  const shared = sharedWires(graph, ids, now);
  const home = commonRoom(graph, cards);
  const sameRoom = new Set(cards.map((card) => card.roomId)).size === 1 ? (cards[0]?.roomId ?? null) : null;
  const first = cards[0];
  const allPublic = cards.every((card) => card.public);
  const nonePublic = cards.every((card) => !card.public);

  return (
    <OverlayPanel heading={`${cards.length} cards selected`} onClose={onClose}>
      <div className="card-panel">
        <ul className="group-list" aria-label="Selected cards">
          {cards.map((card) => {
            const face = cardFace(card);
            const room = graph.rooms.get(card.roomId);
            return (
              <li key={card.id}>
                <span className="group-icon" aria-hidden="true">
                  {glyph(face.icon)}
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
          ＋ Add a Wire to all
        </Button>
        {adding && first && (
          <WireEditor
            graph={graph}
            target={cardTarget(first.id)}
            wire={null}
            level="view"
            now={now}
            memberIcon={(id) => memberIcon(getMember(graph, id))}
            // Everyone is `public`: the Public buttons below set it for the selection.
            canEveryone={false}
            onSend={(call) => {
              if (call.name !== "wire.set") throw new Error(`GroupPanel: the Wire editor sent ${call.name}`);
              const { who, level, ops, needsPasskey, asks, endsAt } = call.input;
              void grantAll(store, ids, { who, level, ops, needsPasskey, asks, endsAt });
            }}
            onClose={() => setAdding(false)}
          />
        )}

        <div className="label">Move to</div>
        <MoveTo
          graph={graph}
          current={sameRoom}
          onMove={(toRoomId) => void moveCards(store, graph, cards, toRoomId)}
        />

        <div className="label">New Room</div>
        <RoomFromCards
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
            onClick={() => void groupIntoFolder(store, graph, cards, folderName.trim())}
          >
            Group into Folder
          </Button>
        </div>

        <div className="label">Public</div>
        <p className="matrix-note">{PUBLIC_TIP}.</p>
        <div className="move-to">
          <Button size="sm" disabled={allPublic} onClick={() => void setPublicAll(store, cards, true)}>
            Make all public
          </Button>
          <Button size="sm" disabled={nonePublic} onClick={() => void setPublicAll(store, cards, false)}>
            Turn public off
          </Button>
        </div>
      </div>
    </OverlayPanel>
  );
}
