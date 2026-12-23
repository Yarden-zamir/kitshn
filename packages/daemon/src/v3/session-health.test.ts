import { writeFileSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { probeTunnel, singleSince } from "./session-health.ts";
import { tempFolder } from "./testkit.ts";

describe("the connections of the tunnel", () => {
  it("reads them from the answer that the daemon asks cloudflared for anyway", async () => {
    let answer: { status: number; body: string } = { status: 200, body: "" };
    const metrics = createServer((_request, response) => {
      response.writeHead(answer.status).end(answer.body);
    });
    await new Promise<void>((resolve) => metrics.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void metrics.close());
    const data = tempFolder();
    writeFileSync(join(data, "tunnel-metrics-port"), String((metrics.address() as AddressInfo).port));
    const probe = (status: number, body: unknown) => {
      answer = { status, body: typeof body === "string" ? body : JSON.stringify(body) };
      return probeTunnel(data);
    };
    expect(await probe(200, { status: 200, readyConnections: 4 })).toEqual({
      state: "ready",
      connections: 4,
    });
    expect(await probe(503, { status: 503, readyConnections: 0 })).toEqual({ state: "down", connections: 0 });
    // Another version of cloudflared can answer something else. The state still counts.
    expect(await probe(200, "OK")).toEqual({ state: "ready", connections: null });
  });

  it("counts one connection from its first probe, and starts again after a second connection came", () => {
    const probe = (connections: number | null) => ({ state: "ready" as const, connections });
    expect(singleSince(null, probe(1), 100)).toBe(100);
    expect(singleSince(100, probe(1), 200)).toBe(100);
    for (const each of [probe(2), probe(4), probe(null), { state: "down" as const, connections: 0 }])
      expect(singleSince(100, each, 200)).toBeNull();
  });
});
