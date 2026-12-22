import {
  ACTION_NAME,
  actionOp,
  cardTarget,
  capabilityConfig,
  PLACE_EDGE_ID,
  type Graph,
  type CardId,
  BY_CALL,
  TARGET,
  decides,
  details,
  line,
} from "@kitshn/core";
import { Schema, Option } from "effect";
import { CardIdSchema, PluginError, callOp, type Plugin, type PluginOp } from "../src/v3/plugins/contract.ts";
import { fingerprint } from "../src/v3/kernel/asks.ts";
import type { Caller } from "../src/v3/kernel/op.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";

/** The opt-in adapter owns the strict envelope and manual caller checks. Ordinary plugins do not inherit them. */
export function editRegistry(actions: Plugin, edit: PluginOp, caller: Caller, requestId: string) {
  const registry = createRegistry([{ ...actions, ops: { ...actions.ops, edit_v1: edit } }]);
  return {
    ...registry,
    prepare(name: string, raw: unknown) {
      if (name === "actions.edit_v1") {
        if (caller.preview || caller.siteButton || caller.plugin || !requestId)
          throw new PluginError(
            "refused",
            "A manual edit requires a signed-in caller and a stable request ID.",
          );
        // Check the original envelope before ordinary plugin decoding can strip fields.
        if (
          new TextEncoder().encode(JSON.stringify(raw)).length > 16384 ||
          Option.isNone(
            Schema.decodeUnknownOption(edit.input as Schema.Decoder<unknown>, { onExcessProperty: "error" })(
              raw,
            ),
          )
        )
          throw new PluginError("invalid", "Check the input fields and size.");
      }
      return registry.prepare(name, raw);
    },
  };
}

const reference = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));

/** A manual Action installed with a target adapter. No raw URL, command, schedule or fallback. */
export function structuredEdit<
  B extends Schema.Struct.Fields,
  R extends Schema.Schema<{ readonly ok: boolean }>,
>(definition: {
  cardId: CardId;
  action: string;
  destination: string;
  definitionRevision: string;
  body: Schema.Struct<B>;
  result: R;
  graph: () => Graph;
  supports: (destination: string, revision: string) => boolean;
  edit: (request: {
    destination: string;
    definitionRevision: string;
    expectedRevision: string;
    body: Schema.Struct<B>["Type"];
    requestId: string;
  }) => Promise<R["Type"]>;
}) {
  const input = Schema.Struct({
    cardId: CardIdSchema,
    action: Schema.String.check(Schema.isPattern(ACTION_NAME)),
    destination: reference,
    definitionRevision: reference,
    expectedRevision: reference,
    body: definition.body,
  });
  const check = (value: typeof input.Type) => {
    const card = definition.graph().cards.get(value.cardId);
    if (
      !card ||
      card.placeId !== PLACE_EDGE_ID ||
      capabilityConfig(card, "actions") != null ||
      value.cardId !== definition.cardId ||
      value.action !== definition.action ||
      value.destination !== definition.destination ||
      value.definitionRevision !== definition.definitionRevision ||
      !definition.supports(value.destination, value.definitionRevision)
    )
      throw new PluginError(
        "refused",
        "This structured edit is unavailable. Check the installed Action and target revision.",
      );
  };
  return callOp({
    input,
    output: definition.result,
    description: "Apply a conditional edit to an opted-in Action. Check the current revision first.",
    shows: {
      cardId: TARGET,
      action: decides("Action"),
      destination: decides("Destination"),
      definitionRevision: details("Definition"),
      expectedRevision: details("Revision"),
      body: decides.fields("Change"),
    } as never,
    after: BY_CALL,
    ask: {
      text: "Apply {action} on {card} to {destination} at revision {expectedRevision} with definition {definitionRevision}.",
    },
    level: "use",
    job: "action",
    requirementOps: ["action"],
    oneTimeReview(value, binding) {
      check(value);
      return [line.change("Edit reference " + fingerprint(binding, "edit_v1").slice(0, 16))];
    },
    requires() {
      // A single installed Action owns this operation. Untrusted fields cannot select a different Wire.
      return [{ ...cardTarget(definition.cardId), level: "use", op: actionOp(definition.action) }];
    },
    async run(context, value) {
      check(value);
      const requestId = context.caller.commandId;
      if (!requestId || context.caller.preview)
        throw new PluginError("refused", "This edit requires a command receipt and a non-preview caller.");
      let result: R["Type"];
      try {
        const { destination, definitionRevision, expectedRevision, body } = value;
        result = await definition.edit({
          destination,
          definitionRevision,
          expectedRevision,
          body,
          requestId,
        });
      } catch {
        throw new PluginError("internal", "Edit outcome unknown. Check the target before retrying.");
      }
      if (!Schema.is(definition.result)(result))
        throw new PluginError(
          "internal",
          "The target returned an invalid edit result. Check the saved state before retrying.",
        );
      if (!result.ok)
        throw new PluginError(
          "refused",
          "The target rejected this edit. Read the current revision before trying again.",
        );
      return result;
    },
  });
}
