import { describe, expect, it } from "vitest";
import { refusalSentence } from "@kitshn/core/client";
import { afterChangeOver, runApproved, withApprovals } from "./approval.ts";
import type { OpAnswer, OpClient } from "./client.ts";
import { doAction, type Remote } from "./remote.ts";

const OP = "wire.share";
type Read = "pending" | "changed" | "newer" | "paused" | "approved" | "denied" | "used" | "done";
const reply = (askId: string, read: Read) => ({
  askId,
  op: OP,
  state: ["changed", "newer", "paused"].includes(read)
    ? "expired"
    : read === "used" || read === "done"
      ? "approved"
      : read,
  job: null,
  used: read === "used" || read === "done",
  expiresAt: Date.now() + 60_000,
  answer: ["approved", "used", "done"].includes(read) ? { duration: "once" } : null,
  nextAction:
    read === "changed"
      ? { kind: "resubmit", reason: "changed" }
      : read === "newer"
        ? { kind: "resubmit", reason: "changed", askId: `ask-${Number(askId.slice(4)) + 1}` }
        : read === "approved"
          ? { kind: "retryExact" }
          : read === "used"
            ? { kind: "verify", reason: "consumed" }
            : read === "paused"
              ? { kind: "stop", reason: "changed" }
              : { kind: read === "done" ? "done" : "wait" },
  ...(read === "paused" ? { next: "This request ended with a Pause." } : {}),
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

describe("a call while kitshn changes over to its new approvals", () => {
  const early = (starting: boolean): OpAnswer => ({
    ok: false,
    error: { code: "refused", message: refusalSentence({ reason: "not-changed-over", starting }) },
  });
  /** kitshn is ready after `ready` ms. */
  async function send(ms: number | null, { ready = 12_000, starting = true, options = {} } = {}) {
    let [clock, sent] = [0, 0];
    const said: string[] = [];
    const client = {
      call: async () => ((sent += 1), clock < ready ? early(starting) : { ok: false, askId: "ask-1" }),
    } as unknown as OpClient;
    const io = {
      err: (line: string) => said.push(line),
      sleep: async (step: number) => void (clock += step),
    };
    const answer = await afterChangeOver(client, io, ms).call(OP as never, {}, options);
    return { asked: "askId" in answer, sent, said: said.length };
  }
  it("goes out again until kitshn can ask, and says so once", async () => {
    expect(await send(60_000)).toEqual({ asked: true, sent: 4, said: 1 });
  });
  it("ends with the refusal when the time is over, and at once without a wait", async () => {
    expect(await send(10_000)).toEqual({ asked: false, sent: 3, said: 1 });
    expect(await send(null)).toEqual({ asked: false, sent: 1, said: 0 });
  });
  it("does not wait for something that an owner has to do, nor sends a file twice", async () => {
    expect(await send(60_000, { starting: false })).toEqual({ asked: false, sent: 1, said: 0 });
    const options = { body: new Blob(["x"]).stream() };
    expect(await send(60_000, { options })).toEqual({ asked: false, sent: 1, said: 0 });
  });
});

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

  it("reads what the approval of a share made, with the same call", async () => {
    const { result, sent } = await waitFor([["pending", "done"]]);
    expect(result).toEqual({ stopped: null, answer: { ok: true, data: "ran" } });
    expect(sent).toBe(2);
  });

  it.each(["denied", "used"] as const)("never goes out again after %s", async (read) => {
    const { result, sent } = await waitFor([["pending", read]]);
    expect(result).toMatchObject({ stopped: read === "denied" ? "denied" : "verify" });
    expect(sent).toBe(1);
  });

  it("stops and says so when a Pause ended the request, and asks nobody anew by itself", async () => {
    const { result, sent } = await waitFor([["pending", "paused"], ["approved"]]);
    expect(result).toEqual({ stopped: "expired", askId: "ask-1", next: "This request ended with a Pause." });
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

describe("an agent that runs an Action", () => {
  const answers = { ok: true, data: { kind: "done", exitCode: 0, signal: null, stdout: "", stderr: "" } };
  const act = async (
    state: "approved" | "denied",
    startsItself = false,
    approvalMs: number | null = 60_000,
    approverName = "Robin and Dana",
  ) => {
    const said: string[] = [];
    const calls: string[] = [];
    let reads = 0;
    const client = {
      server: "https://kit.example.com",
      call: async (name: string) => {
        calls.push(name);
        if (name === "ask.read") {
          const read = { ...reply("ask-1", (reads += 1) < 3 ? "pending" : state), op: "action.migrate" };
          return {
            ok: true,
            data: { ...read, approverName, text: "run the Action migrate" },
          };
        }
        const asks = {
          ok: false,
          askId: "ask-1",
          identityRequest: true,
          withoutInput: true,
          ...(startsItself && { startsItself }),
        };
        return calls.filter((each) => each === name).length === 1 ? asks : answers;
      },
    } as unknown as OpClient;
    const io = { env: {}, out: () => {}, err: (line: string) => said.push(line), sleep: async () => {} };
    const flags = {
      cwd: null,
      env: {},
      secrets: [],
      allowKeys: [],
      stdin: false,
      notify: false,
      sh: undefined,
      timeoutMs: null,
    };
    const code = await doAction(
      withApprovals({ client, io, approvalMs } as unknown as Remote),
      "shop",
      "migrate",
      [],
      {
        ...flags,
        detach: startsItself,
        json: !startsItself,
      },
    ).catch((error: Error) => error.message);
    return { code, calls: calls.filter((name) => name !== "ask.read"), said: said.join("\n") };
  };

  it("says for whom it waits, and runs after the last approval", async () => {
    const { code, calls, said } = await act("approved");
    expect(code).toBe(0);
    expect(calls).toEqual(["action.migrate", "action.migrate"]);
    expect(said).toContain("Waiting for Robin and Dana to approve: run the Action migrate");
    expect(said).toContain("https://kit.example.com/ask/ask-1?request=1");
    expect(said).toContain("This command gets no input.");
  });

  it("waits for an owner whom the server does not name", async () => {
    const { said } = await act("approved", false, 60_000, "an owner");
    expect(said).toContain("Waiting for an owner to approve: run the Action migrate");
  });

  it("runs nothing after a no", async () => {
    expect(await act("denied")).toMatchObject({
      code: "action.migrate approval denied.",
      calls: ["action.migrate"],
    });
  });

  it("never sends a command again that starts by itself", async () => {
    const { code, calls } = await act("approved", true, null);
    expect(code).toContain("It starts by itself after the last approval.");
    expect(calls).toEqual(["action.migrate"]);
  });
});
