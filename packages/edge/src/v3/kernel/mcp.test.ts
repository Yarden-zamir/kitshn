import { world, wire, T0 } from "../reconcile/testkit.ts";
import { type MemberId, eventOpNames, eventOps, kernelOps, opNames, type AskId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { INTENT_MAX_CHARS } from "@kitshn/core";
import {
  MCP_PASSKEY_MESSAGE,
  composeTools,
  execTools,
  statsTools,
  handleMcp,
  kernelTools,
  mcpTools,
  discoveryScope,
  type McpAskHint,
  type McpRun,
} from "./mcp.ts";
import type { AnyOpResult } from "./op.ts";

/** A run that records each call and answers with `result`. */
function fakeRun(result: AnyOpResult) {
  const calls: { name: string; input: unknown; hint: McpAskHint }[] = [];
  const run: McpRun = {
    call: async (name, input, hint) => {
      calls.push({ name, input, hint });
      return { result, events: [] };
    },
    askUrl: (askId) => `https://kit.example.com/ask/${askId}`,
  };
  return { calls, run };
}

const callTool = (run: McpRun, name: string, args: unknown) =>
  handleMcp(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    kernelTools,
    run,
  );

it("partitions completion by caller, map snapshot and Wire expiry", () => {
  const input = [wire("temporary", { card: "site" }, "alice", { endsAt: T0 + 100 })];
  const graph = world(input);
  const alice = "alice" as MemberId;
  const scope = discoveryScope(graph, alice, T0);
  expect(discoveryScope(graph, alice, T0 + 99)).toBe(scope);
  expect(discoveryScope(graph, "bob" as MemberId, T0)).not.toBe(scope);
  expect(discoveryScope(world(input), alice, T0)).not.toBe(scope);
  expect(discoveryScope(graph, alice, T0 + 100)).not.toBe(scope);
});
describe("kernel tools", () => {
  it("describe every kernel op and mark reads and writes from the op definition", () => {
    expect(kernelTools.map((tool) => tool.name)).toEqual(opNames);
    for (const tool of kernelTools) {
      const read = kernelOps[tool.name as keyof typeof kernelOps].read !== undefined;
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.annotations).toEqual({ readOnlyHint: read, destructiveHint: !read });
      // A write can make an Ask, so it offers the Ask arguments; a read does not.
      const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect("_intent" in properties).toBe(!read);
    }
    expect(kernelTools.find((tool) => tool.name === "ask.read")?.annotations.readOnlyHint).toBe(true);
  });
});

describe("stats tools", () => {
  it("offer compose.stats and place.stats as reads, which ask only with a reason", () => {
    expect(statsTools.map((tool) => tool.name)).toEqual(["compose.stats", "place.stats"]);
    for (const tool of statsTools) {
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      const given = Object.keys((tool.inputSchema as { properties: object }).properties);
      expect(given).toContain("_intent");
      expect(given).not.toContain("_requestId");
    }
  });
});

describe("exec tools", () => {
  it("offer the exec ops that need no Session, as static tools beside the kernel ops", () => {
    expect(execTools.map((tool) => tool.name)).toEqual([
      "exec.run",
      "exec.ssh_key",
      "action.run",
      "jobs.list",
      "jobs.get",
      "jobs.output",
      "jobs.stop",
      "place.update",
    ]);
    expect(mcpTools(null).map((tool) => tool.name)).toEqual([
      ...opNames,
      ...execTools.map((tool) => tool.name),
      ...statsTools.map((tool) => tool.name),
      ...eventOpNames.filter((name) => !("machineOnly" in eventOps[name])),
      "compose.restart",
      "compose.rollback",
    ]);
    const properties = (tool: string) => {
      const schema = execTools.find((each) => each.name === tool)?.inputSchema as
        { properties?: Record<string, unknown> } | undefined;
      return Object.keys(schema?.properties ?? {});
    };
    expect(properties("action.run")).toEqual(
      expect.arrayContaining(["cardId", "action", "params", "_intent"]),
    );
    // It keeps no receipt, and asks only with a reason.
    expect(properties("jobs.list")).toEqual(["cardId", "_intent"]);
  });
});

