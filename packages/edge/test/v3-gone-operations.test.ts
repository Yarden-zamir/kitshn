// An operation that left says what to do in its place, whoever calls it and in whatever way.
import { RETIRED, RETIRED_KINDS, retiredOp } from "@kitshn/core/retired-ops";
import { expect } from "vitest";
import { scenario } from "./two-approvals.ts";

const GONE = [...RETIRED.keys(), ...[...RETIRED_KINDS.keys()].map((kind) => `${kind}.configure`)];

scenario("a person, a token and MCP read what to do in place of an operation that is gone", async (f) => {
  for (const name of GONE) {
    const says = { ok: false, error: { code: "not-found", message: retiredOp(name) } };
    const input = { cardId: "trip" };
    expect(await f.own("owner", name, input), `${name} of a signed-in person`).toMatchObject(says);
    // The body of an old upload was a file.
    expect(await f.own("owner", name, input, { body: "no JSON" }), `${name} with a file`).toMatchObject(says);
    for (const who of ["owner", "bot"])
      expect(await f.op(who, name, input), `${name} of ${who}`).toMatchObject(says);
    for (const [who, signed] of [
      ["owner", true],
      ["owner", false],
      ["bot", false],
    ] as const) {
      const { error } = await f.mcp(who, name, input, signed);
      expect(error?.message, `${name} of ${who} through MCP`).toBe(retiredOp(name));
    }
  }
});
