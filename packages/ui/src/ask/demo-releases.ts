// The releases of `?demo=1`: a new version of a Site says what changes. packages/edge/src/v3/kernel/ask-demo.test.ts holds
// what each one sends and checks these texts against the Worker.
import { line } from "@kitshn/core/client";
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
        line.detail("control on Report · release.deploy"),
        line.detail("control on Report · site.configure"),
        line.decides(
          "Collection entries: whoever may open the app can now read an entry (before: whoever controls the app)",
        ),
        line.decides(
          "Uploads: whoever may open the app can now read a file (before: whoever controls the app)",
        ),
        line.decides("Files: 1 changed"),
        line.detail(
          "After this: Collection entries: Whoever may open the app can read an entry. Whoever may use the app can add one. Whoever added it can change one. Whoever added it can delete one.",
        ),
        line.detail(
          "After this: Uploads: Whoever may open the app can read a file. Whoever may use the app can add one. Whoever controls the app can delete one.",
        ),
        line.detail("Changed files: index.html"),
        line.detail(
          "Stays as it is: the address report.example.com; 2 other files; where it runs, on kitshn itself",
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
];
/** An approval of a release counts once. */
export const demoReleaseAsks = (now: number): AskView[] =>
  asksOf(RELEASES, now).map((ask) => ({ ...ask, oneUse: true }));
