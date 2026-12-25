// What a Wire is not good for when only combined approvals can check its requirements. The gate, the refusal, the sharing
// editor, the review, the guide and the test read this one list. A kind of operation works once its line leaves the list.
import { isLook } from "./look.ts";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import { atLeast, opPatternCovers, type Level, type Wire } from "./model.ts";
import { ordinaryConditions, type WireConditions } from "./wire-requirements.ts";

type Scope = Pick<Wire, "level" | "ops"> & WireConditions;

const NO_PAGE = "no request can show yet what that does";
const ops = (names: string) => names.split(/\s+/);

export const NOT_ASKED: readonly {
  readonly what: string;
  readonly why: string;
  readonly ops: readonly string[];
}[] = [
  {
    what: "terminals and other connections",
    why: "no request can show what happens in them",
    ops: ops("exec.ssh exec.forward jobs.attach ports.connect"),
  },
  {
    what: "opening a port for one address, and a local port at an address of its own",
    why: "both stay open after the approval, and kitshn cannot close them together with it yet",
    ops: ops("ports.open_door localhost.share"),
  },
  {
    what: "signing with an SSH key of a machine",
    why: "the other side waits only a moment, and the next try signs something else",
    ops: ops("ssh-agent.sign"),
  },
  {
    what: "starting a service from new files or with a new command",
    why: NO_PAGE,
    ops: ops("service.publish service.apply"),
  },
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
    what: "schedules, events and webhooks",
    why: "they run later, when nobody can answer",
    ops: ops("subscriptions.* deliveries.* events.* event:* actions.webhook_token site.replay"),
  },
  {
    what: "new people and machines, and Pause",
    why: "only an owner decides that",
    ops: ops("member.* device.* machine.* identity.set copies.* pause.set routes.configure place.update"),
  },
  {
    what: "browsing data",
    why: NO_PAGE,
    ops: ops(`state.* plugins.list identity.status stores.check stores.consumers github.resolve_repo secrets.names deploy.context deploy.recipe_list deploy.recipe_read
      ssh-agent.identities site.deliveries site.kv_get site.releases site.rows_list site.time
      site.uploads_stats site.visitors`),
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
