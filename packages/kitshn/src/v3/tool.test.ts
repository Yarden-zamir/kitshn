import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { CliIo } from "./common.ts";
import { OPS_REQUEST, opLine, toolArguments } from "./tool.ts";
import { fakeKitshn, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

let server: FakeKitshn | undefined;
let dir: string;
let out: string[];
let err: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-tool-"));
  out = [];
  err = [];
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const TOOLS = [
  { name: "state.read", description: "Read the map.\nMore text.", inputSchema: { type: "object" } },
  { name: "card.move", description: "Move a card.", inputSchema: { type: "object" } },
];

/** A JSON-RPC answer with the id of the request. */
const rpc = (call: Recorded, result: object): Reply => ({
  json: { jsonrpc: "2.0", id: (call.input as { id: unknown }).id, result },
});
const toolResult = (structured: object, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(structured) }],
  structuredContent: structured,
  isError,
});

async function cli(argv: readonly string[], answer: (call: Recorded) => Reply, extra: Partial<CliIo> = {}) {
  server = await fakeKitshn(answer);
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    ...extra,
  });
}

const mcpCall = () => server?.calls.find((call) => call.path === "/mcp");

describe("kitshn tool list", () => {
  it("lists each tool as <name>\\t<first line of its description> with the service token on POST /mcp", async () => {
    expect(await cli(["tool", "list"], (call) => rpc(call, { tools: TOOLS }))).toBe(EXIT.ok);
    expect(out).toEqual(["state.read\tRead the map.", "card.move\tMove a card."]);
    const call = mcpCall();
    expect(call?.input).toMatchObject({ jsonrpc: "2.0", method: "tools/list" });
    expect(call?.headers["cf-access-client-id"]).toBe("id");
    expect(call?.headers["cf-access-client-secret"]).toBe("secret");
  });

  it("prints the whole tool list as JSON with --json", async () => {
    expect(await cli(["tool", "list", "--json"], (call) => rpc(call, { tools: TOOLS }))).toBe(EXIT.ok);
    expect(JSON.parse(out.join("\n"))).toEqual(TOOLS);
  });

  it("fails on an answer that is no JSON, such as an Access login page, and names the HTTP status", async () => {
    const fetch = async () =>
      new Response("<html>login</html>", { status: 403, headers: { "content-type": "text/html" } });
    expect(await cli(["tool", "list"], () => ({ json: null }), { fetch })).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("HTTP 403");
  });

  it("does not swallow a network failure", async () => {
    const fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await cli(["tool", "list"], () => ({ json: null }), { fetch })).toBe(EXIT.failed);
    expect(err.join()).toContain("does not answer");
  });
});

