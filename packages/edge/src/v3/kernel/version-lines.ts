// What the page of a deploy said about each version that went live, so the next page can say what changes. It stands
// beside the app and not in its card, because whoever sees a card does not see the names of its secrets.
import {
  codeChangeText,
  line,
  linesInForce,
  versionChanges,
  type AskLine,
  type CardId,
  type InputLine,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";

const KIND = "deploy-says";
/** A rollback goes to one of these. A machine keeps fewer versions than that. */
const KEPT = 6;
const Lines = Schema.Array(
  Schema.Struct({
    text: Schema.String,
    label: Schema.optionalKey(Schema.String),
    items: Schema.optionalKey(Schema.Array(Schema.String)),
    of: Schema.optionalKey(Schema.String),
    keeps: Schema.optionalKey(Schema.Literal(true)),
  }),
);
/**
 * `content`: a keyed hash of the code and files, which no line shows. `values`: one of all values of variables and keys.
 * null: the app gets some, and kitshn does not see them.
 */
const Says = Schema.Struct({
  lines: Lines,
  content: Schema.String,
  values: Schema.optionalKey(Schema.NullOr(Schema.String)),
  commit: Schema.optionalKey(
    Schema.Struct({ repoId: Schema.String, repo: Schema.String, sha: Schema.String }),
  ),
});
export type Says = typeof Says.Type;
const Versions = Schema.Array(Schema.Struct({ version: Schema.String, says: Says }));
const decode = Schema.decodeUnknownOption(Versions);

/** An entry of another form compares with nothing. */
const versionsOf = (sql: SqlStorage, cardId: CardId): typeof Versions.Type => {
  const blob = store.getPluginKv(sql, KIND, cardId);
  return blob === null ? [] : Option.getOrElse(decode(JSON.parse(new TextDecoder().decode(blob))), () => []);
};
export function keepVersionLines(sql: SqlStorage, cardId: CardId, version: string, says: Says): void {
  const others = versionsOf(sql, cardId).filter((each) => each.version !== version);
  const all = JSON.stringify([{ version, says }, ...others].slice(0, KEPT));
  store.putPluginKv(sql, KIND, cardId, new TextEncoder().encode(all).buffer as ArrayBuffer);
}
export const dropVersionLines = (sql: SqlStorage, cardId: CardId) => store.deletePluginKv(sql, KIND, cardId);

/** What the page said about the version that runs now. null: this is the first one. undefined: kitshn does not know. */
export const linesOfVersion = (
  sql: SqlStorage,
  cardId: CardId,
  live: string | null | undefined,
): Says | null | undefined =>
  live === null ? null : versionsOf(sql, cardId).find(({ version }) => version === live)?.says;

/** What kitshn keeps of a version that goes live over `before`. */
export const saysOf = (
  before: Says | null | undefined,
  lines: readonly InputLine[],
  hidden: Omit<Says, "lines">,
): Says => ({ ...hidden, lines: linesInForce(before?.lines ?? [], lines) });

export const NOT_COMPARED =
  "Somebody who decides on this may not see the app, so the page does not compare it with the running version.";
/** `now`: with ids, and `shown`: the same lines for whoever reads them. */
export function changedLines(
  before: Says | null | undefined,
  now: Omit<Says, "lines"> & { readonly lines: readonly InputLine[] },
  shown: readonly InputLine[],
): readonly AskLine[] {
  if (before === null) return shown;
  if (before === undefined)
    return [
      line.decides("kitshn does not know what the running version had, so it cannot say what changes."),
      ...shown,
    ];
  const same = before.content === now.content;
  const unseen = now.values === null;
  const changes = [
    ...(same ? [] : [line.decides(codeChangeText(before.commit, now.commit))]),
    ...(unseen || before.values === now.values
      ? []
      : [line.decides("Values of its variables or keys change.")]),
    ...versionChanges(before.lines, now.lines, shown),
  ];
  return [
    ...(changes.some(({ kind }) => kind === "decides")
      ? []
      : [
          line.decides(
            unseen
              ? "Nothing that kitshn sees changes against the running version."
              : "Nothing changes against the running version.",
          ),
        ]),
    ...changes,
    ...(same ? [line.detail("The code and its files stay the same.")] : []),
    ...(unseen
      ? [line.decides("kitshn does not see the values of its variables, so they can change too.")]
      : []),
  ];
}
