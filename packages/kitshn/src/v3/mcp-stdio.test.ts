import { afterEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { CliIo, LocalSignal } from "./common.ts";
import { LOCAL_TOOLS, PARSE_ERROR, SERVER_ERROR } from "./mcp-stdio.ts";
import { fakeKitshn, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

let server: FakeKitshn | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const encode = (text: string) => new TextEncoder().encode(text);

async function* chunks(...parts: string[]) {
  for (const part of parts) yield encode(part);
}

/** Answers like `handleMcp` of the Worker: a notification gets HTTP 202 with no body. */
function answer(call: Recorded): Reply {
  const message = call.input as { id?: unknown; method: string };
  if (message.id === undefined) return { json: null, status: 202 };
  if (message.method === "initialize")
    return { json: { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25" } } };
  return { json: { jsonrpc: "2.0", id: message.id, result: { tools: [] } } };
}

async function bridge(input: () => AsyncIterable<Uint8Array>, extra: Partial<CliIo> = {}) {
  server = await fakeKitshn(answer);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["mcp"], {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: "/",
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    input,
    ...extra,
  });
  return { code, out: out.map((line) => JSON.parse(line) as Record<string, unknown>), err };
}

describe("kitshn mcp", () => {
  it("forwards each line to /mcp and prints one answer per request, none for a notification", async () => {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const { code, out } = await bridge(() =>
      chunks(
        // A line split across two chunks, a CRLF line and a blank line.
        init.slice(0, 10),
        `${init.slice(10)}\n`,
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\r\n\n`,
        JSON.stringify({ jsonrpc: "2.0", id: "two", method: "tools/list" }),
      ),
    );
    expect(code).toBe(EXIT.ok);
    expect(out).toHaveLength(2);
    expect(out).toContainEqual({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } });
    // One catalog: the tools of kitshn, then the tools of this machine.
    expect(out).toContainEqual({ jsonrpc: "2.0", id: "two", result: { tools: [...LOCAL_TOOLS] } });
    expect(server?.calls.map((call) => (call.input as { method: string }).method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(server?.calls[0]?.headers["cf-access-client-id"]).toBe("id");
  });

  it("answers a line that is no JSON with -32700 and keeps going", async () => {
    const { code, out } = await bridge(() =>
      chunks("{nope\n", `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`),
    );
    expect(code).toBe(EXIT.ok);
    expect(out[0]).toMatchObject({ id: null, error: { code: PARSE_ERROR } });
    expect(out[1]).toMatchObject({ id: 2 });
  });

  it("answers a failure of kitshn with -32000 and the id of the request, and logs a failed notification on stderr", async () => {
    const fetch = async () =>
      new Response("denied", { status: 401, headers: { "content-type": "text/plain" } });
    const { code, out, err } = await bridge(
      () =>
        chunks(
          `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`,
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        ),
      { fetch },
    );
    expect(code).toBe(EXIT.ok);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: SERVER_ERROR } });
    expect(JSON.stringify(out[0])).toContain("HTTP 401");
    expect(err.join("\n")).toContain("notification failed");
  });

  it("wraps non-JSON-RPC HTTP error bodies as -32000 and answers non-object JSON messages instead of dropping them", async () => {
    const fetch = async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "null"));
      if (body === 42)
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      return new Response(JSON.stringify({ ok: false, error: { code: "refused", message: "forbidden" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    };
    const { code, out } = await bridge(
      () => chunks(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" })}\n`, "42\n"),
      { fetch },
    );
    expect(code).toBe(EXIT.ok);
    expect(out).toHaveLength(2);
    expect(out).toContainEqual(
      expect.objectContaining({
        jsonrpc: "2.0",
        id: 9,
        error: expect.objectContaining({ code: SERVER_ERROR }),
      }),
    );
    expect(out).toContainEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
  });

  it("exits 0 at a local signal while stdin stays open", async () => {
    let handler: ((name: LocalSignal) => void) | null = null;
    let release = () => {};
    async function* open() {
      yield encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      await new Promise<void>((done) => (release = done));
    }
    const running = bridge(open, {
      onSignal: (next) => {
        handler = next;
        return () => (handler = null);
      },
    });
    for (let tries = 0; handler === null && tries < 200; tries++)
      await new Promise((done) => setTimeout(done, 5));
    for (let tries = 0; (server?.calls.length ?? 0) === 0 && tries < 200; tries++)
      await new Promise((done) => setTimeout(done, 5));
    handler!("TERM");
    const { code } = await running;
    release();
    expect(code).toBe(EXIT.ok);
    expect(handler).toBeNull();
  });
});

describe("the local tools of kitshn mcp", () => {
  const call = (id: number, name: string, args: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

  it("answers a local tool through the loopback mesh of this machine, and never sends it to kitshn", async () => {
    const seen: string[] = [];
    const fetchLocal = (async (url: URL, init: RequestInit) => {
      seen.push(`${init.method ?? "GET"} ${url.href}`);
      if (url.hostname === "kitshn.localhost")
        return new Response(JSON.stringify({ routes: [{ slug: "notes" }] }));
      if (url.hostname !== "big.kitshn.localhost") return new Response("hello", { status: 200 });
      // An endless body: the tool reads 64 KiB of it and cancels the rest.
      const chunk = new TextEncoder().encode("x".repeat(16 * 1024));
      return new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.enqueue(chunk),
          cancel: () => void seen.push("canceled big"),
        }),
      );
    }) as never;
    const { out } = await bridge(
      () =>
        chunks(
          `${call(1, "local_mesh_list", {})}\n`,
          `${call(2, "local_mesh_fetch", { card: "Notes", path: "/api?x=1" })}\n`,
          `${call(3, "local_mesh_fetch", { card: "../evil", path: "/" })}\n`,
          `${call(4, "local_mesh_fetch", { card: "notes", path: "/", method: "CONNECT" })}\n`,
          `${call(5, "local_mesh_fetch", { card: "big", path: "/" })}\n`,
        ),
      {
        fetch: fetchLocal,
        env: { KITSHN_SERVER: "http://127.0.0.1:1", KITSHN_TOKEN: "id:secret", KITSHN_MESH_PORT: "5000" },
      },
    );
    expect(seen).toEqual([
      "GET http://kitshn.localhost:5000/",
      "GET http://notes.kitshn.localhost:5000/api?x=1",
      "GET http://big.kitshn.localhost:5000/",
      "canceled big",
    ]);
    expect(out).toContainEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "text", text: "HTTP 200\nhello" }] },
    });
    expect(out.find((line) => line["id"] === 3)).toMatchObject({ result: { isError: true } });
    expect(out.find((line) => line["id"] === 4)).toMatchObject({ result: { isError: true } });
    const big = out.find((line) => line["id"] === 5) as { result: { content: { text: string }[] } };
    expect(big.result.content[0]!.text).toBe(`HTTP 200\n${"x".repeat(64 * 1024)}`);
    expect(server?.calls).toEqual([]);
  });

  it("lists no local tool and sends every call to kitshn when the mesh is off", async () => {
    const { out } = await bridge(() =>
      chunks(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`),
    );
    expect(out[0]).toMatchObject({ result: { tools: [...LOCAL_TOOLS] } });
    await server?.close();
    server = await fakeKitshn(answer);
    const off = await runCli(["mcp"], {
      env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", KITSHN_MESH_PORT: "off" },
      cwd: "/",
      out: (line) => expect(JSON.parse(line)).toMatchObject({ result: { tools: [] } }),
      err: () => {},
      write: () => {},
      input: () => chunks(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`),
    });
    expect(off).toBe(EXIT.ok);
  });
});
