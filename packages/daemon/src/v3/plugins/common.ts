// Small parts that every built-in machine plugin uses.
import type { CardId } from "@kitshn/core/client";
import { Schema } from "effect";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { OpContext } from "../plugin.ts";
import { HOSTNAME } from "../protocol.ts";

export const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
/** A hostname of an exposure: lowercase labels, as Cloudflare DNS takes them. */
export const Hostname = Schema.String.check(Schema.isPattern(HOSTNAME));
export const Command = Schema.Array(Text).check(Schema.isMinLength(1), Schema.isMaxLength(256));

/** Decodes the input of an op. Throws with the schema's reason on input that does not match. */
export const decode = <S extends Schema.Top & Schema.Decoder<unknown>>(
  schema: S,
  input: unknown,
): S["Type"] => Schema.decodeUnknownSync(schema)(input);

/** The target card of an op that needs one. */
export function cardOf(context: OpContext, op: string): CardId {
  if (context.cardId === null) throw new Error(`${op} needs a target card`);
  return context.cardId;
}

/** Reads a JSON file of the daemon's data folder, or `fallback` when it does not exist. */
export function readJson<T>(file: string, fallback: T): T {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
}

/** What `read` finds for each name in a folder. One that it cannot read is left out, so it never stops the others. */
export function readEach<T>(
  folder: string,
  read: (name: string) => T | null,
  onError: (name: string, error: unknown) => void = () => {},
): T[] {
  return (existsSync(folder) ? readdirSync(folder) : []).flatMap((name) => {
    try {
      return read(name) ?? [];
    } catch (error) {
      onError(name, error);
      return [];
    }
  });
}

/** Writes a JSON file through a rename, so a crash never leaves half a file. */
export function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, JSON.stringify(value, null, 2));
  renameSync(`${file}.new`, file);
}
