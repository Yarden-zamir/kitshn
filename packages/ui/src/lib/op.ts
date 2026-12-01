// The typed op client (docs/v3/architecture.md section 6.1). Type-only import of the core: the client bundle
// has no `effect` (op.test.ts and bundle-guard.ts check it).
import type { OpInput, OpName, OpResult } from "@kitshn/core/client";

export interface CallOpOptions {
  /** Route through the passkey Access app (K-1723). */
  readonly passkey?: boolean;
  /** Let the request finish after the page closes, for a commit on `pagehide`. */
  readonly keepalive?: boolean;
  readonly signal?: AbortSignal;
}

/** The answer of the Worker did not have the `OpResult` shape. This is a bug or a broken network path. */
export class OpTransportError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const opPath = (name: OpName, passkey = false) => (passkey ? `/op/passkey/${name}` : `/op/${name}`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks the outer shape only. The Worker owns the output schema, so `data` passes as is. */
function isOpResult(value: unknown): value is OpResult<OpName> {
  if (!isRecord(value)) return false;
  if (value.ok === true) return "data" in value;
  if (value.ok !== false) return false;
  if (typeof value.askId === "string") return true;
  return (
    isRecord(value.error) && typeof value.error.code === "string" && typeof value.error.message === "string"
  );
}

export async function callOp<K extends OpName>(
  name: K,
  input: OpInput<K>,
  opts: CallOpOptions = {},
): Promise<OpResult<K>> {
  const response = await fetch(opPath(name, opts.passkey), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    credentials: "same-origin",
    keepalive: opts.keepalive ?? false,
    signal: opts.signal ?? null,
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new OpTransportError(response.status, `${name}: the answer is not JSON (HTTP ${response.status})`);
  }
  if (!isOpResult(body))
    throw new OpTransportError(
      response.status,
      `${name}: the answer is not an op result (HTTP ${response.status})`,
    );
  return body as OpResult<K>;
}
