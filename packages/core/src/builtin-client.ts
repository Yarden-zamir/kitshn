// This entry carries no runtime schema code. Dynamic calls keep their separate, unknown result.
import type { AdapterOperations } from "./operations.generated.ts";
import type { composeOps } from "./compose-ops.ts";
import type { eventOps } from "./event-ops.ts";
import type { execOps } from "./exec-ops.ts";
import type { statsOps } from "./stats-ops.ts";
import type { kernelOps, OpName, OpResult } from "./ops.ts";

// The client sends encoded inputs. Defaults only exist after the authority decodes them.
type Core = typeof kernelOps & typeof statsOps & typeof execOps & typeof eventOps & typeof composeOps;
export type BuiltinOperations = AdapterOperations & {
  readonly [K in keyof Core]: {
    readonly input: Core[K]["input"]["Encoded"];
    readonly output: Core[K]["output"]["Type"];
  };
};
export type BuiltinName = keyof BuiltinOperations;
/** A list of operations. Only names of real ones compile, so a renamed or removed one cannot stay in it. */
export const operationSet = (...names: readonly BuiltinName[]): ReadonlySet<string> => new Set(names);
export type BuiltinInput<K extends BuiltinName> = BuiltinOperations[K]["input"];
export type BuiltinOutput<K extends BuiltinName> = BuiltinOperations[K]["output"];
export type BuiltinResult<K extends BuiltinName> =
  Exclude<OpResult<OpName>, { readonly ok: true }> | { readonly ok: true; readonly data: BuiltinOutput<K> };

type Body<K extends BuiltinName, Bytes> = BuiltinOperations[K] extends { readonly body: "bytes" }
  ? [bytes: Bytes]
  : [];
/** Bind an existing /op transport. It verifies the response envelope and supplies the caller credentials. */
export function builtinClient<Bytes = Uint8Array>(
  send: (
    name: BuiltinName,
    input: unknown,
    bytes: Bytes | null,
  ) => Promise<
    Exclude<OpResult<OpName>, { readonly ok: true }> | { readonly ok: true; readonly data: unknown }
  >,
) {
  return <K extends BuiltinName>(
    name: K,
    input: BuiltinInput<NoInfer<K>>,
    ...body: Body<NoInfer<K>, Bytes>
  ): Promise<BuiltinResult<K>> => send(name, input, body[0] ?? null) as Promise<BuiltinResult<K>>;
}
