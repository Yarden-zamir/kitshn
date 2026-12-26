import { PLACE_EDGE_ID, type CardId, type JobId, type JobView, type MemberId } from "@kitshn/core/client";
import { describe, expect, it, vi } from "vitest";
import { demoJob } from "./demo-exec.ts";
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
  type Page = readonly [out: string, at: number, done: boolean];
  function follow(pages: Page[], states: JobView[]) {
    const seen: string[] = [];
    const get = vi.fn(async () => ({
      ok: true,
      data: states.shift() ?? job({ state: "succeeded", exitCode: 0 }),
    }));
    const output = vi.fn(async () => {
      const [out, at, done] = pages.length > 1 ? pages.shift()! : pages[0]!;
      return { ok: true, data: { out, err: "", next: { out: at, err: 0 }, done } };
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    spoolStream(
      { get, output } as unknown as JobsSource,
      "app" as CardId,
      job(),
      {},
      () => 0,
      async () => {},
    )({
      onLive: () => seen.push("live"),
      onLine: ({ text }) => seen.push(text),
      onEnd: (end) => {
        seen.push(end.kind === "exit" ? `exit ${end.code}` : `${end.kind} ${"text" in end ? end.text : ""}`);
        resolve();
      },
    });
    return promise.then(() => ({ seen: seen.filter((each, at) => each !== seen[at - 1]), get }));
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

  it("ends when the machine lost the run and never says that the log is complete", async () => {
    const { seen, get } = await follow([["", 0, false]], [job(), job({ state: "lost" })]);
    expect(seen).toEqual(["live", expect.stringMatching(/^done Its machine restarted/)]);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
