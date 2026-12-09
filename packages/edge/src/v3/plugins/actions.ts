// The `actions` kernel plugin: the Actions of any card that runs on a machine (the machine itself, or a card placed on
// one), with their schedules. `actions.configure` writes the `actions` key of the card body as a recorded change;
// `card.create` and `card.set_data` refuse that key, and Undo never restores it (kernel/op.ts). A Compose deploy writes
// the Actions of its card too, with the same checks (`checkActions`).
import { EVERYONE_MEMBER_ID, type CardId, type Graph, type MemberId } from "@kitshn/core";
import { Schema } from "effect";
import { RecipeActions } from "../../../../kitshn/src/v3/recipe.ts";
import { checkActions, stampActions, type Actions, type ScheduleView } from "../kernel/schedules.ts";
import { CardIdSchema, PluginError, callOp, onCard, type Plugin } from "./contract.ts";

export interface ActionsPluginConfig {
  readonly graph: () => Graph;
  /** Writes the Actions into the card body as a recorded change, or removes them for null, and syncs the schedules. */
  readonly configure: (cardId: CardId, actions: Actions | null, memberId: MemberId) => Promise<string>;
  readonly schedules: (cardId: CardId) => readonly ScheduleView[];
}

const ScheduleViewSchema = Schema.Struct({
  actionName: Schema.String,
  schedule: Schema.String,
  nextRunAt: Schema.Number,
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
          const stamped = Object.keys(actions).length === 0 ? null : stampActions(actions, memberId);
          return { changeId: await config.configure(card.id, stamped, memberId) };
        },
      }),
      schedules: callOp({
        description:
          "The scheduled Actions of a card: each schedule, its next run, and its last run, Job and outcome.",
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
