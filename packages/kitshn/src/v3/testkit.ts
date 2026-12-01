// A fake kitshn for the client and CLI tests: a real HTTP server that records each `/op` call.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
  /** The JSON input: from the body, or from the `x-kitshn-input` header of a byte upload. */
  readonly input: unknown;
}

/** What the fake answers: a JSON op result with its status, or raw bytes for a stream op. */
export type Reply = { readonly json: unknown; readonly status?: number } | { readonly bytes: string };

export interface FakeKitshn {
  readonly url: string;
  readonly calls: Recorded[];
  close(): Promise<void>;
}

const send = (response: ServerResponse, reply: Reply) => {
  if ("bytes" in reply) {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end(reply.bytes);
    return;
  }
  response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
  response.end(JSON.stringify(reply.json));
};

export async function fakeKitshn(answer: (call: Recorded) => Reply): Promise<FakeKitshn> {
  const calls: Recorded[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://fake");
      const body = Buffer.concat(chunks);
      const header = request.headers["x-kitshn-input"];
      const json = typeof header === "string" ? header : body.toString("utf8");
      const call: Recorded = {
        path: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        body,
        input: JSON.parse(json || "null") as unknown,
      };
      calls.push(call);
      send(response, answer(call));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export const run = (data: unknown): Reply => ({ json: { ok: true, data } });
export const ask = (askId: string): Reply => ({ json: { ok: false, askId }, status: 202 });
export const refuse = (message: string, code = "refused"): Reply => ({
  json: { ok: false, error: { code, message } },
  status: 403,
});
