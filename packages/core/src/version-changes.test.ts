import { expect, it } from "vitest";
import { line } from "./ask.ts";
import {
  deciding,
  decides,
  details,
  labeledLines,
  said,
  type AnyShows,
  type AskNames,
  type InputLine,
} from "./ask-inputs.ts";
import { linesInForce, versionChanges } from "./version-changes.ts";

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

it("keeps a warning on the first screen in its own kind, whether it is new, old or gone", () => {
  const open = line.open("Anyone on the internet can open this app.");
  const final = line.final("Its data goes for good.");
  for (const before of [[], [open, final]])
    expect(versionChanges(before, [open, final])).toEqual([open, final]);
  expect(versionChanges(linesInForce([], [open, final]), [])).toEqual([]);
});
it("leaves a line that was compared with the card already as it is", () => {
  const compared = (text: string, how: "same" | "change"): InputLine => ({
    ...deciding(said`${text}`),
    compared: how,
  });
  const before = linesInForce([], [compared("backup", "change")]);
  expect(before).toEqual([]);
  expect(versionChanges(before, [compared("Changes-nothing", "same"), compared("sync", "change")])).toEqual([
    line.decides("sync"),
    line.detail("Changes-nothing"),
  ]);
});
it("carries over what a version says about an input that the next ones leave out", () => {
  const cron = { text: "Starts by itself: 5", label: "Starts by itself: ", of: "crons" };
  const keeps: InputLine = { ...line.decides("The times stay the same."), of: "crons", keeps: true };
  const second = linesInForce([cron], [keeps]);
  expect(second).toEqual([cron]);
  expect(versionChanges([cron], [keeps])).toEqual([line.detail(cron.text)]);
  // Two versions later they go, and the page still knows which ones.
  expect(versionChanges(second, [{ ...line.decides("It never starts by itself."), of: "crons" }])).toEqual([
    line.decides("New · It never starts by itself."),
    line.decides("No longer · Starts by itself: 5"),
  ]);
  // Without a version that names them, nobody knows whether a time is new.
  const unknown = linesInForce([], [keeps]);
  expect(versionChanges(unknown, [{ ...line.decides(cron.text), of: "crons" }])).toEqual([
    line.decides(cron.text),
  ]);
});
