// Changes of the map in `?demo=1`: the page says who gets in. packages/edge/src/v3/kernel/ask-demo.test.ts holds the map before
// and after them and checks these texts against the Worker.
import { line } from "@kitshn/core/client";
import { asksOf, type Call } from "./demo-calls.ts";
import type { AskView } from "./model.ts";

const CHANGES: readonly Call[] = [
  [
    "ask-undo-move",
    "change.undo",
    "control",
    ["photos", "Holiday photos"],
    "I moved it by mistake.",
    "undo the change 412",
    {
      headline: null,
      lines: [
        line.change('Move "Holiday photos" → Family'),
        line.open('Anyone on the internet gains view on "Holiday photos".'),
        line.change('ci loses use on "Holiday photos".'),
        line.detail('Everyone can now see "Holiday photos"'),
        line.detail('ci can no longer use "Holiday photos"'),
      ],
      undo: "history",
      access: "forever",
    },
  ],
  [
    "ask-owner-move",
    "card.move",
    "control",
    ["photos", "Holiday photos"],
    "Everything of the holidays in one Room.",
    'move the card "Holiday photos" (photos) to the Room family',
    {
      headline: 'Move "Holiday photos" → Family',
      lines: [
        line.power("An owner decides, because this gives access that claude-laptop does not have."),
        line.power('alice gets control on "Holiday photos"'),
        line.change('Move "Holiday photos" → Family'),
      ],
      undo: "history",
      access: "forever",
    },
  ],
];
export const demoMapAsks = (now: number): AskView[] =>
  asksOf(CHANGES, now).map((ask) => (ask.id === "ask-owner-move" ? { ...ask, oneUse: true } : ask));
