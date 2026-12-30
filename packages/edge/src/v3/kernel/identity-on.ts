// Whether combined approvals are on. Apart from the switch itself (identity-switch.ts), so that graph.ts can ask it.
import { Option, Schema } from "effect";
import { IDENTITY_SWITCH_KEY } from "../db/identity-migration.ts";
import { getMeta, identityEnabled } from "../db/store.ts";

export const Stored = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ state: Schema.Literal("starting"), by: Schema.String, readyAt: Schema.Int }),
    Schema.Struct({ state: Schema.Literals(["on", "off"]), since: Schema.optionalKey(Schema.Int) }),
  ]),
);
export type Stored = typeof Stored.Type;
const decode = Schema.decodeUnknownOption(Stored);

/** A missing row is off, and so is one that this code cannot read. */
export function stored(sql: SqlStorage): Stored {
  const value = getMeta(sql, IDENTITY_SWITCH_KEY);
  if (value === null) return { state: "off" };
  const row = decode(value);
  if (Option.isNone(row)) console.error("v3 identity switch not readable; it stays off");
  return Option.getOrElse(row, () => ({ state: "off" }) as const);
}

export const identitySwitchedOn = (sql: SqlStorage) => identityEnabled(sql) && stored(sql).state === "on";
