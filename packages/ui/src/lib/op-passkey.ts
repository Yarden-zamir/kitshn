// Retries a user-triggered plugin op once through `/op/passkey/<op>` (K-1723) when the Worker asks for a passkey.
// Kept out of `op.ts` so the `/ask` bundle does not take code it never calls.
import { callPluginOp, type CallOpOptions, type PluginOpName, type PluginOpResult } from "./op.ts";

export async function callPluginOpWithPasskey(
  name: PluginOpName,
  input: unknown,
  bytes: Blob | null = null,
  opts: Pick<CallOpOptions, "intent"> = {},
): Promise<PluginOpResult> {
  const first = await callPluginOp(name, input, bytes, opts);
  if (!first.ok && "error" in first && first.error.code === "passkey")
    return callPluginOp(name, input, bytes, { ...opts, passkey: true });
  return first;
}