describe("kitshn tool call", () => {
  it.each([["--arg", "_intent=old"], ['{"_intent":"old"}'], ["--input", "in.json"], ["--input", "-"]])(
    "rejects a second intent from %s before any request",
    async (...input) => {
      const json = '{"_intent":"old"}';
      writeFileSync(join(dir, "in.json"), json);
      const code = await cli(
        ["tool", "call", "state.read", ...input, "--intent", "new"],
        () => ({ json: null }),
        { stdin: async () => json },
      );
      expect(code).toBe(2);
      expect(err.join(" ")).toContain("--intent");
      expect(server?.calls).toEqual([]);
    },
  );
  it("preserves one embedded reason and refuses a second reason via --arg", () => {
    const input = '{"_intent":"old"}';
    expect(toolArguments(input, ["x=1"])).toEqual({ _intent: "old", x: 1 });
    expect(() => toolArguments(input, ["_intent=new"])).toThrow("--intent");
  });
  it("merges each --arg over the JSON input, adds --intent as _intent, and prints the op data", async () => {
    const code = await cli(
      [
        "tool",
        "call",
        "card.move",
        '{"cardId":"web","x":1}',
        "--arg",
        "x=5",
        "--arg",
        "pinned=true",
        "--arg",
        'tags=["a"]',
        "--arg",
        "roomId=r-home",
        "--intent",
        "tidy up",
      ],
      (call) => rpc(call, toolResult({ ok: true, data: { changeId: "c1" } })),
    );
    expect(code).toBe(EXIT.ok);
    expect(mcpCall()?.input).toMatchObject({
      method: "tools/call",
      params: {
        name: "card.move",
        arguments: { cardId: "web", x: 5, pinned: true, tags: ["a"], roomId: "r-home", _intent: "tidy up" },
      },
    });
    expect(JSON.parse(out.join("\n"))).toEqual({ changeId: "c1" });
  });

  it("reads the input from a file with --input, and prints the whole MCP result with --json", async () => {
    writeFileSync(join(dir, "in.json"), '{"cardId":"web"}');
    const result = toolResult({ ok: true, data: { id: "web" } });
    const code = await cli(["tool", "call", "state.read", "--input", "in.json", "--json"], (call) =>
      rpc(call, result),
    );
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(out.join("\n"))).toEqual(result);
    expect(mcpCall()?.input).toMatchObject({ params: { arguments: { cardId: "web" } } });
  });

  it("exits 1 with the message of a tool error", async () => {
    const code = await cli(["tool", "call", "card.move", "{}"], (call) =>
      rpc(call, toolResult({ ok: false, error: { code: "refused", message: "No Wire lets you" } }, true)),
    );
    expect(code).toBe(EXIT.failed);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("card.move: No Wire lets you (refused).");
  });

  it("exits 3 with the approval link when the tool call waits for an Ask", async () => {
    const code = await cli(["tool", "call", "card.move", "{}"], (call) =>
      rpc(
        call,
        toolResult({
          ok: false,
          askId: "a1",
          requestRecovery: "unavailable",
          state: "pending",
          askUrl: "https://kitshn.example.com/ask/a1",
        }),
      ),
    );
    expect(code).toBe(EXIT.asked);
    expect(err[0]?.split("\n")[0]).toContain("Approve it here: https://kitshn.example.com/ask/a1");
    expect(err.join("\n")).toContain("Save the Ask link");
    expect(err.at(-1)).toBe("Waits for approval. Nothing ran yet.");
  });

  describe("of a command that its approval starts", () => {
    const call = ["tool", "call", "exec.run", '{"cardId":"box","argv":["x"],"detach":true}'];
    const answers = (several: boolean) => (request: Recorded) =>
      request.path === "/op/ask.read"
        ? run({
            askId: "a1",
            op: "exec.run",
            state: "approved",
            job: "Job j7 started.",
            used: true,
            nextAction: { kind: "followJob", cardId: "box", jobId: "j7" },
          })
        : rpc(
            request,
            toolResult({
              ok: false,
              askId: "a1",
              askUrl: "https://kitshn.example.com/ask/a1",
              ...(several ? { identityRequest: true, startsItself: true } : {}),
            }),
          );

    it.each([false, true])("never says to send it again (several people: %s)", async (several) => {
      expect(await cli(call, answers(several))).toBe(EXIT.asked);
      expect(err.join("\n")).toContain("Do not send it again");
      expect(err.join("\n")).not.toContain("Run the same command again");
    });

    it.each([false, true])("prints the Job after a wait (several people: %s)", async (several) => {
      const data = { kind: "started", jobId: "j7" };
      expect(await cli([...call, "--wait-for-approval"], answers(several)), err.join("\n")).toBe(EXIT.ok);
      expect(JSON.parse(out.join("\n"))).toEqual(data);
      expect(server!.calls.filter(({ path }) => path === "/mcp")).toHaveLength(1);
      out = [];
      expect(await cli([...call, "--wait-for-approval", "--json"], answers(several))).toBe(EXIT.ok);
      expect(JSON.parse(out.join("\n"))).toEqual(toolResult({ ok: true, data }));
    });
  });

  it("exits 1 with the message of a JSON-RPC error, such as an unknown tool", async () => {
    const code = await cli(["tool", "call", "nope"], (call) => ({
      json: {
        jsonrpc: "2.0",
        id: (call.input as { id: unknown }).id,
        error: { code: -32602, message: "Unknown tool nope" },
      },
    }));
    expect(code).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("Unknown tool nope");
  });

  it("refuses bad input before any call", async () => {
    expect(await cli(["tool", "call", "x", "{nope"], () => ({ json: null }))).toBe(EXIT.usage);
    expect(await cli(["tool", "call", "x", "[1]"], () => ({ json: null }))).toBe(EXIT.usage);
    expect(await cli(["tool", "call", "x", "--arg", "novalue"], () => ({ json: null }))).toBe(EXIT.usage);
    expect(await cli(["tool", "call"], () => ({ json: null }))).toBe(EXIT.usage);
    expect(await cli(["tool", "nope"], () => ({ json: null }))).toBe(EXIT.usage);
    expect(server?.calls).toEqual([]);
  });

  it("parses --arg values as JSON literals, else keeps the text", () => {
    expect(toolArguments(undefined, ["n=3", "b=false", "s=hello", 'q="3"', "e=", "kv=a=b"])).toEqual({
      n: 3,
      b: false,
      s: "hello",
      q: "3",
      e: "",
      kv: "a=b",
    });
  });
});

it("lists an op that takes a file with the command that sends it (#801)", () => {
  expect(OPS_REQUEST).toMatchObject({
    method: "tools/list",
    params: { _meta: { "kitshn.com/raw-body": true } },
  });
  expect(opLine({ name: "card.move" })).toBe("card.move");
  expect(opLine({ name: "state.read", _meta: { "kitshn.com/passive": 1 } })).toBe("state.read");
  expect(opLine({ name: "site.upload_add", _meta: { "kitshn.com/raw-body": true } })).toBe(
    "site.upload_add\tkitshn op site.upload_add --body <file>",
  );
});
