// The outbox of offline runs: each run of an offline trigger while kitshn was unreachable appends one line to
// `outbox.jsonl` of the data folder (mode 0600, synced to disk), keyed by the event's source and id and the
// subscription. On the next connection the daemon reports them (`deliveries.report`) before it publishes the events,
// so kitshn records each run once and its inbox skips the subscriptions that already ran. A line holds the event and
// the result, never the output of the command.
import { type EventOpInput, MAX_REPORTED_RUNS, decodeEventOpInput } from "@kitshn/core";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { MachineOps } from "./machine-ops.ts";
import { errorText } from "./run.ts";

export const OUTBOX_FILE = "outbox.jsonl";

export type ReportedRun = EventOpInput<"deliveries.report">["runs"][number];
/** A local event as this machine saw it, in the shape that `deliveries.report` takes. */
export type LocalEvent = ReportedRun["event"];

export interface OutboxEntry {
  /** `place:<placeId>`: a line of another place id (a data folder that joined again) is never reported as this one. */
  readonly source: string;
  readonly run: ReportedRun;
}

const entryKey = (entry: OutboxEntry) =>
  JSON.stringify([entry.source, entry.run.subscriptionId, entry.run.event.id]);

/** Writes `text` to `file` and syncs it, then appends (`a`) or replaces it through a rename (`w`). */
function writeSynced(file: string, text: string, mode: "a" | "w") {
  const target = mode === "a" ? file : `${file}.${process.pid}.tmp`;
  const fd = openSync(target, mode, 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (mode === "w") renameSync(target, file);
}

export class Outbox {
  readonly #file: string;

  constructor(
    data: string,
    private readonly log: (text: string) => void,
  ) {
    this.#file = join(data, OUTBOX_FILE);
  }

  append(entry: OutboxEntry) {
    writeSynced(this.#file, `${JSON.stringify(entry)}\n`, "a");
  }

  /** The entries in the order they ran. A line that does not decode, such as one that a crash cut, is skipped. */
  read(): OutboxEntry[] {
    if (!existsSync(this.#file)) return [];
    const entries: OutboxEntry[] = [];
    let broken = 0;
    for (const line of readFileSync(this.#file, "utf8").split("\n")) {
      if (line === "") continue;
      try {
        const raw = JSON.parse(line) as { source?: unknown; run?: unknown };
        if (typeof raw.source !== "string") throw new Error("no source");
        const [run] = decodeEventOpInput("deliveries.report", { runs: [raw.run] }).runs;
        entries.push({ source: raw.source, run: run! });
      } catch {
        broken += 1;
      }
    }
    if (broken > 0)
      this.log(`${this.#file}: ${broken} lines cannot be read and are dropped at the next report`);
    return entries;
  }

  /** Drops the entries of `done` and every line that does not decode. Reads the file again, so a newer line stays. */
  remove(done: readonly OutboxEntry[]) {
    const keys = new Set(done.map(entryKey));
    const left = this.read().filter((entry) => !keys.has(entryKey(entry)));
    if (left.length === 0) rmSync(this.#file, { force: true });
    else writeSynced(this.#file, left.map((entry) => `${JSON.stringify(entry)}\n`).join(""), "w");
  }
}

/**
 * Reports the entries of `source` in batches of `MAX_REPORTED_RUNS`. kitshn answers each run `recorded`, `duplicate`
 * or `refused`, and every answer ends it, so an answered batch leaves the file. A transport failure or an answer of
 * another length keeps the rest for the next connection. Lines of another source go with a log line. True when the
 * outbox is empty.
 */
export async function flushOutbox(
  outbox: Outbox,
  source: string,
  ops: MachineOps,
  log: (text: string) => void,
): Promise<boolean> {
  const entries = outbox.read();
  const foreign = entries.filter((entry) => entry.source !== source);
  if (foreign.length > 0) {
    log(`dropped ${foreign.length} offline runs of another place than ${source}`);
    outbox.remove(foreign);
  }
  const mine = entries.filter((entry) => entry.source === source);
  for (let start = 0; start < mine.length; start += MAX_REPORTED_RUNS) {
    const batch = mine.slice(start, start + MAX_REPORTED_RUNS);
    try {
      const { results } = await ops("deliveries.report", { runs: batch.map((entry) => entry.run) });
      if (results.length !== batch.length)
        throw new Error(`kitshn answered ${results.length} results for ${batch.length} runs`);
      const refused = results.filter((result) => result === "refused").length;
      if (refused > 0) log(`kitshn refused ${refused} offline runs: their subscription is gone or changed`);
    } catch (error) {
      log(`offline runs not reported, the next connection tries again: ${errorText(error)}`);
      return false;
    }
    outbox.remove(batch);
  }
  return outbox.read().length === 0;
}
