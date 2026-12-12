// This entry carries no runtime schema code. Dynamic calls keep their separate, unknown result.
import type { BuiltinOperations } from "./operations.generated.ts";
import type { OpName, OpResult } from "./ops.ts";

export type { BuiltinOperations };
export type BuiltinName = keyof BuiltinOperations;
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
