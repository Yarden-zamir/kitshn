import type { RouteResult } from "@kitshn/core/client";

// Capture the caller and connection when dialing. A completed handshake is evidence even if the Job fails.
type Observer = (
  machine: string,
  operation: "session" | "transfer",
) => ((result: RouteResult) => void) | undefined;
let observe: Observer | undefined;
export function watchSessions(next: Observer) {
  observe = next;
  return () => {
    if (observe === next) observe = undefined;
  };
}
export const startSessionObservation = (machine: string, operation: "session" | "transfer" = "session") =>
  observe?.(machine, operation);
