import { workloadDriver, type Card } from "@kitshn/core/client";

export type AppKind = "compose" | "worker";
/** The lifecycle controls match the running workload even on a Card with several capabilities. */
export function appKindOf(card: Card): AppKind | null {
  const driver = workloadDriver(card);
  return driver === "compose" ? "compose" : driver === "cf-worker" ? "worker" : null;
}