describe("compose tools", () => {
  it("offer restart and rollback with their input fields and the Ask arguments", () => {
    const properties = (tool: string) => {
      const schema = composeTools.find((each) => each.name === tool)?.inputSchema as
        { properties?: object } | undefined;
      return Object.keys(schema?.properties ?? {});
    };
    expect(properties("compose.rollback")).toEqual(
      expect.arrayContaining(["cardId", "releaseTag", "env", "_intent"]),
    );
    expect(properties("compose.restart")).toEqual(expect.arrayContaining(["cardId", "service"]));
    for (const tool of composeTools) expect(tool.annotations.readOnlyHint).toBe(false);
  });
});

describe("tools/call", () => {
  it("answers an Ask with its link, the pending state and what to do next, and no error", async () => {
    const { run } = fakeRun({ ok: false, askId: "a1" as AskId });
    const reply = (await callTool(run, "card.move", { cardId: "c", toRoomId: "r" })) as {
      result: { isError: boolean; structuredContent: Record<string, unknown> };
    };
    expect(reply.result.isError).toBe(false);
    expect(reply.result.structuredContent).toEqual({
      ok: false,
      askId: "a1",
      state: "pending",
      askUrl: "https://kit.example.com/ask/a1",
      message: expect.stringContaining("follow its next instruction. Never retry an unconfirmed Job."),
    });
  });

  it("strips _intent from the op input and passes it as the Ask hint", async () => {
    const { calls, run } = fakeRun({ ok: true, data: {} });
    await callTool(run, "card.move", { cardId: "c", toRoomId: "r", _intent: "  ship it  " });
    expect(calls).toEqual([
      {
        name: "card.move",
        input: { cardId: "c", toRoomId: "r" },
        hint: { intent: "ship it" },
      },
    ]);
    await callTool(run, "card.move", { cardId: "c", toRoomId: "r" });
    expect(calls[1]?.hint).toEqual({ intent: null });
  });

  it("speaks of no window, and takes the one of an older agent without a word of refusal", async () => {
    expect(JSON.stringify(mcpTools(null))).not.toMatch(/_duration|"15m"/);
    for (const _duration of ["1h", "2d", 5]) {
      const { calls, run } = fakeRun({ ok: false, askId: "a1" as AskId });
      const say = async (args: object) =>
        (
          (await callTool(run, "card.move", { cardId: "c", toRoomId: "r", ...args })) as {
            result: { isError: boolean; structuredContent: { message: string } };
          }
        ).result;
      const { isError, structuredContent } = await say({ _duration });
      expect([isError, calls[0]]).toEqual([
        false,
        { name: "card.move", input: { cardId: "c", toRoomId: "r" }, hint: { intent: null } },
      ]);
      expect(structuredContent.message).toContain("an approval is for this one call or for good");
      expect((await say({})).structuredContent.message).not.toContain("for good");
    }
  });

  it.each([
    ["an intent that is no text", { _intent: 5 }],
    ["an intent that is too long", { _intent: "x".repeat(INTENT_MAX_CHARS + 1) }],
  ])("refuses %s as a tool error and runs no op", async (_, args) => {
    const { calls, run } = fakeRun({ ok: true, data: {} });
    const reply = (await callTool(run, "card.move", { cardId: "c", toRoomId: "r", ...args })) as {
      result: { isError: boolean; structuredContent: { error: { code: string } } };
    };
    expect(reply.result.isError).toBe(true);
    expect(reply.result.structuredContent.error.code).toBe("invalid");
    expect(calls).toHaveLength(0);
  });

  it("replaces the /op/passkey retry hint, which MCP cannot follow", async () => {
    const { run } = fakeRun({
      ok: false,
      error: { code: "passkey", message: "This op needs a passkey: retry on /op/passkey/card.move." },
    });
    const reply = (await callTool(run, "card.move", { cardId: "c", toRoomId: "r" })) as {
      result: { isError: boolean; structuredContent: { error: { code: string; message: string } } };
    };
    expect(reply.result.isError).toBe(true);
    expect(reply.result.structuredContent.error).toEqual({ code: "passkey", message: MCP_PASSKEY_MESSAGE });
  });
});
