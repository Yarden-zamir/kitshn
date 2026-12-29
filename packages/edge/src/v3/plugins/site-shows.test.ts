import { noDayLimit, said, type AskNames } from "@kitshn/core";
import { MACHINE_VISITORS, type ActiveConfig } from "@kitshn/core/active-site";
import { expect, it } from "vitest";
import { siteFeatures } from "./site-shows.ts";

/** What `site.configure` says on the first screen when it sends `uploads` to an app that has `before`. */
const first = (uploads: ActiveConfig["uploads"], before?: ActiveConfig["uploads"]) => {
  const active = (each: ActiveConfig["uploads"]) => (each === undefined ? {} : { uploads: each });
  const names = {
    card: (id: string) => said`${id}`,
    features: () => active(before),
    caller: () => "alice",
    open: () => false,
    uses: () => false,
    starts: () => [],
  } as unknown as AskNames;
  return siteFeatures
    .lines(active(uploads), { cardId: "site" } as never, names)
    .flatMap(({ kind, text }) => (kind === "detail" ? [] : [text]));
};
const KEEPS = "keep the place where they were taken, and whoever may open the app can read it";
const LOSES = "lose the place where they were taken";

it("says on the first screen that visitors' photos keep their place, and who can read it", () => {
  const removes = { enabled: true };
  const keeps = { enabled: true, keepLocation: true };
  expect(first(keeps)).toEqual([expect.stringContaining(`Photos and videos of visitors ${KEEPS}.`)]);
  expect(first(keeps, removes)).toEqual([
    `Uploads: photos and videos of visitors now ${KEEPS} (before: ${LOSES})`,
  ]);
  expect(first(removes, keeps)).toEqual([
    `Uploads: photos and videos of visitors now ${LOSES} (before: ${KEEPS})`,
  ]);
  // kitshn removes the place unless the app says otherwise.
  expect(first({ ...removes, keepLocation: false }, removes)).toEqual([
    "Changes nothing: the features of the app stay as they are.",
  ]);
  for (const uploads of [undefined, removes, { enabled: false, keepLocation: true }])
    expect(first(uploads).join()).not.toMatch(/place/);
});

it("says what a preview leaves out, by the names that the reader sees", () => {
  const leftOut = {
    "button:send": { cardId: "mailer", op: "action.run" },
    "hook:contact": { cardId: "hidden", op: "site.hook" },
  };
  const names = (before: object) =>
    ({
      features: () => before,
      caller: () => "alice",
      open: () => false,
      card: (id: string) => (id === "hidden" ? said`a card that you do not see` : said`${id}`),
    }) as unknown as AskNames;
  const shows = (before: object) =>
    siteFeatures
      .lines({ state: true, leftOut } as never, { cardId: "site" } as never, names(before))
      .flatMap(({ kind, text }) => (kind === "detail" ? [] : [text]));
  expect(shows({ state: true })).toEqual([
    "Left out in previews: the button send (starts an Action of mailer), the hook contact (calls a card that you do not see)",
  ]);
  expect(shows({ state: true, leftOut }).join()).not.toContain("Left out");
});

it("says which contact strangers read, and that they read none any more", () => {
  const shows = (contact?: string, before?: string) => {
    const active = (each?: string) => ({ state: true, ...(each === undefined ? {} : { contact: each }) });
    const names = {
      features: () => active(before),
      caller: () => "alice",
      open: () => false,
    } as unknown as AskNames;
    return siteFeatures
      .lines(active(contact), { cardId: "site" } as never, names)
      .flatMap(({ kind, text }) => (kind === "detail" ? [] : [text]));
  };
  expect(shows("ask@example.com")).toEqual([
    "Strangers read this contact when sign-in is closed: ask@example.com",
  ]);
  expect(shows(undefined, "ask@example.com")).toEqual(["Strangers read no contact when sign-in is closed."]);
  expect(shows("ask@example.com", "ask@example.com")).toEqual([
    "Changes nothing: the features of the app stay as they are.",
  ]);
});

it("says what limits all uploads together, and that nothing does", () => {
  const limited = { enabled: true, maxTotalBytes: 5_000_000_000 };
  expect(first({ enabled: true }, limited)).toEqual(["Uploads: all files at most: no limit (before: 5 GB)"]);
  expect(first(limited, { enabled: true })).toEqual(["Uploads: all files at most: 5 GB (before: no limit)"]);
});

it("says what the machine of a Site may do as its visitors, once and only where a machine runs it", () => {
  const says = (active: ActiveConfig, before: ActiveConfig, onMachine: boolean) =>
    siteFeatures
      .lines(
        active,
        { cardId: "site" } as never,
        {
          card: (id: string) => said`${id}`,
          member: (id: string) => said`${id}`,
          features: () => before,
          caller: () => "alice",
          open: () => false,
          uses: () => false,
          onMachine: () => onMachine,
        } as unknown as AskNames,
      )
      .some(({ kind, text }) => kind !== "detail" && text === MACHINE_VISITORS);
  const ops = { ops: { go: { op: "actions.run", input: {} } } } as unknown as ActiveConfig;
  expect(says(ops, {}, true)).toBe(true);
  expect(says(ops, {}, false)).toBe(false);
  expect(says(ops, ops, true)).toBe(false);
  for (const nothing of [{ state: true }, { hooks: {} }, { notify: { enabled: false, recipients: [] } }])
    expect(says(nothing, {}, true)).toBe(false);
  expect(says({ notify: { enabled: true, recipients: [] } }, { hooks: {} }, true)).toBe(true);
});

it("says how much visitors can write: when it changes, and when the Site starts to store something", () => {
  const says = (active: ActiveConfig, before: ActiveConfig, strangers = true) =>
    siteFeatures
      .lines(
        active,
        { cardId: "site" } as never,
        {
          features: () => before,
          caller: () => "alice",
          open: () => false,
          uses: () => strangers,
          onMachine: () => false,
        } as unknown as AskNames,
      )
      .flatMap(({ kind, text }) => (kind !== "detail" && text.includes("visitor") ? [text] : []));
  const usual = "One visitor: 30 writes a minute and 200 a day. All visitors together: 2,000 a day.";
  const state = { state: true };
  expect(says(state, {})).toEqual([usual]);
  expect(says(state, {}, false)).toEqual([]);
  expect(says({ ...state, kv: true }, state)).toEqual([]);
  // A default that the recipe writes down is no change.
  expect(says({ ...state, visitorLimits: { perDay: 2_000 } }, state)).toEqual([]);
  expect(says({ ...state, visitorLimits: { perMinute: 60 } }, state)).toEqual([
    `One visitor: 60 writes a minute and 200 a day. All visitors together: 2,000 a day. Before: ${usual}`,
  ]);
  expect(says({ ...state, visitorLimits: { perDay: false } }, state)).toEqual([
    `One visitor: 30 writes a minute and 200 a day. All visitors together: unlimited a day. ${noDayLimit.text} Before: ${usual}`,
  ]);
});
