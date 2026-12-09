import { describe, expect, it, onTestFinished } from "vitest";
import { PluginHost } from "./plugin.ts";
import { backoffMs, restarts, servicePlugin, type ServiceStatus } from "./plugins/service.ts";
import { C, owner, tempFolder } from "./testkit.ts";

const call = (host: PluginHost, op: string, cardId: string, input: unknown = {}) =>
  host.call(op, { cardId: C(cardId), caller: owner, input });

function serviceHost(data = tempFolder()) {
  const plugin = servicePlugin({ data, backoff: () => 20, baseEnv: { PATH: process.env["PATH"] } });
  onTestFinished(() => plugin.stopAll());
  return { host: new PluginHost([plugin]), data, plugin };
}

const statusOf = async (host: PluginHost, cardId: string) =>
  ((await call(host, "service.status", cardId)) as { status: ServiceStatus }).status;

describe("the service driver", () => {
  it("restarts by its policy, with a backoff that doubles up to a minute", () => {
    expect([restarts("always", 0), restarts("on-failure", 0), restarts("on-failure", 1)]).toEqual([
      true,
      false,
      true,
    ]);
    expect(restarts("never", 1)).toBe(false);
    expect([backoffMs(0), backoffMs(1), backoffMs(5), backoffMs(20)]).toEqual([1000, 2000, 32_000, 60_000]);
  });

  it("never starts a service without the env of its apply after a daemon restart, and waits for the next apply", async () => {
    const first = serviceHost();
    await call(first.host, "service.apply", "bot", { command: ["sleep", "30"], env: { TOKEN: "secret" } });
    await call(first.host, "service.apply", "plain", { command: ["sleep", "30"] });
    first.plugin.stopAll();
    // The daemon starts again on the same data: the env of `bot` was in memory only.
    const { host } = serviceHost(first.data);
    expect(await statusOf(host, "bot")).toMatchObject({ state: "needs-env", pid: null });
    expect((await statusOf(host, "plain")).state).toBe("running");
    await expect(call(host, "service.start", "bot")).rejects.toThrow("run service.apply");
    await call(host, "service.apply", "bot", { command: ["sleep", "30"], env: { TOKEN: "secret" } });
    expect((await statusOf(host, "bot")).state).toBe("running");
    // A stop and a start in the same daemon keep the env.
    await call(host, "service.stop", "bot");
    expect((await call(host, "service.start", "bot")) as { status: ServiceStatus }).toMatchObject({
      status: { state: "running" },
    });
  });

  it("restarts a failing process, writes its output to the spool, gives it the kitshn variables, and stops", async () => {
    const { host } = serviceHost();
    await call(host, "service.apply", "bot", {
      command: ["sh", "-c", 'echo "run $KITSHN_DEPLOYMENT $GREETING"; exit 3'],
      env: { GREETING: "hi" },
      restart: "on-failure",
    });
    let status = await statusOf(host, "bot");
    for (let i = 0; i < 200 && status.restarts < 2; i++) {
      await Bun.sleep(10);
      status = await statusOf(host, "bot");
    }
    expect(status.restarts).toBeGreaterThanOrEqual(2);
    expect(status.lastExit?.code).toBe(3);
    const { lines } = (await call(host, "service.logs", "bot")) as { lines: string[] };
    expect(lines[0]).toBe("run bot hi");
    await call(host, "service.stop", "bot");
    expect((await statusOf(host, "bot")).state).toBe("stopped");
  });

  it("leaves a clean exit alone under on-failure, and runs a long service with a port as a tunnel exposure", async () => {
    const { host } = serviceHost();
    await call(host, "service.apply", "once", { command: ["true"] });
    let status = await statusOf(host, "once");
    for (let i = 0; i < 200 && status.state === "running"; i++) {
      await Bun.sleep(10);
      status = await statusOf(host, "once");
    }
    expect(status).toMatchObject({ state: "stopped", restarts: 0, lastExit: { code: 0 } });

    await call(host, "service.apply", "web", {
      command: ["sleep", "30"],
      port: 4567,
      hostnames: ["web.example.com"],
      restart: "always",
    });
    expect((await statusOf(host, "web")).state).toBe("running");
    expect(host.exposures()).toEqual([
      {
        kind: "tunnel",
        cardId: C("web"),
        hostname: "web.example.com",
        service: { kind: "port", port: 4567 },
      },
    ]);
    await call(host, "service.remove", "web");
    expect(host.exposures()).toEqual([]);
  });

  it("starts a service that should run again with the daemon, and not one that an op stopped", async () => {
    const data = tempFolder();
    const first = serviceHost(data);
    await call(first.host, "service.apply", "keep", { command: ["sleep", "30"] });
    await call(first.host, "service.apply", "off", { command: ["sleep", "30"] });
    await call(first.host, "service.stop", "off");
    first.plugin.stopAll();
    const second = serviceHost(data);
    expect((await statusOf(second.host, "keep")).state).toBe("running");
    expect((await statusOf(second.host, "off")).state).toBe("stopped");
  });
});
