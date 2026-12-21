// The map for an owner whose access needs a passkey: `/op/<op>` refuses each op, and `/op/passkey/<op>` runs it once the
// passkey login finished. The screens use their real HTTP sources.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPasskeySession } from "../lib/op.ts";
import { httpEvents } from "./events.ts";

const answers: Record<string, unknown> = {};
/** The ops that ran, in order. */
let ran: string[] = [];
let signedIn = false;
let popups = 0;

beforeEach(() => {
  ran = [];
  signedIn = false;
  popups = 0;
  resetPasskeySession();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (!url.startsWith("/op/passkey/"))
        return Response.json(
          { ok: false, error: { code: "passkey", message: "This op needs a passkey." } },
          { status: 403 },
        );
      if (!signedIn) return new Response(null, { status: 302 });
      const op = url.slice("/op/passkey/".length);
      ran.push(op);
      return Response.json({ ok: true, data: answers[op] ?? {} });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("an owner whose access needs a passkey", () => {
  it("replays a delivery after the passkey, once", async () => {
    signedIn = true;
    expect(await httpEvents.replay("dl-1")).toMatchObject({ ok: true });
    expect(ran).toEqual(["deliveries.replay"]);
    expect(popups).toBe(0);
  });
});
