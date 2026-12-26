import { kernelOps, opNames } from "@kitshn/core";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { operationText } from "./operation.ts";

/** The input schema as `/mcp` answers it. */
function toolOf(name: (typeof opNames)[number]) {
  const { schema, definitions } = Schema.toJsonSchemaDocument(kernelOps[name].input);
  return { name, inputSchema: { type: "object", ...schema, $defs: definitions } };
}
const example = (text: string) => JSON.parse(/ '(\{.*\})'/.exec(text)![1]!) as Record<string, unknown>;

describe("kitshn ops <name>", () => {
  it("lists the input, what is required first, and an example to change", () => {
    const text = operationText(
      {
        name: "place.note",
        description: "Write a note.",
        inputSchema: {
          type: "object",
          properties: {
            tags: { type: "array", items: { type: "string" } },
            level: { enum: ["view", "use"], description: "Who reads it." },
            cardId: { $ref: "#/$defs/CardId" },
            until: { anyOf: [{ type: "integer" }, { type: "null" }] },
            never: { not: {} },
            _intent: { type: "string" },
          },
          required: ["cardId", "level", "until"],
          $defs: { CardId: { type: "string" } },
        },
      },
      true,
    );
    expect(text.split("\n")).toEqual([
      "place.note",
      "Write a note.",
      "",
      "Input:",
      "  level   view or use  Who reads it.",
      "  cardId  text",
      "  until   whole number or null",
      "  tags    list of text (optional)",
      "",
      "Example:",
      `  kitshn op place.note '{"level":"view","cardId":"<cardId>","until":null}' --body <file>`,
    ]);
  });

  it("gives each form of an input that has several", () => {
    const text = operationText(toolOf("wire.set"), false);
    expect(text).toContain("Input, form 2 of 2:");
    expect(text).toContain("level         view or use or control");
    expect(example(text)).toMatchObject({ wireId: null, targetKind: "room", level: "view" });
  });

  it("ends for a schema that names itself", () => {
    const node = { type: "object", properties: { child: { $ref: "#/$defs/Node" } }, required: ["child"] };
    expect(operationText({ name: "a.b", inputSchema: { ...node, $defs: { Node: node } } }, false)).toContain(
      "kitshn op a.b",
    );
  });

  it.each(opNames)("shows the input of %s, with every required field in the example", (name) => {
    const tool = toolOf(name);
    const text = operationText(tool, false);
    const { required = [] } = tool.inputSchema as { required?: string[] };
    if (required.length > 0) expect(Object.keys(example(text)).sort()).toEqual([...required].sort());
    expect(text).toContain(`kitshn op ${name}`);
    expect(text).not.toContain("undefined");
  });
});
