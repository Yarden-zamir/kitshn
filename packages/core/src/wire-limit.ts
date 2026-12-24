// What a Wire is good for when only combined approvals can check its requirements: every text that describes such a
// Wire comes from here, so all of them name exactly the operations of `combinedOperations`.
import { hasFullControl } from "./audience.ts";
import { combinedOperations, mapOperations } from "./commands.ts";
import { KITSHN_ROOM_ID, type Wire } from "./model.ts";
import { coversScope } from "./rule-scope.ts";
import { normalizeWireRequirements, ordinaryConditions, type WireConditions } from "./wire-requirements.ts";

type Change = (typeof combinedOperations)[number];
type Scope = Pick<Wire, "level" | "ops" | "targetKind" | "targetId" | "endsAt"> & WireConditions;

/** An operation that joins `combinedOperations` does not compile until it has words here. */
const CHANGES = {
  "room.rename": { on: "room", text: "renaming a Room" },
  "card.set_tags": { on: "card", text: "setting a Card's tags" },
  "card.set_data": { on: "card", text: "editing a Card's name, icon or notes" },
  "card.stage_icon": { on: "card", text: "uploading a Card's icon" },
  "card.create": { on: "room", text: "making a Card" },
  "card.move": { on: "card", text: "moving a Card" },
  "card.delete": { on: "card", text: "deleting a Card" },
  "card.set_place": { on: "card", text: "moving a Card to another machine" },
  "card.set_capability": { on: "card", text: "changing what a Card can do" },
  "card.remove_capability": { on: "card", text: "removing what a Card can do" },
  "place.set_ingress": { on: "card", text: "changing how a machine is reached" },
  "place.set_mesh": { on: "card", text: "changing the local network of a machine" },
  "room.create": { on: "room", text: "making a Room" },
  "room.move": { on: "room", text: "moving a Room" },
  "room.turn_into_room": { on: "room", text: "turning a Folder into a Room" },
  "room.delete": { on: "room", text: "deleting a Room" },
  "organize.createRoomAndMove": { on: "room", text: "making a Room for Cards" },
  "change.undo": { on: "card", text: "undoing a change" },
  "cf-app.deploy": { on: "card", text: "deploying to a Worker that exists already" },
  "deploy.start": { on: "card", text: "deploying to a Compose app that exists already" },
  "deploy.ensure_card": { on: "room", text: "making a new app" },
  "wire.set": { on: "card", text: "sharing" },
  "wire.delete": { on: "card", text: "removing a share" },
  "release.deploy": {
    on: "card",
    text: "deploying to a Site that exists already, or turning another app into one",
  },
  "identity.trust": { on: "installation", text: "changing the default verification time" },
} satisfies Record<Change, { on: Wire["targetKind"] | "installation"; text: string }>;

const WHOLE = {
  room: "making, changing, moving or deleting its Rooms and Cards",
  card: "changing, moving or deleting the Card",
};
const REFUSES = "kitshn refuses other operations, such as running a command, without asking anyone.";

/** Each change needs `control`. A Room also covers its Cards. */
function allowsChange(scope: Scope, op: Change) {
  const { on } = CHANGES[op];
  if (on !== "installation")
    return coversScope(scope, "control", op) && (on === "card" || scope.targetKind === "room");
  // Only an owner changes it, and a Wire that needs an approval or an outside check makes nobody an owner (K-105).
  return (
    scope.targetId === KITSHN_ROOM_ID &&
    scope.endsAt === null &&
    hasFullControl(scope) &&
    normalizeWireRequirements(scope).every(({ kind }) => kind === "verification")
  );
}

/** What combined approvals can ask for within these scopes together. */
function allows(scopes: readonly Scope[]): string {
  const asked = combinedOperations.filter((op) => scopes.some((scope) => allowsChange(scope, op)));
  // One phrase for a share that covers every change of its Room or its Card.
  const isMap = (op: Change) => mapOperations.some((each) => each === op);
  const whole = (["room", "card"] as const).find((kind) =>
    scopes.some(
      (scope) =>
        scope.targetKind === kind &&
        mapOperations.every(
          (op) => (kind === "card" && CHANGES[op].on === "room") || allowsChange(scope, op),
        ),
    ),
  );
  const names = [
    ...(whole === undefined ? [] : [WHOLE[whole]]),
    ...asked.filter((op) => whole === undefined || !isMap(op)).map((op) => CHANGES[op].text),
  ];
  if (names.length === 0) return "no changes";
  return `only these changes: ${new Intl.ListFormat("en", { type: "conjunction" }).format(names)}`;
}

/** For the guide and for whoever turns the feature on: the most that any such Wire allows. */
export const COMBINED_LIMIT = `Shares with several approvals, or with another requirement that only combined approvals can check, allow ${allows([{ level: "control", ops: null, targetKind: "room", targetId: KITSHN_ROOM_ID, endsAt: null, requirements: [] }])}. ${REFUSES}`;

/** What to tell a person before they save this Wire, or null when its requirements work for every operation. */
export const wireLimit = (wire: Scope, defaultAgeMs: number): string | null =>
  ordinaryConditions(wire, defaultAgeMs) === null
    ? `With these requirements, this share allows ${allows([wire])}. ${REFUSES}`
    : null;

/** The same limit, for the holder of these Wires whose call was refused. */
export const heldWireLimit = (wires: readonly Scope[]) =>
  `${wires.length === 1 ? "You hold a share here, but its requirements" : "You hold shares here, but their requirements"} allow ${allows(wires)}. Nobody was asked.`;
