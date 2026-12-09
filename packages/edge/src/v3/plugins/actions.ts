// The `actions` kernel plugin: the Actions of any card that runs on a machine (the machine itself, or a card placed on
// one), with their schedules. `actions.configure` writes the `actions` key of the card body as a recorded change;
// `card.create` and `card.set_data` refuse that key, and Undo never restores it (kernel/op.ts). A Compose deploy writes
// the Actions of its card too, with the same checks (`checkActions`).
import { EVERYONE_MEMBER_ID, type CardId, type Graph, type MemberId } from "@kitshn/core";
import { Schema } from "effect";
import { ACTION_TRIGGERS, RecipeActions } from "../../../../kitshn/src/v3/recipe.ts";
import { actionsOf } from "../kernel/exec.ts";
import {
  checkActions,
  newWebhookNonce,
  stampActions,
  type Actions,
  type ScheduleView,
} from "../kernel/schedules.ts";
import { CardIdSchema, PluginError, callOp, onCard, type Plugin } from "./contract.ts";

export interface ActionsPluginConfig {
  readonly graph: () => Graph;
  /** Writes the Actions into the card body as a recorded change, or removes them for null, and syncs the schedules. */
  readonly configure: (cardId: CardId, actions: Actions | null, memberId: MemberId) => Promise<string>;
  readonly schedules: (cardId: CardId) => readonly ScheduleView[];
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

const ScheduleViewSchema = Schema.Struct({
  actionName: Schema.String,
  schedule: Schema.NullOr(Schema.String),
  trigger: Schema.NullOr(Schema.Literals(ACTION_TRIGGERS)),
  nextRunAt: Schema.NullOr(Schema.Number),
  lastRunAt: Schema.NullOr(Schema.Number),
  lastJobId: Schema.NullOr(Schema.String),
  lastOutcome: Schema.NullOr(Schema.String),
});

export function actionsPlugin(config: ActionsPluginConfig): Plugin {
  return {
    kind: "actions",
    ops: {
      configure: callOp({
        description:
          "Set the Actions of a card that runs on a machine (the machine or a card placed on one); null or {} removes them. An Action with schedule runs on that UTC cron as you. Host Actions need exec.run on the machine, secrets need use on each store.",
        input: Schema.Struct({ cardId: CardIdSchema, actions: Schema.NullOr(RecipeActions) }),
        output: Schema.Struct({ changeId: Schema.String }),
        ...onCard("control"),
        ask: { text: "set the Actions of {card}" },
        async run(context, input) {
          const { memberId, preview } = context.caller;
          // A scheduled run acts as `grantedBy`, so it must name one person or machine.
          if (memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Only a signed-in Member defines Actions.");
          if (preview) throw new PluginError("refused", "A pull request run defines no Actions.");
          const graph = config.graph();
          const card = graph.cards.get(input.cardId);
          if (card === undefined) throw new PluginError("not-found", `No card ${input.cardId}.`);
          const actions = input.actions ?? {};
          checkActions(
            graph,
            { memberId, passkey: context.caller.passkey ?? false, preview },
            card,
            actions,
            context.now,
          );
          const stamped =
            Object.keys(actions).length === 0 ? null : stampActions(actions, memberId, actionsOf(card));
          return { changeId: await config.configure(card.id, stamped, memberId) };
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
          "The Actions of a card that start on their own: each schedule or trigger, its next run, and its last run, Job and outcome.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ schedules: Schema.Array(ScheduleViewSchema) }),
        ...onCard("view"),
        read: "rule",
        async run(_context, input) {
          if (!config.graph().cards.has(input.cardId))
            throw new PluginError("not-found", `No card ${input.cardId}.`);
          return { schedules: config.schedules(input.cardId) };
        },
      }),
    },
  };
}
