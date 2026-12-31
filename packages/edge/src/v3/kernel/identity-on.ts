// Whether kitshn asks for approvals in the way of 3.0. A new kitshn does from its first start, and an older one only
// starts once 3.0 changed it over (db/schema.ts, `migrateV3`). Below that is what 3.0 noted when it did.
import { checkK105, type Graph, type MemberId, type WireId } from "@kitshn/core";
import { Option, Schema } from "effect";
import { IDENTITY_SWITCH_KEY } from "../db/identity-migration.ts";
import { getMeta, identityEnabled } from "../db/store.ts";

const Stored = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Literals(["on", "off", "starting"]),
    since: Schema.optionalKey(Schema.Int),
  }),
);
const decode = Schema.decodeUnknownOption(Stored);
const stored = (sql: SqlStorage) => Option.getOrNull(decode(getMeta(sql, IDENTITY_SWITCH_KEY)));

export const identitySwitchedOn = (sql: SqlStorage) => identityEnabled(sql) && stored(sql)?.state === "on";

/** An ordinary request from after this time never keeps another one with the ordinary requests. */
export function switchedOnAt(sql: SqlStorage): number {
  const now = stored(sql);
  return (now?.state === "on" && now.since) || Number.MAX_SAFE_INTEGER;
}

/** Why no passkey counts. Each message is for an owner. */
export type PasskeyProblem = {
  readonly code: "setup" | "passkey-account" | "passkey-policy" | "passkey-token" | "passkey-policy-unknown";
  readonly message: string;
};

/** Whether nobody controls kitshn for good without a passkey. */
export const passkeyOnly = (graph: Graph, now: number): boolean =>
  checkK105(graph, now).ok &&
  !checkK105(graph, now, (_, wire) => graph.wires.get(wire)?.needsPasskey !== true).ok;

/** Who was here before kitshn changed over, and the shares that count since then: `{ at, who, shares }`. */
export const MOVED_KEY = "identity-moved";
const TOLD_MS = 28 * 24 * 60 * 60_000;
function moved(sql: SqlStorage, now: number) {
  const text = getMeta(sql, MOVED_KEY);
  if (text === null) return null;
  const { at, who, shares = [] } = JSON.parse(text) as { at: number; who: string[]; shares?: WireId[] };
  return now - at < TOLD_MS ? { at, who, shares } : null;
}
/** When kitshn changed over, for somebody who was here before, within four weeks. */
export function movedFor(sql: SqlStorage, viewer: MemberId, now: number): number | null {
  const found = moved(sql, now);
  return found?.who.includes(viewer) ? found.at : null;
}
/** The shares that gave nothing until kitshn changed over, within four weeks. An owner decides whether each one may stay. */
export const sharesSinceMove = (sql: SqlStorage, now: number): readonly WireId[] =>
  moved(sql, now)?.shares ?? [];
