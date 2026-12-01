// What runs on a card right now: kernel jobs from `job.updated` (deploy, backup, exec) and the uploads of this tab.
// A card shows it as a text badge with a status color, never as an animation.
import type { CardId } from "@kitshn/core/client";
import type { TagTone } from "../primitives/Tag.tsx";
import type { LiveEvent } from "./source.ts";

/**
 * The job states that still run. They mirror `ACTIVE_JOB_STATES` of packages/edge/src/v3/db/schema.ts, which the UI
 * cannot import. Revisit when `@kitshn/core/client` exports the job states.
 */
const ACTIVE_STATES = ["queued", "running"];
/** A succeeded job or upload keeps its badge this long, so the end shows. */
export const DONE_SHOWN_MS = 6000;

export interface Activity {
  readonly id: string;
  readonly cardId: CardId | null;
  /** `deploy`, `backup`, `exec.run`, `upload`, or null when the event does not name it. */
  readonly kind: string | null;
  readonly state: string;
  /** One line of progress, or the reason of a failure. */
  readonly text: string | null;
}

type JobEvent = Extract<LiveEvent, { type: "job.updated" }>;

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** The activity of a `job.updated` event. Fields that the event lacks stay null. */
export const activityOf = (event: JobEvent): Activity => ({
  id: event.jobId,
  cardId: text(event.cardId) as CardId | null,
  kind: text(event.kind),
  state: event.state,
  text: text(event.progress),
});

export const isRunning = (activity: Activity) => ACTIVE_STATES.includes(activity.state);

export function activityTone(activity: Activity): TagTone {
  if (isRunning(activity)) return "info";
  if (activity.state === "succeeded") return "green";
  if (activity.state === "failed") return "coral";
  return "stone";
}

/** `DEPLOY · RUNNING`: the badge text. */
export const activityLabel = (activity: Activity) =>
  [activity.kind, activity.state].filter((part) => part !== null).join(" · ");

/** The newest activity of each card. */
export function byCard(activities: Iterable<Activity>): ReadonlyMap<CardId, Activity> {
  const out = new Map<CardId, Activity>();
  for (const activity of activities) if (activity.cardId !== null) out.set(activity.cardId, activity);
  return out;
}
