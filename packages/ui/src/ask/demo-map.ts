// An Undo of `?demo=1`: the page says who gets in again. packages/edge/src/v3/kernel/ask-demo.test.ts holds the map before
// and after it and checks these texts against the Worker.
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
        line.change('ci loses use via ci on "Home lab"'),
        line.open("Everyone gains view via Everyone on Family"),
      ],
      undo: "history",
      access: "forever",
    },
  ],
];
export const demoMapAsks = (now: number): AskView[] => asksOf(CHANGES, now);
