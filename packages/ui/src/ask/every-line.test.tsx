// The Worker states what a request does in lines. Whatever the operation and the kind of the line, its page says it.
import { LINE_KINDS, OPERATION_LEVELS, type RequestView } from "@kitshn/core";
import { cleanup, render } from "@testing-library/react";
import { expect, it } from "vitest";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { asksOf } from "./demo-calls.ts";
import { RequestPrompt } from "./RequestPrompt.tsx";

const ops = Object.keys(OPERATION_LEVELS);
const kinds = [...LINE_KINDS, "of a later version"];
const command = { argv: ["make", "it"], facts: [], variables: [], input: "none" } as const;
const things = (["now", "runs"] as const).map((group) => ({
  kind: "command",
  name: `make ${group}`,
  short: "Each tag",
  group,
}));
/** Two lines of each kind, because a block can stop after its first one. With `rows`, a thing holds the second one. */
const linesOf = (rows: boolean) =>
  kinds.flatMap((kind, at) => [
    { text: `Alone, ${kind}.`, kind },
    { text: `Together, ${kind}.`, kind, ...(rows ? { of: at % things.length } : {}) },
  ]);
const pages = [
  ["a sentence", { headline: "Does it" }, {}],
  ["no sentence", {}, {}],
  ["a command", {}, { command }],
  ["a service", {}, { command: { ...command, service: true } }],
  ["a query", {}, { command: { ...command, query: true } }],
  ["rows", { things }, {}],
  ["rows of what happens now", { things: [things[0], { ...things[0], name: "make more" }] }, {}],
  ["rows and a command", { things }, { command }],
] as const;

it.each(pages)("the page for several approvers says each line: %s", (_, more, request) => {
  const lines = linesOf("things" in more);
  for (const op of ops) {
    const decision = { headline: null, lines, undo: "nothing", access: "none", ...more };
    const { container } = render(
      <RequestPrompt
        request={
          {
            id: "one",
            installation: "home",
            caller: "builder",
            originDevice: null,
            op,
            target: "Blog",
            text: "do it",
            effects: lines.map(({ text }) => text),
            expiresAt: Date.now() + 60_000,
            state: "pending",
            rows: [],
            decision,
            ...request,
          } as unknown as RequestView
        }
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
    const said = container.textContent!;
    expect([op, lines.filter(({ text }) => !said.includes(text))]).toEqual([op, []]);
    cleanup();
  }
});

it.each([
  ["a list", {}],
  ["rows", { things }],
])("the page for one approver says each line: %s", (_, more) => {
  const lines = linesOf("things" in more);
  for (const op of ops) {
    const decision = { headline: "Does it", lines, undo: "nothing", access: "none", ...more };
    const [ask] = asksOf(
      [["ask", op, "control", ["blog", "Blog"], null, "do it", decision as never]],
      Date.now(),
    );
    const { container } = render(
      <ApprovalCard
        ask={ask!}
        position={0}
        total={1}
        now={Date.now()}
        busy={false}
        onAnswer={() => {}}
        onRevoke={() => {}}
        onGo={() => {}}
      />,
    );
    const said = container.textContent!;
    expect([op, lines.filter(({ text }) => !said.includes(text))]).toEqual([op, []]);
    cleanup();
  }
});
