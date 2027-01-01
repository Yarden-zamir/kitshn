// The `actions` kernel plugin: the Actions of a card, with their schedules and their health. A command Action runs on
// the machine of its card (the machine itself, or a card placed on one); an `http` Action runs in the Worker, so any
// card holds one. `actions.configure` writes the `actions` key of the card body as a recorded change;
// `card.create` and `card.set_data` refuse that key. Undo restores it only with a deleted card (returning-cards.ts). A Compose deploy writes
// the Actions of its card too, with the same checks (`checkActions`).
import { publicName } from "../kernel/shown-members.ts";
import {
  capabilityConfig,
  EVERYONE_MEMBER_ID,
  machinePlace,
  type Requirement,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  BY_CALL,
  READS,
  TARGET,
  decides,
} from "@kitshn/core";
import { Schema } from "effect";
import { ACTION_TRIGGERS, RecipeActions } from "../../../../kitshn/src/v3/recipe.ts";
import { actionsOf } from "../kernel/exec.ts";
import {
  againAction,
  checkActions,
  newWebhookNonce,
  stampActions,
  stillRuns,
  standingActions,
  stoppedActions,
  changedActions,
  definerHolds,
  laterNeeds,
  type Actions,
  type ScheduleView,
} from "../kernel/schedules.ts";
import type { ReservedTargets } from "../kernel/http-action.ts";
import { inputsOf } from "../kernel/ask-names.ts";
import { NO_CHANGE } from "../kernel/op.ts";
import { standingPage } from "../kernel/standing-page.ts";
import { approvalSeen, standsFor } from "../kernel/standing.ts";
import { addedAction, allActions, startedAgain } from "./action-shows.ts";
import { CardIdSchema, PluginError, Unchanged, callOp, onCard, type Plugin } from "./contract.ts";

export interface ActionsPluginConfig {
  readonly sql: SqlStorage;
  /** The user of kitshn on a machine, or null. */
  readonly userOf: (placeId: CardId) => string | null;
  readonly graph: () => Graph;
  /** The hosts and zones of kitshn itself, which no `http` Action calls. */
  readonly reservedTargets: () => ReservedTargets;
  /** Writes the Actions into the card body as a recorded change, or removes them for null, and syncs the schedules. */
  readonly configure: (cardId: CardId, actions: Actions | null, memberId: MemberId) => Promise<string>;
  readonly schedules: (cardId: CardId, viewer: MemberId) => readonly ScheduleView[];
  /** Whom this Member sees on the map. */
  readonly seen: (memberId: MemberId) => ReadonlySet<string>;
  /**
   * The token of the webhook of one Action, bound to the Member who defined the Actions: a new `grantedBy` (the Actions
   * defined again) makes a new token, and the old one stops working.
   */
  readonly webhookToken: (
    cardId: CardId,
    actionName: string,
    grantedBy: MemberId,
    nonce: string,
  ) => Promise<string>;
}

/** Who approved what runs by itself, and how it ended (`ApprovalView`). */
export const ApprovalViewSchema = Schema.Struct({
  request: Schema.String,
  at: Schema.Number,
  by: Schema.Array(Schema.String),
  people: Schema.Int,
  ended: Schema.NullOr(
    Schema.Struct({
      at: Schema.Number,
      why: Schema.Literals(["pause", "off", "share", "end", "copy"]),
      by: Schema.optionalKey(Schema.String),
    }),
  ),
});

const ScheduleViewSchema = Schema.Struct({
  actionName: Schema.String,
  schedule: Schema.NullOr(Schema.String),
  trigger: Schema.NullOr(Schema.Literals(ACTION_TRIGGERS)),
  nextRunAt: Schema.NullOr(Schema.Number),
  lastRunAt: Schema.NullOr(Schema.Number),
  lastJobId: Schema.NullOr(Schema.String),
  lastOutcome: Schema.NullOr(Schema.String),
  lastStatus: Schema.NullOr(Schema.Literals(["ok", "failing"])),
  lastCheckedAt: Schema.NullOr(Schema.Number),
  consecutiveFailures: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
  tells: Schema.NullOr(
    Schema.Struct({
      anybody: Schema.Boolean,
      you: Schema.Literals(["hears", "muted", "muted-everywhere", "no"]),
    }),
  ),
  approval: Schema.NullOr(ApprovalViewSchema),
});

const SHOWS = { cardId: TARGET, actions: allActions, append: addedAction, again: startedAgain };

