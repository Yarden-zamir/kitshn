// The offline triggers of this machine (`OfflineTriggerSchema`), from the `events` message of `/connect`. The daemon
// keeps the last list in `triggers.json` of its data folder (mode 0600, replaced through a rename), so it can run them
// while kitshn is unreachable, also after a restart. The file holds command lines only, never a secret.
import { type OfflineTrigger, OfflineTriggerSchema } from "@kitshn/core";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { writeJsonFile } from "./job-shim.ts";
import type { LocalEvent } from "./outbox.ts";
import { errorText } from "./run.ts";

export const TRIGGERS_FILE = "triggers.json";

const decodeTriggers = Schema.decodeUnknownSync(Schema.Array(OfflineTriggerSchema));

/** The triggers of `file`. A missing file holds none; a broken one logs and holds none, so the start goes on. */
function loadTriggers(file: string, log: (text: string) => void): readonly OfflineTrigger[] {
  if (!existsSync(file)) return [];
  try {
    return decodeTriggers(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    log(
      `${file} cannot be read, so no offline trigger runs until kitshn sends them again: ${errorText(error)}`,
    );
    return [];
  }
}

/** Whether a trigger takes an event: its type, one of its subjects, and every `match` field equal. */
export function triggerTakes(trigger: OfflineTrigger, event: LocalEvent): boolean {
  if (trigger.on !== event.type || !trigger.subjects.includes(event.subject)) return false;
  const data = event.data as Readonly<Record<string, unknown>>;
  return Object.entries(trigger.match ?? {}).every(([field, value]) => data[field] === value);
}

export class Triggers {
  readonly #file: string;
  #list: readonly OfflineTrigger[];
  #encoded: string;

  constructor(
    data: string,
    private readonly log: (text: string) => void,
  ) {
    this.#file = join(data, TRIGGERS_FILE);
    this.#list = loadTriggers(this.#file, log);
    this.#encoded = JSON.stringify(this.#list);
  }

  get list(): readonly OfflineTrigger[] {
    return this.#list;
  }

  /** Takes the list of kitshn: a trigger that it no longer sends leaves the file too. */
  replace(triggers: readonly OfflineTrigger[]) {
    const encoded = JSON.stringify(triggers);
    if (encoded === this.#encoded) return;
    this.#list = triggers;
    this.#encoded = encoded;
    try {
      writeJsonFile(this.#file, triggers);
    } catch (error) {
      // Fail closed: an old file could hold a trigger that kitshn took away, so a restart must not run it.
      this.log(`${this.#file} was not written, so a restart runs no offline trigger: ${errorText(error)}`);
      rmSync(this.#file, { force: true });
    }
  }

  /** The triggers that take `event`. */
  taking(event: LocalEvent): readonly OfflineTrigger[] {
    return this.#list.filter((trigger) => triggerTakes(trigger, event));
  }
}
