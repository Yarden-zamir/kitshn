// The view that a card brings, on the panel of the card: whether it is one of mine, what it may do and still lacks, and
// what can leave it.
import {
  isActive,
  needsProblem,
  needWire,
  startScreenId,
  type Card,
  type Graph,
  type ViewNeed,
  type Wire,
} from "@kitshn/core/client";
import { showCardView, useUiPrefs } from "../lib/prefs.ts";
import { Button } from "../primitives/Button.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { shareWords } from "../panels/share-words.ts";
import { kernelCall } from "../rooms/apply.ts";
import { gateOptionsOf, kernelGate } from "../rooms/impact.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";
import type { useRooms } from "../rooms/store.ts";
import { cardViewOf } from "./card-view.ts";
import { memberOfCardView } from "./views.ts";
import "./card-view.css";

type Store = Pick<ReturnType<typeof useRooms>, "runBatch">;
interface About {
  readonly card: Card;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: Store;
}

/** What the view asked for and does not have now, as far as this person sees its shares. */
function lacking({ card, graph, snapshot, now }: Omit<About, "store">) {
  const of = cardViewOf(card);
  const member = memberOfCardView(snapshot, card.id);
  if (of === null || member === null || !graph.members.has(member)) return [];
  const screen = startScreenId(graph.cards.values());
  const wires = [...graph.wires.values()].filter((wire) => wire.who === member && isActive(wire, now));
  return of.needs.flatMap((need) => {
    if (needsProblem([need], graph) !== null) return [];
    const wire = { ...needWire(need, screen)!, who: member };
    return wires.some((each) => holds(each, need, wire)) ? [] : [{ need, wire }];
  });
}
const holds = (
  has: Wire,
  { level, ops }: ViewNeed,
  { targetKind, targetId }: Pick<Wire, "targetKind" | "targetId">,
) =>
  has.targetKind === targetKind &&
  has.targetId === targetId &&
  has.level === level &&
  JSON.stringify(has.ops?.toSorted() ?? null) === JSON.stringify(ops?.toSorted() ?? null);

/** What the view still lacks, with a button for whoever may share it. */
export function Lacking(about: About) {
  const { graph, snapshot, now, store } = about;
  const missing = lacking(about);
  if (missing.length === 0) return null;
  const calls = missing.map(({ wire }): Call => ({ name: "wire.set", input: { wireId: null, ...wire } }));
  const may = calls.every(
    (call) =>
      kernelGate(graph, snapshot.viewer, kernelCall(call), now, gateOptionsOf(snapshot)).kind !== "deny",
  );
  return (
    <div className="card-view-lacks">
      <p>It asked for this too, and does not have it:</p>
      <ul>
        {missing.map(({ wire }) => (
          <li key={JSON.stringify(wire)}>{shareWords(graph, wire)}</li>
        ))}
      </ul>
      {may ? (
        <Button
          size="sm"
          disabled={snapshot.pauseMode !== "off"}
          onClick={() => void store.runBatch(calls, { click: true })}
        >
          Share it
        </Button>
      ) : (
        <p className="muted">Whoever controls these can share them with the view.</p>
      )}
    </div>
  );
}

export function CardViewSection({
  onOpen,
  onMember,
  ...about
}: About & {
  /** Shows this view in place of the Map. */
  readonly onOpen: () => void;
  /** Opens the panel of its Member. */
  readonly onMember: (memberId: Wire["who"]) => void;
}) {
  const { card, graph, snapshot, now } = about;
  const { cardViews } = useUiPrefs();
  const of = cardViewOf(card);
  if (of === null) return null;
  const { loads, name, sends } = of;
  const member = memberOfCardView(snapshot, card.id);
  const sees = member !== null && graph.members.has(member);
  const wires = [...graph.wires.values()].filter((wire) => wire.who === member && isActive(wire, now));
  const mine = cardViews.includes(card.id);
  return (
    <section className="card-about card-view-section" aria-label="View of kitshn">
      <h3 className="label">View of kitshn</h3>
      <p>
        <strong>{name}</strong> shows your Rooms in its own way. Through it you see and do at most what you
        may do anyway, and only this:
      </p>
      <ul>
        {wires.map((wire) => (
          <li key={wire.id}>{shareWords(graph, wire)}</li>
        ))}
        {wires.length === 0 && <li>Nothing that you see here.</li>}
      </ul>
      <Lacking {...about} />
      <p className="muted">
        {sends} It may load from other websites: {loads.length === 0 ? "none" : loads.join(", ")}.
      </p>
      <Switch
        label="In my views, next to Map and List. This device only."
        checked={mine}
        onChange={({ currentTarget: { checked } }) => showCardView(card.id, checked)}
      />
      <div className="card-view-buttons">
        {mine && (
          <Button size="sm" onClick={onOpen}>
            Open {name}
          </Button>
        )}
        {sees && (
          <Button size="sm" onClick={() => onMember(member)}>
            Change what it may do
          </Button>
        )}
      </div>
    </section>
  );
}
