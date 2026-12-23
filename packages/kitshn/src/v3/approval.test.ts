import { describe, expect, it } from "vitest";
import { runApproved } from "./approval.ts";
import type { OpAnswer, OpClient } from "./client.ts";
import type { Remote } from "./remote.ts";

const OP = "wire.share";
type Read = "pending" | "changed" | "newer" | "approved" | "denied" | "used";
const reply = (askId: string, read: Read) => ({
  askId,
  op: OP,
  state: read === "changed" || read === "newer" ? "expired" : read === "used" ? "approved" : read,
  job: null,
  used: read === "used",
  expiresAt: Date.now() + 60_000,
  answer: read === "approved" || read === "used" ? { duration: "once" } : null,
  nextAction:
    read === "changed"
      ? { kind: "resubmit", reason: "changed" }
      : read === "newer"
        ? { kind: "resubmit", reason: "changed", askId: `ask-${Number(askId.slice(4)) + 1}` }
        : read === "approved"
          ? { kind: "retryExact" }
          : read === "used"
            ? { kind: "verify", reason: "consumed" }
            : { kind: "wait" },
});

/** Each request answers its reads in order. The call runs once its request is approved. */
async function waitFor(requests: readonly (readonly Read[])[], ms = 60_000) {
  let sent = 1;
  let clock = 0;
  const left = requests.map((reads) => [...reads]);
  const shown: string[] = [];
  const client = {
    server: "https://kit.example.com",
    call: async (_: string, { askId }: { askId: string }) => {
      const at = Number(askId.slice(4)) - 1;
      return { ok: true, data: reply(askId, left[at]!.shift() ?? "pending") };
    },
  } as unknown as OpClient;
  const remote = {
    client,
    io: { env: {}, err: () => {}, sleep: async (step: number) => void (clock += step) },
  } as unknown as Remote;
  const result = await runApproved<string>(
    remote,
    OP,
    { ok: false, askId: "ask-1" },
    {
      ms,
      waiting: (askId) => shown.push(askId),
      send: async (): Promise<OpAnswer<string>> => {
        sent += 1;
        return shown.length < requests.length && requests[shown.length - 1]!.at(-1) === "changed"
          ? { ok: false, askId: `ask-${shown.length + 1}` }
          : { ok: true, data: "ran" };
      },
    },
  );
  return { result, sent, shown };
}

describe("a call that waits for its approval", () => {
  it("goes out again after each change, and runs once somebody approves", async () => {
    const { result, sent, shown } = await waitFor([
      ["pending", "changed"],
      ["pending", "changed"],
      ["pending", "approved"],
    ]);
    expect(result).toEqual({ stopped: null, answer: { ok: true, data: "ran" } });
    expect([sent, shown]).toEqual([4, ["ask-1", "ask-2", "ask-3"]]);
  });

  it("makes one new request when the first one ended before the first read, and then stops", async () => {
    const { result, sent } = await waitFor([["changed"], ["changed"], ["approved"]]);
    expect(result).toEqual({ stopped: "resubmit", askId: "ask-2" });
    expect(sent).toBe(2);
  });

  it.each(["denied", "used"] as const)("never goes out again after %s", async (read) => {
    const { result, sent } = await waitFor([["pending", read]]);
    expect(result).toMatchObject({ stopped: read === "denied" ? "denied" : "verify" });
    expect(sent).toBe(1);
  });

  it("asks nobody again after the time limit", async () => {
    const { result, sent } = await waitFor([["changed"], []], 0);
    expect(result).toEqual({ stopped: "resubmit", askId: "ask-1" });
    expect(sent).toBe(1);
  });

  it("follows the request that took the place of its own, and sends the call only for that one", async () => {
    const { result, sent, shown } = await waitFor([
      ["pending", "newer"],
      ["pending", "approved"],
    ]);
    expect(result).toEqual({ stopped: null, answer: { ok: true, data: "ran" } });
    expect([sent, shown]).toEqual([2, ["ask-1", "ask-2"]]);
    // The other sender used the approval already.
    const used = await waitFor([["newer"], ["used"]]);
    expect([used.result.stopped, used.sent]).toEqual(["verify", 1]);
  });
});
