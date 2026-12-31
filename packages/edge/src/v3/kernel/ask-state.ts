// What a request compares with the map of now.
import * as store from "../db/store.ts";
import { fingerprint, type AskSpec } from "./asks.ts";
import { activeSiteRevision } from "./release-store.ts";

/** Whether another version of the Site is live than when the call asked. */
export const versionChanged = (sql: SqlStorage, { release }: Pick<AskSpec, "release">) =>
  release !== undefined && activeSiteRevision(sql, release.cardId) !== release.live;

/** The binding of what the lines read by name. */
export const heardAs = (ask: Pick<store.Ask, "argsHash">, answers: readonly unknown[]) =>
  fingerprint(
    ask.argsHash,
    answers.map((answer) => answer ?? null),
  );
