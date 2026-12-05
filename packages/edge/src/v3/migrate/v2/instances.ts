import type { RESOURCE_STATUSES } from "./model.ts";

/** K-824: an instance of a Compose card with its own address; the home one keeps its status on the card. */
export interface Instance {
  readonly machine: string;
  readonly address: string;
  /** K-827: from the live site of its machine, as the card status comes from the home one. */
  readonly status: (typeof RESOURCE_STATUSES)[number];
  /** K-827: its last job failed or expired, so it may run an old build until the next deploy. */
  readonly stale?: true;
}
