import { expect, it } from "vitest";
import { decides, details, labeledLines, said, type AnyShows, type AskNames } from "./ask-inputs.ts";
import { versionChanges } from "./version-changes.ts";

const shows = {
  port: decides("Port of the machine"),
  env: decides("Variables", (names: readonly string[]) => said`${names}`),
  secrets: decides.allNames("Secrets"),
  crons: decides.line((crons: readonly string[]) => crons.map((cron) => said`Starts by itself: ${cron}`)),
  proxies: decides.line((ids: readonly string[], _input: unknown, names: AskNames) =>
    ids.length === 0 ? null : said`Calls outside APIs through: ${ids.map((id) => names.card(id))}`,
  ),
  commit: details("Commit"),
} as unknown as AnyShows;
const app = {
  port: 80,
  env: ["A", "B"],
  secrets: { KEY: "one" },
  crons: ["5 * * * *"],
  proxies: ["ai"],
  commit: "a1",
};
/** Everybody who reads it may see `ai`, and nobody may see `vault`. */
const named = { card: (id: string) => said`${id === "ai" ? "Anthropic" : id}` } as AskNames;
const ids = { card: (id: string) => said`${id}` } as AskNames;
const lines = (input: object, names = ids) => labeledLines({ shows }, input, names, true);
const changes = (more: object, before: object = app) => {
  const now = { ...app, ...more };
  return versionChanges(lines(before), lines(now), lines(now, named));
};
const first = (more: object, before?: object) =>
  changes(more, before).flatMap(({ kind, text }) => (kind === "decides" ? [text] : []));

it("puts nothing on the first screen when nothing changes, and everything in Details", () => {
  expect(first({})).toEqual([]);
  expect(changes({}).map(({ text }) => text)).toEqual(lines(app, named).map(({ text }) => text));
});
it("says which entry of a list is new and which one is gone, and keeps the whole list in Details", () => {
  const all = changes({ env: ["B", "C", "D"] });
  expect(all[0]).toEqual({ kind: "decides", text: "Variables: new C, D; gone A" });
  expect(all).toContainEqual({ kind: "detail", text: "Variables: B, C, D" });
  expect(first({ env: ["B", "A"] })).toEqual(["Variables: another order"]);
  expect(first({ env: [] })).toEqual(["Variables: gone A, B"]);
});
it("never says a value of a secret, also when only that changes", () => {
  expect(first({ secrets: { KEY: "two" } })).toEqual([]);
  const added = changes({ secrets: { KEY: "two", OTHER: "three" } });
  expect(added[0]!.text).toBe("Secrets (values hidden): new OTHER");
  expect(JSON.stringify(added)).not.toMatch(/one|two|three/);
});
it("says the value from before", () => {
  expect(first({ port: 81, commit: "b2" })).toEqual([
    "Port of the machine: 81 (before: 80)",
    "Commit: b2 (before: a1)",
  ]);
});
it("says which of several lines with the same words come and go", () => {
  expect(first({ crons: ["5 * * * *", "0 0 * * *"] })).toEqual(['New · Starts by itself: "0 0 * * *"']);
  expect(first({ crons: [] })).toEqual(['No longer · Starts by itself: "5 * * * *"']);
});
it("names what is new only as the readers may see it, and what is gone by its id", () => {
  expect(first({ proxies: ["ai", "vault"] })).toEqual(["Calls outside APIs through: new vault"]);
  expect(first({ proxies: ["ai"] }, { ...app, proxies: ["vault"] })).toEqual([
    "Calls outside APIs through: new Anthropic; gone vault",
  ]);
});
