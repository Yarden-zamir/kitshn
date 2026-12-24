import { PLUMBING, TARGET, type AnyShows } from "@kitshn/core";
import { Schema } from "effect";
import { machineOps } from "../../../../daemon/src/v3/driver-contracts.ts";
import { COMPOSE_PROXIES_MAX, PROXY_ALIAS_PATTERN } from "../../../../kitshn/src/v3/recipe.ts";

export const ProxyAliasesSchema = Schema.Record(
  Schema.String.check(Schema.isPattern(PROXY_ALIAS_PATTERN)),
  Schema.String.check(Schema.isMinLength(1)),
).check(Schema.isMaxProperties(COMPOSE_PROXIES_MAX));

/**
 * What a call to a machine sends, for the page of its request. The machine gets every field that the caller sent, so one
 * that the contract does not know shows by its name (`inputLines`). So does each input of an outside plugin: kitshn
 * cannot tell what it does, or that its value is no secret. `wrong`: why the contract does not take this input.
 */
export function passesOn(
  name: string,
  external: boolean,
  session: boolean,
  sent: unknown,
): { readonly shows: AnyShows; readonly input: unknown; readonly wrong?: string } {
  const contract =
    external || !Object.hasOwn(machineOps, name) ? undefined : machineOps[name as keyof typeof machineOps];
  const plain = { shows: { cardId: TARGET, ...(session ? { key: PLUMBING } : {}) }, input: sent };
  if (!contract) return plain;
  try {
    const input = Schema.decodeUnknownSync(contract.input as Schema.Decoder<object>)(sent);
    return { shows: contract.shows as AnyShows, input: { ...(sent as object), ...input } };
  } catch (error) {
    return { ...plain, wrong: error instanceof Error ? error.message : String(error) };
  }
}
