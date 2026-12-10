// The event ops that only a machine calls (`machineOnly` of `@kitshn/core` event-ops.ts): `POST <server>/op/<name>`
// with the machine's own Access service token, so kitshn sees the place leaf of this machine. The answer is decoded
// with the output schema of the op, so a Worker of another shape fails here and never half-way in a handler.
import { type EventOpInput, type EventOpName, type EventOpOutput, eventOps } from "@kitshn/core";
import { Schema } from "effect";
import type { MachineIdentity } from "./connect.ts";

export type MachineOps = <K extends EventOpName>(
  name: K,
  input: EventOpInput<K>,
) => Promise<EventOpOutput<K>>;

/** kitshn answered and refused the call, such as an op that an older Worker does not know. */
export class OpRefused extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    /** The HTTP status of the answer. */
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Whether a failed call may work later as it is: kitshn was not reached, answered 5xx, or is paused (K-2107). Any other
 * answer refuses this input, and the same call fails again.
 */
export const isTransient = (error: unknown): boolean =>
  !(error instanceof OpRefused) || error.status >= 500 || error.code === "paused";

/** One call waits at most this long for kitshn. */
const CALL_TIMEOUT_MS = 30_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function machineOps(
  identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">,
  fetcher: typeof fetch = fetch,
): MachineOps {
  return async (name, input) => {
    const response = await fetcher(new URL(`/op/${name}`, identity.server), {
      method: "POST",
      headers: {
        "CF-Access-Client-Id": identity.clientId,
        "CF-Access-Client-Secret": identity.clientSecret,
        "content-type": "application/json",
      },
      body: JSON.stringify(input),
      redirect: "manual",
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const body: unknown = await response.json().catch(() => null);
    if (isRecord(body) && body["ok"] === true) {
      const schema: Schema.Decoder<EventOpOutput<typeof name>> = eventOps[name].output;
      return Schema.decodeUnknownSync(schema)(body["data"]);
    }
    const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
    const message = typeof error["message"] === "string" ? error["message"] : `HTTP ${response.status}`;
    throw new OpRefused(
      `${name}: ${message}`,
      typeof error["code"] === "string" ? error["code"] : null,
      response.status,
    );
  };
}
