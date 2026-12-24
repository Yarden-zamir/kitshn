// What the page of a deploy said about each version that went live, so the next page can say what changes. It stands
// beside the app and not in its card, because whoever sees a card does not see the names of its secrets.
import {
  codeChangeText,
  line,
  versionChanges,
  type AskLine,
  type CardId,
  type VersionLine,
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
  }),
);
/** `content`: a keyed hash of the code and files, which no line shows. */
const Says = Schema.Struct({
  lines: Lines,
  content: Schema.String,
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
  live: string | null,
): Says | null | undefined =>
  live === null ? null : versionsOf(sql, cardId).find(({ version }) => version === live)?.says;

/** `shown`: the lines of `now` for whoever reads them. */
export function changedLines(
  before: Says | null | undefined,
  now: Says,
  shown: readonly (AskLine & VersionLine)[],
): readonly AskLine[] {
  if (before === null) return shown;
  if (before === undefined)
    return [
      line.decides("kitshn does not know what the running version had, so it cannot say what changes."),
      ...shown,
    ];
  const changes = versionChanges(before.lines, now.lines, shown);
  const same = before.content === now.content;
  return [
    ...(same && !changes.some(({ kind }) => kind === "decides")
      ? [line.decides("Nothing changes against the running version.")]
      : []),
    ...(same ? [] : [line.decides(codeChangeText(before.commit, now.commit))]),
    ...changes,
    ...(same ? [line.detail("The code and its files stay the same.")] : []),
  ];
}
