import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type DeliveryHandler, DeliveryWorker, type Lease } from "./deliveries.ts";
import { commandHandler } from "./event-command.ts";
import type { MachineOps } from "./machine-ops.ts";
import { tempFolder } from "./testkit.ts";

const lease = (deliveryId: string, run: string, credentials = false): Lease =>
  ({
    deliveryId,
    attempt: 1,
    leaseUntil: Date.now() + 120_000,
    event: {
      id: "e1",
      source: "kitshn",
      type: "job.ended",
      v: 1,
      subject: "c1",
      time: 1,
      seq: 0,
      causationId: null,
      depth: 0,
      data: {},
    },
    handler: { kind: "command", run },
    checkpoint: null,
    credentials,
  }) as unknown as Lease;

/** A kitshn that hands out `leases` once each and answers heartbeats with `status`. */
function fakeOps(leases: Lease[], status: () => "ok" | "fenced" | "canceled" = () => "ok") {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const queue = [...leases];
  const ops = (async (op: string, input: Record<string, unknown>) => {
    calls.push({ op, input });
    switch (op) {
      case "deliveries.claim":
        return { delivery: queue.shift() ?? null };
      case "deliveries.heartbeat":
        return { status: status() };
      case "deliveries.credentials":
        return { secrets: { API_KEY: "s3cret" }, repo: null };
      case "deliveries.complete":
        return { status: "ok" };
    }
    throw new Error(`unexpected ${op}`);
  }) as unknown as MachineOps;
  return { ops, calls };
}

const noRecipe: DeliveryHandler = async () => ({ _tag: "term", reason: "no recipe in this test" });

async function eventually(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe.skipIf(process.platform === "win32")("delivery worker", () => {
  it("acks exit 0 and retries any other exit, with the secrets and the event in the environment", async () => {
    const folder = tempFolder();
    const out = join(folder, "env");
    const { ops, calls } = fakeOps([
      lease("d1", `printf '%s %s %s' "$API_KEY" "$KITSHN_DELIVERY_ID" "$KITSHN_ATTEMPT" > ${out}`, true),
      lease("d2", "exit 3"),
    ]);
    const logs: string[] = [];
    const worker = new DeliveryWorker({
      ops,
      handlers: { command: commandHandler((text) => logs.push(text)), recipe: noRecipe },
      log: (text) => logs.push(text),
    });
    worker.wake();
    await worker.idle();
    const ends = calls.filter((call) => call.op === "deliveries.complete").map((call) => call.input);
    expect(ends).toEqual(
      expect.arrayContaining([
        { deliveryId: "d1", attempt: 1, outcome: { _tag: "ack" } },
        { deliveryId: "d2", attempt: 1, outcome: { _tag: "retry" } },
      ]),
    );
    expect(readFileSync(out, "utf8")).toBe("s3cret d1 1");
    // Only the exit reaches the log, never a secret.
    expect(logs.join("\n")).not.toContain("s3cret");
  });

  for (const status of ["fenced", "canceled"] as const)
    it(`kills the process group at once on ${status} and never completes`, async () => {
      const folder = tempFolder();
      const pidFile = join(folder, "pid");
      // A grandchild in the background: only a kill of the whole group ends it.
      const { ops, calls } = fakeOps([lease("d1", `sleep 30 & echo $! > ${pidFile}; wait`)], () => status);
      const worker = new DeliveryWorker({
        ops,
        handlers: { command: commandHandler(() => {}), recipe: noRecipe },
        log: () => {},
        keepaliveMs: 50,
      });
      worker.wake();
      await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
      await worker.idle();
      const grandchild = Number(readFileSync(pidFile, "utf8").trim());
      await eventually(() => {
        try {
          process.kill(grandchild, 0);
          return false;
        } catch {
          return true;
        }
      });
      expect(calls.map((call) => call.op)).not.toContain("deliveries.complete");
      // A loaded machine (the whole check runs at once) can take seconds to start a shell.
    }, 30_000);
});