export function actionsPlugin(config: ActionsPluginConfig): Plugin {
  /** The card, once these Actions may stand on it. */
  const checked = (
    {
      cardId,
      actions,
      append,
      again,
    }: { cardId: CardId; actions?: Actions | null; append?: Actions; again?: string },
    caller: Parameters<typeof checkActions>[1],
    now: number,
    lacks?: Requirement[],
  ) => {
    const graph = config.graph();
    const card = graph.cards.get(cardId);
    if (card === undefined) throw new PluginError("not-found", `No card ${cardId}.`);
    /** With the one to append. */
    let all: Actions = {};
    if (append !== undefined) {
      const current = capabilityConfig(card, "actions") ?? {};
      const names = Object.keys(append);
      if (names.length !== 1) throw new PluginError("invalid", "Append exactly one Action.");
      if (Object.hasOwn(current, names[0]!))
        throw new PluginError("invalid", "That Action name is already in use.");
      const next = { ...current, ...append };
      if (!Schema.is(RecipeActions)(next))
        throw new PluginError("invalid", "Check existing Actions and the 20 Action limit.");
      all = next;
    }
    const one = again === undefined ? undefined : againAction(card, again, caller.memberId);
    if (one && !lacks) {
      const missing: Requirement[] = [];
      checkActions(graph, caller, card, one, now, config.reservedTargets(), missing);
      // The caller did not write it, and the map can hide the names in it from them.
      if (missing.some(({ op }) => op !== "exec.run"))
        throw new PluginError("refused", `The Action ${again} uses a key or a store that you may not read.`);
    }
    checkActions(graph, caller, card, one ?? append ?? actions ?? {}, now, config.reservedTargets(), lacks);
    return { graph, card, all };
  };
  /** The approvals of this write keep the Actions running that it added or changed. */
  const stands = (request: string | undefined, card: Card, actions: Actions) => {
    if (request === undefined) return;
    const all = standingActions(config.graph(), card, actions, request);
    if (all.length > 0) standsFor(config.sql, request, all);
  };
  const stoppedOf = (card: Card, actions: Actions) => {
    const stopped = stoppedActions(config.sql, card, actions);
    return stopped.length === 0 ? {} : { stopped };
  };
  return {
    kind: "actions",
    ops: {
      configure: callOp({
        description:
          "Use actions to replace the set (null or {} clears it) or append to add one new named Action. again names an Action of the card that stopped running by itself, and starts it once more as you. Commands need exec.run on the host and secrets.read.* on each store. HTTP Actions call HTTPS from kitshn. Each {secret:KEY} or {value:KEY} in a header or body needs secrets.read.KEY or values.read.KEY on the card. Schedules use UTC and run as you.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          actions: Schema.optionalKey(Schema.NullOr(RecipeActions)),
          append: Schema.optionalKey(RecipeActions),
          again: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
        }).check(
          Schema.makeFilter(({ actions, append, again }) =>
            [actions, append, again].filter((each) => each !== undefined).length === 1
              ? undefined
              : "Supply one of actions, append and again.",
          ),
        ),
        output: Schema.Struct({
          changeId: Schema.String,
          /** Those of the call that do not run by themselves any more. `again` starts one. */
          stopped: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        ...onCard("control"),
        ask: { text: "set the Actions of {card}" },
        shows: SHOWS,
        after: BY_CALL,
        // The caller must hold what an Action runs with, and one approval does not lend that. `run` knows their passkey.
        beforeAsk: (input, memberId) => void checked(input, { memberId, passkey: true }, Date.now()),
        several: {
          find: () => Promise.resolve({}),
          runsLater(input, memberId) {
            try {
              const card = config.graph().cards.get(input.cardId);
              if (card === undefined) return [];
              return laterNeeds(
                config.graph(),
                card,
                changedActions(config.graph(), card, input, memberId),
                memberId,
              );
            } catch {
              // The call itself says why it cannot work.
              return [];
            }
          },
          pageFor(input, { memberId }) {
            const card = config.graph().cards.get(input.cardId);
            if (card === undefined) return null;
            const needs: Requirement[] = [];
            const caller = { memberId, passkey: false };
            const { again } = input;
            const idle =
              again !== undefined &&
              (!Object.hasOwn(actionsOf(card), again) ||
                stillRuns(config.sql, config.graph(), card, again, Date.now()));
            const changed = idle ? {} : changedActions(config.graph(), card, input, memberId);
            const gone =
              input.actions === undefined
                ? []
                : Object.keys(actionsOf(card)).filter((name) => !Object.hasOwn(input.actions ?? {}, name));
            const check = () => {
              checked(input, caller, Date.now(), []);
              if (Object.keys(changed).length + gone.length === 0)
                throw new Unchanged({
                  changeId: NO_CHANGE,
                  ...stoppedOf(card, input.actions ?? {}),
                });
            };
            try {
              checked(input, caller, Date.now(), needs);
            } catch {
              // `check` says it, before anybody is asked.
            }
            const placeId = machinePlace(card);
            const lines = inputsOf({ shows: SHOWS }, input);
            return {
              ...standingPage(config.sql, card, placeId, changed, {
                user: placeId === null ? null : config.userOf(placeId),
                who: publicName(config.graph(), memberId),
                lines,
                gone,
              }),
              needs,
              check,
            };
          },
        },
        async run(context, input) {
          const { memberId, preview, basis } = context.caller;
          const request = basis?.kind === "request" ? basis.id : undefined;
          // A scheduled run acts as `grantedBy`, so it must name one person or machine.
          if (memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Only a signed-in Member defines Actions.");
          if (preview) throw new PluginError("refused", "A pull request run defines no Actions.");
          const actions = input.append ?? input.actions ?? {};
          const caller = { memberId, passkey: context.caller.passkey ?? false, preview };
          // The gate compared what the caller lacks with what everybody approved, in this turn.
          const lacks: Requirement[] = [];
          const { graph, card, all } = checked(input, caller, context.now, lacks);
          // `beforeAsk` refused already what the caller does not hold with their passkey either.
          if (request === undefined && lacks.length > 0)
            throw new PluginError("passkey", "Confirm with your passkey.", lacks);
          if (input.again !== undefined) {
            if (stillRuns(config.sql, graph, card, input.again, context.now)) return { changeId: NO_CHANGE };
            const next = againAction(card, input.again, memberId, request);
            stands(request, card, next);
            return { changeId: await config.configure(card.id, { ...actionsOf(card), ...next }, memberId) };
          }
          if (input.append !== undefined) {
            // Read through the graph and commit synchronously before yielding. Preserve even blocked
            // schedules and their original authority. A name collision must never replace a definition.
            const next = { ...all, ...stampActions(actions, memberId, {}, () => false, request) };
            stands(request, card, next);
            return { changeId: await config.configure(card.id, next, memberId) };
          }
          const stamped =
            Object.keys(actions).length === 0
              ? null
              : stampActions(
                  actions,
                  memberId,
                  actionsOf(card),
                  definerHolds(graph, card, context.now),
                  request,
                );
          stands(request, card, stamped ?? {});
          const stopped = stoppedOf(card, actions);
          return { changeId: await config.configure(card.id, stamped, memberId), ...stopped };
        },
      }),
      webhook_token: callOp({
        description:
          "The token of the webhook of an Action with trigger webhook. POST /join/hooks/actions/<cardId>/<action> with Authorization: Bearer <token> starts it as a Job of the Member who defined it. rotate: true makes a new token and ends the old one; a deploy keeps it.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          action: Schema.String,
          rotate: Schema.optionalKey(Schema.Boolean),
        }),
        output: Schema.Struct({ token: Schema.String, path: Schema.String }),
        ...onCard("control"),
        shows: {
          cardId: TARGET,
          action: decides("Hands out the token that starts the Action"),
          rotate: decides.when(
            "Makes a new token. Whoever holds the old one can no longer start the Action.",
          ),
        },
        after: ({ rotate }) => ({
          undo: rotate === true ? { lost: "The old token stops for good." } : "call",
          access: "forever",
        }),
        async run(context, input) {
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request run gets no webhook token.");
          const card = config.graph().cards.get(input.cardId);
          if (card === undefined) throw new PluginError("not-found", `No card ${input.cardId}.`);
          const actions = actionsOf(card);
          const action = actions[input.action];
          if (action?.trigger !== "webhook" || action.grantedBy === undefined)
            throw new PluginError(
              "invalid",
              `Card ${input.cardId} has no Action ${input.action} with trigger webhook.`,
            );
          let nonce = action.webhookNonce;
          if (input.rotate === true) {
            // A recorded change of the Actions; the Action keeps the Member who defined it, so its runs keep their Wires.
            nonce = newWebhookNonce();
            await config.configure(
              card.id,
              { ...actions, [input.action]: { ...action, webhookNonce: nonce } },
              context.caller.memberId,
            );
          }
          if (nonce === undefined)
            throw new PluginError(
              "invalid",
              `The Action ${input.action} has no webhook token yet: rotate it, or define the Actions again.`,
            );
          return {
            token: await config.webhookToken(card.id, input.action, action.grantedBy as MemberId, nonce),
            path: `/join/hooks/actions/${encodeURIComponent(card.id)}/${encodeURIComponent(input.action)}`,
          };
        },
      }),
      schedules: callOp({
        description:
          "The Actions of a card that start on their own: each schedule or trigger, its next run, its last run, Job and outcome, its health (lastStatus ok or failing, consecutiveFailures, lastError), and who hears when it fails (tells: whoever controls the card; anybody: one of them has a device; null: notify is never).",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ schedules: Schema.Array(ScheduleViewSchema) }),
        ...onCard("view"),
        read: "rule",
        shows: { cardId: TARGET },
        after: READS,
        async run(context, input) {
          // As `stores.check`: the runs, Jobs and errors of a card are not for the public, even of a public card.
          if (context.caller.memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Sign in to see the schedules of a card.");
          if (!config.graph().cards.has(input.cardId))
            throw new PluginError("not-found", `No card ${input.cardId}.`);
          const seen = config.seen(context.caller.memberId);
          return {
            schedules: config
              .schedules(input.cardId, context.caller.memberId)
              .map((view) =>
                view.approval === null ? view : { ...view, approval: approvalSeen(view.approval, seen) },
              ),
          };
        },
      }),
    },
  };
}
