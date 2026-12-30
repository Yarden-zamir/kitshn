// `access/through-view`: a check inside a handler asks about the person alone, unless it uses `acting.ts`. So nothing takes
// the rule of core directly, except the gate, which asks the view by itself.
import { readdirSync, readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";

const OF_THE_GATE = {
  "kernel/acting.ts": "is the one that asks both",
  "kernel/through-view.ts": "asks the view, and then says who of the two lacks it",
  "kernel/op.ts": "holds the gate, which calls `checkView` for what a call needs",
  "kernel/share.ts": "says for the gate whether a share may be made",
  "kernel/operation-requests.ts": "looks at each person of a request, and at the view with `viewStillMay`",
  "kernel/quiet-ways.ts": "offers its person a share for the view, which only the person makes",
  "kernel/asks.ts": "looks at who reads and answers a request",
  "demo/seed.ts": "fills a demo, where nobody calls",
};

it("asks the view too wherever a handler looks at a right", () => {
  const root = new URL("../", import.meta.url);
  const direct = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))
    .filter((path) =>
      [
        ...readFileSync(new URL(path, root), "utf8").matchAll(/import \{([^}]*)\} from "@kitshn\/core";/g),
      ].some(([, names]) => /\bevaluateRule\b/.test(names!)),
    );
  expect(direct.toSorted()).toEqual(Object.keys(OF_THE_GATE).toSorted());
});
