// The most that one call may bring, on each way to the map. Nothing reads past it.
import { beforeEach, expect, it } from "vitest";
import {
  MAX_CALL_BYTES,
  MAX_JOIN_BYTES,
  MAX_PUBLIC_CALL_BYTES,
  MAX_SMALL_BODY_BYTES,
} from "@kitshn/core/client";
import worker from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { dev, v3Env } from "./worker.ts";

beforeEach(() => stubAccessCerts());

const KIB = 1024;
/** JSON of `bytes` or a little more with no Content-Length, and how much of it somebody took. */
function json(bytes: number) {
  const state = { read: 0 };
  const part = new TextEncoder().encode("a".repeat(Math.min(256 * KIB, bytes)));
  let left = Math.ceil(bytes / part.byteLength);
  let open = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!open) {
        open = true;
        return controller.enqueue(new TextEncoder().encode('{"cardId":"none","pad":"'));
      }
      if (left-- > 0) {
        state.read += part.byteLength;
        return controller.enqueue(part.slice());
      }
      controller.enqueue(new TextEncoder().encode('"}'));
      controller.close();
    },
  });
  return { state, body };
}
const init = (body: ReadableStream) =>
  ({ method: "POST", body, duplex: "half", headers: { "content-type": "application/json" } }) as RequestInit;
const stranger = (path: string, body: ReadableStream) =>
  worker.fetch(new Request("https://kit.example.com" + path, init(body)), v3Env);
/** What waits between two streams, beside what somebody took. */
const ON_ITS_WAY = 1024 * KIB;

for (const [path, max, send] of [
  ["/join/exchange", MAX_JOIN_BYTES, stranger],
  ["/join/device", MAX_JOIN_BYTES, stranger],
  ["/public/op/site.rows_mutate", MAX_PUBLIC_CALL_BYTES, stranger],
  ["/op/card.get", MAX_CALL_BYTES, (path: string, body: ReadableStream) => dev(path, init(body))],
  ["/mcp", MAX_CALL_BYTES, (path: string, body: ReadableStream) => dev(path, init(body))],
] as const)
  it(`${path} takes up to its limit and stops there`, async () => {
    await dev("/api/state");
    const large = json(max + 8 * 1024 * KIB);
    const refused = await send(path, large.body);
    expect(refused.status).toBe(413);
    expect(large.state.read).toBeLessThanOrEqual(max + ON_ITS_WAY);
    expect(await refused.text()).toMatch(/at most 8 KiB|more than (1|32) MiB/);
    const fits = await send(path, json(Math.floor(max / 2)).body);
    expect(fits.status).not.toBe(413);
    await fits.body?.cancel();
  });

it("a small route of the map takes only a small body", async () => {
  const { state, body } = json(MAX_SMALL_BODY_BYTES + 8 * 1024 * KIB);
  expect((await dev("/api/notifications/mute", init(body))).status).toBe(400);
  expect(state.read).toBeLessThanOrEqual(MAX_SMALL_BODY_BYTES + ON_ITS_WAY);
});
