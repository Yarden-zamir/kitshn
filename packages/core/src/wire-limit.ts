// What a Wire is not good for when only combined approvals can check its requirements. The gate, the refusal, the sharing
// editor, the review, the guide and the test read this one list. A kind of operation works once its line leaves the list.
import { isLook } from "./look.ts";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import { atLeast, opPatternCovers, type Level, type Wire } from "./model.ts";
import { ordinaryConditions, type WireConditions } from "./wire-requirements.ts";

type Scope = Pick<Wire, "level" | "ops"> & WireConditions;

const ops = (names: string) => names.split(/\s+/);

export const NOT_ASKED: readonly {
  readonly what: string;
  readonly why: string;
  readonly ops: readonly string[];
}[] = [
  {
    what: "the live logs of a Worker",
    why: "Cloudflare keeps them open for hours, and nobody can close them",
    ops: ops("cf-app.logs_live"),
  },
  {
    what: "previews",
    why: "a pull request starts them, and nobody waits there for an answer",
    ops: ops("deploy.preview_ensure deploy.preview_remove"),
  },
  {
    what: "the webhooks of a Site",
    why: "they run later, when nobody can answer",
    ops: ops("site.replay"),
  },
  {
    what: "seeing, repeating and ending what events started",
    why: "only its subscriber does that, or whoever controls the card without approvals",
    ops: ops("subscriptions.list subscriptions.delete subscriptions.end deliveries.* events.publish"),
  },
  {
    what: "new people and machines, and Pause",
    why: "only an owner decides that",
    ops: ops("member.* device.* machine.* identity.set copies.* pause.set routes.configure place.update"),
  },
  {
    what: "browsing data",
    why: "no request can show yet what that does",
    ops: ops(`state.* plugins.list identity.status stores.check stores.consumers github.resolve_repo secrets.names deploy.context deploy.recipe_list deploy.recipe_read
      ssh-agent.identities site.releases`),
  },
  {
    what: "storing a recipe without a deploy",
    why: "the approvals of a deploy cover its recipe, and only in the same workflow run",
    ops: ops("deploy.recipe_save"),
  },
  {
    what: "going back in time with the data of a Site",
    why: "a person confirms it with a passkey on the spot",
    ops: ops("site.go_back site.undo_go_back"),
  },
];

/** Whoever can hold a share asks for these with `card.look`, for an hour. Nobody else can ask for them. */
const LOOK_ALONE = {
  what: "this read",
  why: "only a caller that can hold a share of its own can ask for it",
};

/** Why combined approvals ask nobody for this operation, or undefined when they do ask. */
export const notAsked = (op: string): { readonly what: string; readonly why: string } | undefined =>
  isLook(op)
    ? LOOK_ALONE
    : NOT_ASKED.find((line) => line.ops.some((pattern) => opPatternCovers(pattern, op)));

const listed = (lines: typeof NOT_ASKED) => lines.map(({ what }) => what).join("; ");

/** For the guide and for whoever turns the feature on. */
export const COMBINED_LIMIT = `Shares with several approvals, or with another requirement that only combined approvals can check, do not work for everything yet. kitshn refuses these without asking anyone: ${listed(NOT_ASKED)}.`;

/** Whether a share with this level and this pattern of operations reaches one that the line names. */
function reaches({ ops }: (typeof NOT_ASKED)[number], level: Level, mine: string | null) {
  const named = Object.entries(OPERATION_LEVELS).filter(([op]) =>
    ops.some((pattern) => opPatternCovers(pattern, op)),
  );
  const covered = named.filter(([op]) => mine === null || opPatternCovers(mine, op));
  // A name that only the installation knows, such as `action.restart` or `secrets.read.TOKEN`: as its nearest kin.
  const own = mine !== null && covered.length === 0 && ops.some((pattern) => opPatternCovers(pattern, mine));
  const kin = own ? named.filter(([op]) => op.split(".")[0] === mine.split(".")[0]) : covered;
  return kin.some(([, needs]) => atLeast(level, needs)) || (own && kin.length === 0 && level === "control");
}

/** What to tell a person before they save this Wire, or null when its requirements work for all that it covers. */
export function wireLimit(wire: Scope, defaultAgeMs: number): string | null {
  if (ordinaryConditions(wire, defaultAgeMs) !== null) return null;
  const lines = NOT_ASKED.filter((line) =>
    (wire.ops ?? [null]).some((mine) => reaches(line, wire.level, mine)),
  );
  return lines.length === 0
    ? null
    : `With these requirements, kitshn refuses this without asking anyone: ${listed(lines)}.`;
}
