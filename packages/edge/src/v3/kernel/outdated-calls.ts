// Which command lines are older than this kitshn, and when somebody last used its old address. A call says only what
// program sends it and the version of that program's side of the API (`CLIENT_HEADER`), never the computer or its user.
// A program that is new enough leaves nothing behind. An older one, and the old address, cost one write an hour at most.
import { CLIENT_VERSION, isRecord } from "@kitshn/core/client";
import { getMeta, leafIdOf, putMeta } from "../db/store.ts";
import type { InstallationRead } from "../shared/reads.ts";
import type { ForwardedCaller } from "./router.ts";

const KEY = "outdated_calls";
const HOUR = 60 * 60_000;
/** After this time without a call, nobody seems to use that program any more, and the count starts again. */
const KEPT_MS = 3 * 24 * HOUR;
/** Most programs update within a day of a release. Only one that is still old after that is worth a word. */
const STAYS_MS = 24 * HOUR;
type Program = InstallationRead["oldPrograms"][number]["program"];
interface State {
  readonly programs: Readonly<
    Record<string, { readonly since: number; readonly at: number; readonly program: Program }>
  >;
  readonly address: number | null;
}

/** null: the program is new enough. A program from before the header sends none. */
export function olderProgram(header: string | null): Program | null {
  const [, program = "cli", version = "0"] = /^(cli|desktop)\/(\d{1,6})$/.exec(header ?? "") ?? [];
  return Number(version) < CLIENT_VERSION ? (program as Program) : null;
}

export class OutdatedCalls {
  private readonly sql: () => SqlStorage;
  /** What this object wrote or found within the hour, so the next calls read nothing either. */
  private readonly noted = new Map<string, number>();
  constructor(sql: () => SqlStorage) {
    this.sql = sql;
  }

  private state(): State {
    try {
      const value: unknown = JSON.parse(getMeta(this.sql(), KEY) ?? "null");
      if (isRecord(value) && isRecord(value["programs"])) return value as unknown as State;
    } catch {
      // A form that this version does not know. The next call writes a new one.
    }
    return { programs: {}, address: null };
  }

  private note(key: string, now: number, change: (state: State) => State | null): void {
    if (now - (this.noted.get(key) ?? 0) < HOUR) return;
    this.noted.set(key, now);
    try {
      const next = change(this.state());
      if (next !== null) putMeta(this.sql(), KEY, JSON.stringify(next));
    } catch {
      // At the daily limit of written rows the call itself still counts.
    }
  }

  program(caller: typeof ForwardedCaller.Type, program: Program, now: number): void {
    const { verifier, externalId } = caller;
    if (verifier !== "person" && verifier !== "token") return;
    this.note(`${verifier}:${externalId}:${program}`, now, ({ programs, address }) => {
      const member = leafIdOf(this.sql(), verifier, externalId);
      if (member === null || now - (programs[member]?.at ?? 0) < HOUR) return null;
      const kept = Object.entries(programs).filter(([, { at }]) => now - at < KEPT_MS);
      const going = Object.fromEntries(kept);
      const since = going[member]?.since ?? now;
      return { programs: { ...going, [member]: { since, at: now, program } }, address };
    });
  }

  oldAddress(now: number): void {
    this.note("address", now, (state) =>
      now - (state.address ?? 0) < HOUR ? null : { ...state, address: now },
    );
  }

  read(oldHost: string | null, now: number): Pick<InstallationRead, "oldPrograms" | "oldAddress"> {
    const { programs, address } = this.state();
    return {
      oldPrograms: Object.entries(programs).flatMap(([memberId, { since, at, program }]) =>
        now - at < KEPT_MS && at - since > STAYS_MS ? [{ memberId, at, program }] : [],
      ),
      oldAddress: oldHost === null ? null : { host: oldHost, usedAt: address },
    };
  }
}
