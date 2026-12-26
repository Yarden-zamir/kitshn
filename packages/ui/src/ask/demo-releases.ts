// The releases of `?demo=1`: a new version of a Site says what changes. packages/edge/src/v3/kernel/ask-demo.test.ts holds
// what each one sends and checks these texts against the Worker.
import { line, type AskId } from "@kitshn/core/client";
import { asksOf, type Call } from "./demo-calls.ts";
import type { AskView } from "./model.ts";

const RELEASES: readonly Call[] = [
  [
    "ask-release-files",
    "release.deploy",
    "control",
    ["report", "Report"],
    "The new prices and their sources.",
    "release a new version of Report (report) at https://report.example.com",
    {
      headline: null,
      lines: [
        line.decides(
          "Only files change: 3 new, 5 changed, 1 gone. What the app does and who can open it stay the same.",
        ),
        line.detail("New files: assets/charts.js, prices.html, sources.html"),
        line.detail("Changed files: about.html, assets/app.js, assets/style.css, de/index.html, index.html"),
        line.detail("Files that go: old-prices.html"),
        line.detail(
          "Stays as it is: the collections notes, votes; the address report.example.com; 1 other file; where it runs, on kitshn itself",
        ),
        line.detail("Commit: 4f0c2ab91d37e6c05b8f2a7de1934c60a5b7f812"),
        line.detail("Name in its recipe: site"),
        line.detail(
          "Checksum of the files: 9c1185a5c5e9fc54612808977ee8f548b2258d31ddadef707ba19a2d6f6b1f4e",
        ),
      ],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-release-shares",
    "release.deploy",
    "control",
    ["report", "Report"],
    "So that the whole team sees the entries and the photos.",
    "release a new version of Report (report) at https://report.example.com",
    {
      headline: null,
      lines: [
        { text: "control on Report · release.deploy", kind: "detail" },
        { text: "control on Report · site.configure", kind: "detail" },
        { text: "Files: 1 changed", kind: "decides" },
        { text: "Changed files: index.html", kind: "detail" },
        {
          text: "Collection entries: whoever may open the app can now read an entry (before: whoever controls the app)",
          kind: "decides",
        },
        {
          text: "After this: Collection entries: Whoever may open the app can read an entry. Whoever may use the app can add one. Whoever added it can change one. Whoever added it can delete one.",
          kind: "detail",
        },
        {
          text: "Uploads: whoever may open the app can now read a file (before: whoever controls the app)",
          kind: "decides",
        },
        {
          text: "After this: Uploads: Whoever may open the app can read a file. Whoever may use the app can add one. Whoever controls the app can delete one.",
          kind: "detail",
        },
        {
          text: "Stays as it is: the address report.example.com; 2 other files; where it runs, on kitshn itself",
          kind: "detail",
        },
        { text: "Commit: 4f0c2ab91d37e6c05b8f2a7de1934c60a5b7f812", kind: "detail" },
        { text: "Name in its recipe: site", kind: "detail" },
        {
          text: "Checksum of the files: 9c1185a5c5e9fc54612808977ee8f548b2258d31ddadef707ba19a2d6f6b1f4e",
          kind: "detail",
        },
      ],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-release-one",
    "release.deploy",
    "control",
    ["trip-planner", "Trip planner"],
    "Everybody on the trip should see the notes.",
    'release a new version of "Trip planner" (trip-planner) at https://trip.example.com',
    {
      headline: null,
      lines: [
        line.detail('control on "Trip planner" · release.deploy'),
        line.detail('control on "Trip planner" · site.configure'),
        line.decides(
          "Collection notes: whoever may open the app can now read an entry (before: whoever controls the app)",
        ),
        line.detail(
          "After this: Collection notes: Whoever may open the app can read an entry. Whoever may use the app can add one. Whoever added it can change one. Whoever added it can delete one.",
        ),
        line.detail(
          "Stays as it is: the collections activities, addresses, albums, answers, bookings, budget, checklists, comments, contacts, days, documents, drivers, expenses, flights, guests, hotels, ideas, invites, luggage, meals, payments, places, polls, receipts, reminders, routes, tasks, tickets, votes; the address trip.example.com; all files; where it runs, on kitshn itself",
        ),
        line.detail("Commit: 4f0c2ab91d37e6c05b8f2a7de1934c60a5b7f812"),
        line.detail("Name in its recipe: site"),
        line.detail(
          "Checksum of the files: 9c1185a5c5e9fc54612808977ee8f548b2258d31ddadef707ba19a2d6f6b1f4e",
        ),
      ],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-release-open",
    "release.deploy",
    "control",
    ["guest-book", "Guest book"],
    "Fewer fake sign-ups, and the newest entries say who wrote them.",
    'release a new version of "Guest book" (guest-book) at https://guests.example.com',
    {
      headline: null,
      lines: [
        { text: 'control on "Guest book" · release.deploy', kind: "detail" },
        { text: 'control on "Guest book" · site.configure', kind: "detail" },
        { text: "use on api · site.configure", kind: "detail" },
        { text: 'control on "Guest book" · secrets.read.TURNSTILE', kind: "detail" },
        {
          text: 'Hook newsletter: it checks visitors with Turnstile: yes, with the key TURNSTILE of "Guest book" (before: no)',
          kind: "decides",
        },
        {
          text: 'After this: Hook newsletter: Whoever may use the app can make it send a POST to api at the path /subscribe. It checks visitors with Turnstile, with the key TURNSTILE of "Guest book"',
          kind: "detail",
        },
        {
          text: "Button announce: works only while claude-laptop may do it too (before: dana)",
          kind: "decides",
        },
        {
          text: "After this: Button announce: Whoever may use the app and has the access for it can run site.kv_set on api",
          kind: "detail",
        },
        {
          text: "Query latest: it now runs the SQL: \"SELECT data_json, created_by FROM rows WHERE collection = 'entries'\" (before: \"SELECT data_json FROM rows WHERE collection = 'entries'\")",
          kind: "decides",
        },
        {
          text: "After this: Query latest: Whoever may open the app can run it and read what it finds. SQL: \"SELECT data_json, created_by FROM rows WHERE collection = 'entries'\"",
          kind: "detail",
        },
        { text: "Anyone on the internet can open this app. Everyone may view it.", kind: "public" },
        {
          text: "Stays as it is: the collections entries; the address guests.example.com; all files; where it runs, on kitshn itself",
          kind: "detail",
        },
        { text: "Commit: 4f0c2ab91d37e6c05b8f2a7de1934c60a5b7f812", kind: "detail" },
        { text: "Name in its recipe: site", kind: "detail" },
        {
          text: "Checksum of the files: 9c1185a5c5e9fc54612808977ee8f548b2258d31ddadef707ba19a2d6f6b1f4e",
          kind: "detail",
        },
      ],
      undo: "call",
      access: "none",
    },
  ],
];
/** An approval of a release counts once. */
export const demoReleaseAsks = (now: number): AskView[] =>
  asksOf(RELEASES, now).map((ask) => ({ ...ask, oneUse: true }));

/** The app changes while the approver reads this one, so its answer is refused and the request ends. */
export const CHANGES_ON_TAP = "ask-changes-on-tap";

/** Requests that ended because the app changed, each only on its own page. `tapped`: the approver tried `CHANGES_ON_TAP`. */
export function demoEndedAsks(now: number, tapped: boolean): AskView[] {
  const asked = demoReleaseAsks(now).find((ask) => ask.id === "ask-release-files")!;
  const url = "https://github.com/example/report/actions/runs/1234567890";
  const ended = (id: string, state: Partial<Extract<AskView["state"], { status: "outdated" }>>): AskView => ({
    ...asked,
    id: id as AskId,
    state: { status: "outdated", by: null, newer: null, ...state },
  });
  return [
    ended("ask-changed", {}),
    ended("ask-changed-new", { newer: "ask-release-shares" as AskId }),
    ended("ask-changed-run", { run: { state: "byHand", why: null, url } }),
    ended("ask-changed-approved", { by: "dana@example.com" }),
    tapped ? ended(CHANGES_ON_TAP, {}) : { ...asked, id: CHANGES_ON_TAP as AskId },
  ];
}
