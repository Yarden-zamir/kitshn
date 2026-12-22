// What a Wire is good for when only combined approvals can check its requirements: every text that describes such a
// Wire comes from here, so none promises more than `identityMapOperations` holds.
import { identityMapOperations } from "./commands.ts";
import type { Wire } from "./model.ts";
import { coversScope } from "./rule-scope.ts";
import { ordinaryConditions, type WireConditions } from "./wire-requirements.ts";

/** An operation that joins `identityMapOperations` does not compile until it has words here. */
const CHANGES = {
  "room.rename": "renaming a Room",
  "card.set_tags": "setting a Card's tags",
  "card.set_data": "editing a Card's name, icon or notes",
  "card.stage_icon": "uploading a Card's icon",
} satisfies Record<(typeof identityMapOperations)[number], string>;

const REFUSES = "kitshn refuses other operations, such as a deploy, without asking anyone.";

/** What combined approvals can ask for within this scope. Each change needs `control`. */
function allows(scope: Pick<Wire, "level" | "ops">): string {
  const names = identityMapOperations
    .filter((op) => coversScope(scope, "control", op))
    .map((op) => CHANGES[op]);
  if (names.length === 0) return "no changes";
  return `only these changes: ${new Intl.ListFormat("en", { type: "conjunction" }).format(names)}`;
}

/** For the guide and for whoever turns the feature on. */
export const COMBINED_LIMIT = `Shares with several approvals, or with another requirement that only combined approvals can check, allow ${allows({ level: "control", ops: null })}. ${REFUSES}`;

/** What to tell a person before they save this Wire, or null when its requirements work for every operation. */
export const wireLimit = (
  wire: WireConditions & Pick<Wire, "level" | "ops">,
  defaultAgeMs: number,
): string | null =>
  ordinaryConditions(wire, defaultAgeMs) === null
    ? `With these requirements, this share allows ${allows(wire)}. ${REFUSES}`
    : null;

/** The same limit, for the holder of a Wire whose call was refused. */
export const heldWireLimit = (scope: Pick<Wire, "level" | "ops">) =>
  `You hold a share here, but its requirements allow ${allows(scope)}. Nobody was asked.`;
