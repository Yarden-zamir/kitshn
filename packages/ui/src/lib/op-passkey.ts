// Retries a user-triggered plugin op once through `/op/passkey/<op>` (K-1723) when the Worker asks for a passkey.
// Kept out of `op.ts` so the `/ask` bundle does not take code it never calls.
import type { CallOpOptions, PluginOpName, PluginOpResult } from "./op.ts";
import { callPluginOp } from "./plugin-op.ts";

/**
 * `opts.passkey` goes straight to `/op/passkey/<op>` when the caller's map already says the op needs one. Without it,
 * the plain call runs first and retries on a `passkey` refusal, for a map that cannot tell (a partial graph).
 */
export async function callPluginOpWithPasskey(
  name: PluginOpName,
  input: unknown,
  bytes: Blob | null = null,
  opts: Pick<CallOpOptions, "intent" | "passkey" | "interactive" | "silent"> = {},
): Promise<PluginOpResult> {
  const keyed = { interactive: true, ...opts, passkey: true };
  if (opts.passkey === true) return callPluginOp(name, input, bytes, keyed);
  const first = await callPluginOp(name, input, bytes, opts);
  if (!first.ok && "error" in first && first.error.code === "passkey")
    return callPluginOp(name, input, bytes, keyed);
  return first;
}
