import { describe, expect, it } from "vitest";
import { jsonSchemaProblem, jsonSchemaToTs, validateJsonSchema, type JsonSchema } from "./json-schema.ts";

const nix: JsonSchema = {
  type: "object",
  properties: {
    flake: { type: "string", description: "The flake output" },
    system: { enum: ["x86_64-linux", "aarch64-linux"] },
    cores: { type: "integer" },
    args: { type: "array", items: { type: "string" } },
  },
  required: ["flake"],
  additionalProperties: false,
};

describe("the JSON Schema subset of plugin configs", () => {
  it("accepts the subset and refuses keywords it does not support", () => {
    expect(jsonSchemaProblem(nix)).toBeNull();
    expect(jsonSchemaProblem({ type: "string", pattern: "^a" })).toMatch(/keyword pattern/);
    expect(jsonSchemaProblem({ type: "object", required: ["x"] })).toMatch(/names x/);
    expect(jsonSchemaProblem({ type: "date" })).toMatch(/not one of/);
    expect(jsonSchemaProblem({ $ref: "#/x" })).toMatch(/needs a type/);
  });

  it("bounds a schema that nests too deep", () => {
    let deep: unknown = { type: "string" };
    for (let index = 0; index < 20; index++) deep = { type: "array", items: deep };
    expect(jsonSchemaProblem(deep)).toMatch(/deeper/);
  });

  it("names every field of a config that breaks the schema", () => {
    expect(validateJsonSchema(nix, { flake: ".#app", system: "aarch64-linux", args: ["a"] })).toEqual([]);
    expect(validateJsonSchema(nix, { system: "arm", cores: 1.5, args: [1], extra: true })).toEqual([
      { path: "flake", message: "is required" },
      { path: "system", message: 'must be one of "x86_64-linux", "aarch64-linux"' },
      { path: "cores", message: "must be an integer" },
      { path: "args.0", message: "must be a string" },
      { path: "extra", message: "is not a known field" },
    ]);
    expect(validateJsonSchema(nix, "x")).toEqual([{ path: "", message: "must be an object" }]);
  });

  it("writes the TypeScript type of a schema", () => {
    expect(jsonSchemaToTs(nix)).toBe(`{
  /** The flake output */
  readonly flake: string;
  readonly system?: "x86_64-linux" | "aarch64-linux";
  readonly cores?: number;
  readonly args?: ReadonlyArray<string>;
}`);
    expect(jsonSchemaToTs({ type: "object", additionalProperties: { type: "number" } })).toBe(
      "{\n  readonly [key: string]: number;\n}",
    );
  });
});
