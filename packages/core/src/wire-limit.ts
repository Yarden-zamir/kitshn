// What a Wire is not good for when only combined approvals can check its requirements. The gate, the refusal, the sharing
// editor, the review, the guide and the test read this one list. A kind of operation works once its line leaves the list.
import { atLeast, opPatternCovers, type Level, type Wire } from "./model.ts";
import { ordinaryConditions, type WireConditions } from "./wire-requirements.ts";

type Scope = Pick<Wire, "level" | "ops"> & WireConditions;

const NO_PAGE = "no request can show yet what that does";
const ops = (names: string) => names.split(/\s+/);

/** `level`: the lowest that one of its operations needs. */
export const NOT_ASKED: readonly {
  readonly what: string;
  readonly why: string;
  readonly level: Level;
  readonly ops: readonly string[];
}[] = [
  {
    what: "commands, Actions and connections",
    why: "no request can show what happens in them",
    level: "use",
    ops: ops(`exec.* action.* jobs.attach ports.connect ports.open_door beam.send clipboard.* localhost.*
      ssh-agent.sign service.publish`),
  },
  {
    what: "previews",
    why: "a pull request starts them, and nobody waits there for an answer",
    level: "control",
    ops: ops("deploy.preview_ensure deploy.preview_remove"),
  },
  {
    what: "schedules, events and webhooks",
    why: "they run later, when nobody can answer",
    level: "control",
    ops: ops("subscriptions.* deliveries.* events.* event:* actions.webhook_token site.replay"),
  },
  {
    what: "new people and machines, and Pause",
    why: "only an owner decides that",
    level: "control",
    ops: ops("member.* device.* machine.* identity.set copies.* pause.set routes.configure place.update"),
  },
  {
    what: "reading logs and data",
    why: NO_PAGE,
    level: "view",
    ops: ops(`state.* plugins.list diagnostics.read identity.status place.stats jobs.get jobs.list jobs.output
      compose.stats compose.logs compose.logs_live service.status service.logs cf-app.logs cf-app.logs_live
      stores.check stores.consumers backup.list actions.schedules deploy.context deploy.recipe_list deploy.recipe_read
      ssh-agent.identities site.deliveries site.export site.kv_get site.releases site.rows_list site.sql site.time
      site.upload_read site.uploads_stats site.visitors`),
  },
  {
    what: "secrets, values and accounts",
    why: NO_PAGE,
    level: "use",
    ops: ops("secrets.* values.* accounts.* stores.env stores.set_bindings"),
  },
  {
    what: "changes of settings, files and Site data",
    why: NO_PAGE,
    level: "use",
    ops: ops(`actions.configure github.* proxy.* ports.set ports.remove files.* deploy.recipe_save site.configure
      site.kv_set site.kv_patch site.kv_delete site.rows_mutate site.import site.upload_add site.block_visitor
      site.unblock_visitor`),
  },
  {
    what: "starting, stopping and removing apps",
    why: NO_PAGE,
    level: "control",
    ops: ops(`compose.restart compose.rollback compose.remove service.apply service.start service.stop service.remove
      cf-app.assets_upload cf-app.teardown deploy.redeploy jobs.stop backup.run backup.restore site.go_back
      site.undo_go_back site.rollback site.remove`),
  },
];

/** Why combined approvals ask nobody for this operation, or undefined when they do ask. */
export const notAsked = (op: string) =>
  NOT_ASKED.find((line) => line.ops.some((pattern) => opPatternCovers(pattern, op)));

const listed = (lines: typeof NOT_ASKED) => lines.map(({ what }) => what).join("; ");

/** For the guide and for whoever turns the feature on. */
export const COMBINED_LIMIT = `Shares with several approvals, or with another requirement that only combined approvals can check, do not work for everything yet. kitshn refuses these without asking anyone: ${listed(NOT_ASKED)}.`;

/** What to tell a person before they save this Wire, or null when its requirements work for all that it covers. */
export function wireLimit(wire: Scope, defaultAgeMs: number): string | null {
  if (ordinaryConditions(wire, defaultAgeMs) !== null) return null;
  const lines = NOT_ASKED.filter(
    (line) =>
      atLeast(wire.level, line.level) &&
      (wire.ops?.some((mine) =>
        line.ops.some((theirs) => opPatternCovers(mine, theirs) || opPatternCovers(theirs, mine)),
      ) ??
        true),
  );
  return lines.length === 0
    ? null
    : `With these requirements, kitshn refuses this without asking anyone: ${listed(lines)}.`;
}
