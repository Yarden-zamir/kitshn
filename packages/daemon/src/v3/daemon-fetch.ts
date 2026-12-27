// The CLI side of `forward` (socket.ts): a `fetch` that sends each request to kitshn through the daemon on the plugin
// socket, for a user that cannot read machine.json, such as an agent user in the group of the socket. The daemon checks
// the attestation and adds the machine's Access service token, so this process never holds the machine secrets.
// It loads no `effect`, so the CLI starts fast.
import { CLIENT_HEADER, LOCAL_ROUTE_HEADER, isRecord } from "@kitshn/core/client";
import type { Fetch } from "kitshn/v3";
import type { AttestSource } from "kitshn/attest-source";
import { CliError, RefusedError } from "kitshn/cli-error";
import { once } from "node:events";
import { connect } from "node:net";

/** One `forward-data` line carries at most this many body bytes (`FORWARD_CHUNK_BYTES` of socket.ts). */
const CHUNK_BYTES = 256 * 1024;

/** Statuses whose `Response` takes no body. */
const NO_BODY: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * A `fetch` of `POST` requests to `server`, sent by the daemon on `socket` as the subject of `attest`, read again for
 * each. `local`: this daemon passes `LOCAL_ROUTE_HEADER` on. One before protocol 4.20 refuses a call that has it.
 */
export function daemonFetch(socket: string, server: string, attest: AttestSource, local = false): Fetch {
  const origin = new URL(server).origin;
  return async (url, init) => {
    if (url.origin !== origin)
      throw new CliError(`the daemon on ${socket} sends requests only to ${origin}, not to ${url.origin}.`);
    const method = init.method ?? "GET";
    if (method !== "POST") throw new CliError(`the daemon on ${socket} forwards only POST, not ${method}.`);
    const headers = Object.fromEntries(new Headers(init.headers));
    if (!local) delete headers[LOCAL_ROUTE_HEADER];
    // The daemon says it itself. An older one refuses a call with a header that it does not know.
    delete headers[CLIENT_HEADER.toLowerCase()];
    if (init.signal?.aborted) throw new DOMException("The call was aborted.", "AbortError");
    const body = init.body === undefined || init.body === null ? null : new Response(init.body).body;
    const reader = body?.getReader();
    const client = connect(socket);
    /** Aborts when the call ends, so a wait for `drain` and the abort listener never outlive it. */
    const ended = new AbortController();
    let done = false;
    const write = async (message: object) => {
      if (done || client.destroyed) return;
      if (!client.write(`${JSON.stringify(message)}\n`))
        await once(client, "drain", { signal: ended.signal });
    };
    return new Promise<Response>((resolve, reject) => {
      let answer: ReadableStreamDefaultController<Uint8Array> | null = null;
      const finish = () => {
        done = true;
        ended.abort();
        void reader?.cancel().catch(() => {});
      };
      const fail = (error: Error) => {
        if (done) return;
        finish();
        client.destroy();
        if (answer === null) reject(error);
        else answer.error(error);
      };
      const handle = (message: unknown) => {
        const type = isRecord(message) ? message["type"] : undefined;
        if (!isRecord(message))
          return fail(new CliError(`the daemon on ${socket} answered with no message.`));
        if (type === "forward-head" && answer === null && typeof message["status"] === "number") {
          const contentType = message["contentType"];
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => void (answer = controller),
            cancel: () => fail(new CliError("the answer was cancelled.")),
          });
          try {
            resolve(
              new Response(NO_BODY.has(message["status"]) ? null : stream, {
                status: message["status"],
                headers: typeof contentType === "string" ? { "content-type": contentType } : {},
              }),
            );
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
          }
          return;
        }
        if (type === "forward-data" && answer !== null && typeof message["data"] === "string") {
          answer.enqueue(new Uint8Array(Buffer.from(message["data"], "base64")));
          return;
        }
        if (type === "forward-end" && (message["error"] === null || typeof message["error"] === "string")) {
          const error = message["error"];
          if (error !== null)
            return fail(
              new (message["refused"] === true ? RefusedError : CliError)(
                answer === null
                  ? `the daemon on ${socket} refused the request: ${error}`
                  : `the answer of kitshn broke off: ${error}`,
              ),
            );
          if (answer === null)
            return fail(new CliError(`the daemon on ${socket} ended the answer with no status.`));
          finish();
          answer.close();
          client.end();
          return;
        }
        fail(
          new CliError(
            `the daemon on ${socket} answered with ${String(type)}, which this CLI does not know.`,
          ),
        );
      };
      init.signal?.addEventListener(
        "abort",
        () => fail(new DOMException("The call was aborted.", "AbortError")),
        { once: true, signal: ended.signal },
      );
      let buffer = "";
      client.setEncoding("utf8");
      client.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while (!done && (newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            return fail(new CliError(`the daemon on ${socket} answered with no JSON.`));
          }
          handle(message);
        }
      });
      client.on("error", (error) =>
        fail(new CliError(`the daemon on ${socket} cannot be reached: ${error.message}`)),
      );
      client.on("close", () =>
        fail(new CliError(`the daemon on ${socket} closed the connection before the answer ended.`)),
      );
      client.on("connect", () => {
        void (async () => {
          await write({
            type: "forward",
            attest: attest(),
            path: url.pathname + url.search,
            headers,
          });
          for (
            let read = await reader?.read();
            !done && read !== undefined && !read.done;
            read = await reader?.read()
          )
            for (let start = 0; !done && start < read.value.byteLength; start += CHUNK_BYTES) {
              const piece = read.value.subarray(start, start + CHUNK_BYTES);
              await write({ type: "forward-data", data: Buffer.from(piece).toString("base64") });
            }
          await write({ type: "forward-end" });
        })().catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))));
      });
    });
  };
}
