// What runs on a card right now: kernel jobs from `job.updated` (deploy, backup, exec) and the uploads of this tab.
// A card shows it as a text badge with a status color, never as an animation.
import { ACTIVE_JOB_STATES, type CardId } from "@kitshn/core/client";
import type { TagTone } from "../primitives/Tag.tsx";
import type { LiveEvent } from "./source.ts";

/** The job states that still run. An upload of this tab uses `running` too. */
const ACTIVE_STATES: readonly string[] = ACTIVE_JOB_STATES;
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

/** The activity of a `job.updated` event. */
export const activityOf = (event: JobEvent): Activity => ({
  id: event.jobId,
  cardId: event.cardId as CardId | null,
  kind: text(event.kind),
  state: event.state,
  text: text(event.progress),
});

export const isRunning = (activity: Pick<Activity, "state">) => ACTIVE_STATES.includes(activity.state);

export function activityTone(activity: Pick<Activity, "state">): TagTone {
  if (isRunning(activity)) return "info";
  if (activity.state === "succeeded") return "green";
  if (activity.state === "failed") return "coral";
  // `lost`: the machine restarted and the exit code is unknown, as a status LED shows an unknown state.
  if (activity.state === "lost") return "warning";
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
