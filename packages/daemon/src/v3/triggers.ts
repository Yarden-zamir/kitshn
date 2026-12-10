// The offline triggers of this machine (`OfflineTriggerSchema`), from the `events` message of `/connect`. The daemon
// keeps the last list in `triggers.json` of its data folder (mode 0600, replaced through a rename), so it can run them
// while kitshn is unreachable, also after a restart. The file holds command lines only, never a secret. It names the
// kitshn and the place that sent it, so a data folder that joined another kitshn, or joined again as another machine,
// never runs the old list. A trigger stops at its `until` (when the subscriber's Wire ends), and the whole list goes
// when kitshn refuses this machine (`clear`).
import { type OfflineTrigger, OfflineTriggerSchema } from "@kitshn/core";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { writeJsonFile } from "./job-shim.ts";
import type { LocalEvent } from "./outbox.ts";
import { errorText } from "./run.ts";

export const TRIGGERS_FILE = "triggers.json";

const decodeFile = Schema.decodeUnknownSync(
  Schema.Struct({
    server: Schema.String,
    placeId: Schema.String,
    triggers: Schema.Array(OfflineTriggerSchema),
  }),
);

/** Whether a trigger takes an event: its type, one of its subjects, and every `match` field equal. */
export function triggerTakes(trigger: OfflineTrigger, event: LocalEvent): boolean {
  if (trigger.on !== event.type || !trigger.subjects.includes(event.subject)) return false;
  const data = event.data as Readonly<Record<string, unknown>>;
  return Object.entries(trigger.match ?? {}).every(([field, value]) => data[field] === value);
}

const live = (trigger: OfflineTrigger, now: number) => trigger.until === null || now < trigger.until;

export interface TriggersOptions {
  readonly data: string;
  /** The kitshn of this machine; only its origin counts. */
  readonly server: string;
  readonly placeId: string;
  readonly log: (text: string) => void;
  readonly now?: () => number;
}

export class Triggers {
  readonly #file: string;
  readonly #origin: string;
  #list: readonly OfflineTrigger[] = [];

  constructor(private readonly options: TriggersOptions) {
    this.#file = join(options.data, TRIGGERS_FILE);
    this.#origin = new URL(options.server).origin;
    this.#list = this.#load();
    this.#dropExpired();
  }

  get #now() {
    return (this.options.now ?? Date.now)();
  }

  get list(): readonly OfflineTrigger[] {
    return this.#list;
  }

  /** A missing file holds none; a broken file, or one of another kitshn or place, logs, goes, and holds none. */
  #load(): readonly OfflineTrigger[] {
    if (!existsSync(this.#file)) return [];
    let why: string;
    try {
      const file = decodeFile(JSON.parse(readFileSync(this.#file, "utf8")));
      if (file.server === this.#origin && file.placeId === this.options.placeId) return file.triggers;
      why = `it belongs to ${file.placeId} of ${file.server}`;
    } catch (error) {
      why = errorText(error);
    }
    this.options.log(
      `${this.#file} is dropped, so no offline trigger runs until kitshn sends them again: ${why}`,
    );
    rmSync(this.#file, { force: true });
    return [];
  }

  #write(triggers: readonly OfflineTrigger[]) {
    if (JSON.stringify(triggers) === JSON.stringify(this.#list) && existsSync(this.#file)) return;
    this.#list = triggers;
    try {
      writeJsonFile(this.#file, { server: this.#origin, placeId: this.options.placeId, triggers });
    } catch (error) {
      // Fail closed: an old file could hold a trigger that kitshn took away, so a restart must not run it.
      this.options.log(
        `${this.#file} was not written, so a restart runs no offline trigger: ${errorText(error)}`,
      );
      rmSync(this.#file, { force: true });
    }
  }

  #dropExpired() {
    const now = this.#now;
    if (this.#list.every((trigger) => live(trigger, now))) return;
    this.#write(this.#list.filter((trigger) => live(trigger, now)));
  }

  /** Takes the list of kitshn: a trigger that it no longer sends leaves the file too. */
  replace(triggers: readonly OfflineTrigger[]) {
    const now = this.#now;
    this.#write(triggers.filter((trigger) => live(trigger, now)));
  }

  /** kitshn refused this machine (revoked or deleted): no trigger runs any more. */
  clear() {
    if (this.#list.length === 0 && !existsSync(this.#file)) return;
    this.options.log("kitshn refused this machine, so its offline triggers are dropped");
    this.#list = [];
    rmSync(this.#file, { force: true });
  }

  /** The triggers that take `event` now; one whose Wire ended leaves the file. */
  taking(event: LocalEvent): readonly OfflineTrigger[] {
    this.#dropExpired();
    return this.#list.filter((trigger) => triggerTakes(trigger, event));
  }
}
