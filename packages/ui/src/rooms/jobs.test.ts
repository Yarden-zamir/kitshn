import { PLACE_EDGE_ID, type CardId, type JobId, type JobView, type MemberId } from "@kitshn/core/client";
import { describe, expect, it, vi } from "vitest";
import { demoJob } from "./demo-exec.ts";
import { machineBack, machineConnected } from "../lib/machine-back.ts";
import { PlanLimitError } from "../lib/op.ts";
import { jobMachine, outputOp, saysLost, spoolStream, type JobsSource } from "./jobs.ts";

describe("jobMachine", () => {
  it("names the machine of a Job, and none for an http Action that ran in kitshn (place-edge)", () => {
    expect(jobMachine({ placeId: "pi" as CardId })).toBe("pi");
    expect(jobMachine({ placeId: PLACE_EDGE_ID })).toBeNull();
    expect(jobMachine({ placeId: null })).toBeNull();
  });
});

it("explains a lost Job once: a backup can say itself why nobody knows its end", () => {
  const lost = { state: "lost", kind: "exec.run", summary: "make" } as const;
  expect(saysLost(lost)).toBe(true);
  expect(saysLost({ ...lost, kind: "backup", summary: "The machine does not know this backup." })).toBe(
    false,
  );
  expect(saysLost({ ...lost, kind: "restore", summary: null })).toBe(true);
  expect(saysLost({ ...lost, state: "failed" })).toBe(false);
});

describe("the log of a run of an event", () => {
  const job = (patch: Partial<JobView> = {}): JobView => {
    const made = demoJob({
      jobId: "d1_1" as JobId,
      cardId: "app" as CardId,
      placeId: "mac" as CardId,
      kind: "exec.run",
      state: "running",
      caller: "ana" as MemberId,
      callerName: "Ana",
      summary: "build",
      exitCode: null,
      signal: null,
      createdAt: 0,
      endedAt: null,
      ...patch,
    });
    return { ...made, execution: { ...made.execution, origin: "event" } };
  };
  type Page = readonly [out: string, at: number, done: boolean] | { code: string; message: string } | Error;
  function follow(pages: Page[], states: (JobView | { code: string; message: string })[]) {
    const seen: string[] = [];
    const times: (number | null)[] = [];
    const waits: (number | undefined)[] = [];
    const get = vi.fn(async () => {
      const state = states.shift() ?? job({ state: "succeeded", exitCode: 0 });
      return "code" in state ? { ok: false, error: state } : { ok: true, data: state };
    });
    const output = vi.fn(async (_card: CardId, _job: JobId, _from: { readonly out: number }) => {
      const page = pages.length > 1 ? pages.shift()! : pages[0]!;
      if (page instanceof Error) throw page;
      if ("code" in page) return { ok: false, error: page };
      const [out, at, done] = page;
      return { ok: true, data: { out, err: "", next: { out: at, err: 0 }, done } };
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    spoolStream(
      { get, output } as unknown as JobsSource,
      "app" as CardId,
      job(),
      {},
      () => 0,
      async (ms) => void waits.push(ms),
    )({
      onLive: () => seen.push("live"),
      onLine: ({ at, text }) => {
        seen.push(text);
        times.push(at);
      },
      onEnd: (end) => {
        seen.push(end.kind === "exit" ? `exit ${end.code}` : `${end.kind} ${"text" in end ? end.text : ""}`);
        resolve();
      },
    });
    return promise.then(() => ({
      seen: seen.filter((each, at) => each !== "live" || at === 0),
      times,
      get,
      output,
      waits,
    }));
  }

  it("reads the log of the machine, also while the run goes on", () => {
    expect(outputOp(job())).toBe("jobs.output");
    expect(outputOp({ ...job(), execution: { ...job().execution, origin: "request" } })).toBe("jobs.attach");
  });

  it("follows the run from its first line to the end that kitshn knows", async () => {
    const { seen } = await follow(
      [
        ["", 0, false],
        ["one\n", 4, false],
        ["", 4, false],
        ["two\n", 8, true],
      ],
      [job(), job({ state: "failed", exitCode: 3 })],
    );
    expect(seen).toEqual(["live", "one", "two", "exit 3"]);
  });

  it("gives no line a time, because the machine keeps none", async () => {
    const { times } = await follow([["one\ntwo\n", 8, true]], [job({ state: "succeeded", exitCode: 0 })]);
    expect(times).toEqual([null, null]);
  });

  it("ends when the machine lost the run and never says that the log is complete", async () => {
    const { seen, get } = await follow([["", 0, false]], [job(), job({ state: "lost" })]);
    expect(seen).toEqual(["live", expect.stringMatching(/^done Its machine restarted/)]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  const silent = {
    code: "internal",
    message: "The machine mac did not answer within 30 seconds. You can try the same again.",
  };
  const waiting = "The machine mac did not answer within 30 seconds. Waiting for it.";

  it("waits for a machine that does not answer, says it once, and goes on from the same place", async () => {
    const { seen, output } = await follow(
      [["one\n", 4, false], silent, silent, new TypeError("Load failed"), ["two\n", 8, true]],
      [job(), job({ state: "failed", exitCode: 3 })],
    );
    expect(seen).toEqual(["live", "one", waiting, "two", "exit 3"]);
    expect(output.mock.calls.map(([, , from]) => from.out)).toEqual([0, 4, 4, 4, 4]);
  });

  it("ends with the Job while its machine is away, also without its last output", async () => {
    const { seen } = await follow(
      [["one\n", 4, false], silent],
      [job(), job({ state: "failed", exitCode: 3 })],
    );
    expect(seen).toEqual(["live", "one", waiting, `The last output is missing. ${silent.message}`, "exit 3"]);
  });

  it("ends at once on a refusal that waiting does not help", async () => {
    const { seen } = await follow([{ code: "refused", message: "No share." }], []);
    expect(seen).toEqual(["failed kitshn refused the output: No share."]);
  });

  it("asks less often while a machine is away, and also while nobody says how the Job ended", async () => {
    const away = await follow([...Array(8).fill(silent), ["one\n", 4, true]], Array<JobView>(3).fill(job()));
    expect(away.waits.slice(0, 8)).toEqual([3000, 6000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000]);
    const ended = await follow([["one\n", 4, true]], Array<JobView>(7).fill(job()));
    expect(ended.waits).toEqual([3000, 6000, 12_000, 24_000, 48_000, 60_000, 60_000]);
    expect(ended.seen).toEqual(["live", "one", "exit 0"]);
  });

  it("ends when the share ended, also while the machine is away", async () => {
    const { seen } = await follow([silent], [{ code: "refused", message: "No share." }]);
    expect(seen).toEqual([waiting, "failed kitshn refused the output: No share."]);
  });

  it("ends on the daily limit of the free plan and says so", async () => {
    const limit = "This kitshn reached its daily free-plan limit.";
    const { seen, output } = await follow([["one\n", 4, false], new PlanLimitError(429, limit)], []);
    expect(seen).toEqual(["live", "one", `failed ${limit}`]);
    expect(output).toHaveBeenCalledTimes(2);
  });

  it("goes on at once when the map hears that the machine is back", async () => {
    const started = Date.now();
    const wait = machineBack("mac", 20_000);
    let over = false;
    void wait.then(() => (over = true));
    machineConnected("pi");
    await Promise.resolve();
    expect(over).toBe(false);
    machineConnected("mac");
    await wait;
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
