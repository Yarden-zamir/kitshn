import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { LASTING_PORTS, withLastingPort } from "./lasting-port.ts";
import { tempFolder } from "./testkit.ts";

const { first } = LASTING_PORTS;
const pick = (data: string) => withLastingPort(data, (port) => port);
/** Every look starts at the first port of the range. */
function fromTheStart() {
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  onTestFinished(() => random.mockRestore());
}

it.skipIf(process.platform === "win32")("this system gives out no port of the range by itself", () => {
  const [low, high] =
    process.platform === "linux"
      ? readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/).map(Number)
      : ["first", "last"].map((end) =>
          Number(spawnSync("sysctl", ["-n", `net.inet.ip.portrange.${end}`], { encoding: "utf8" }).stdout),
        );
  expect(low! > LASTING_PORTS.last || high! < first).toBe(true);
});

it("gives no other call the port until its own call ends, also with a failure", async () => {
  fromTheStart();
  const data = tempFolder();
  let own = 0;
  const failed = withLastingPort(data, async (port) => {
    own = port;
    expect(await pick(data)).toBeGreaterThan(port);
    throw new Error("the deploy failed");
  });
  await expect(failed).rejects.toThrow("the deploy failed");
  expect(await pick(data)).toBe(own);
});

it.each(["127.0.0.1", "0.0.0.0", "::"])("skips a port that a program has on %s", async (host) => {
  fromTheStart();
  const data = tempFolder();
  const port = await pick(data);
  const other = createServer();
  onTestFinished(() => void other.close());
  await new Promise<void>((done) => other.listen(port, host, done));
  expect(await pick(data)).toBeGreaterThan(port);
});

it.each([
  ["apps/web/kitshn.json", (port: number) => `{"port":8080,"activePort":${port}}`],
  ["apps/web/pending.json", (port: number) => `{"slot":"b","port":${port}}`],
  ["apps/web/service.json", (port: number) => `{"port": ${port}}`],
  ["apps/web/releases/one/compose.yaml", (port: number) => `{"ports":["0.0.0.0:${port}:80/udp"]}`],
  ["ports.json", (port: number) => `[{"port":${port}}]`],
  ["localhost.json", (port: number) => `[{"port":${port}}]`],
  ["bridges.json", (port: number) => `{"web":{"port":${port}}}`],
  ["gate-port", String],
  ["tunnel-metrics-port", (port: number) => `${port}\n`],
])("skips the port in %s, though nothing listens there", async (name, content) => {
  fromTheStart();
  const data = tempFolder();
  const port = await pick(data);
  mkdirSync(join(data, name, ".."), { recursive: true });
  writeFileSync(join(data, name), content(port));
  expect(await pick(data)).toBeGreaterThan(port);
});

it("skips the ports that the caller names", async () => {
  fromTheStart();
  const data = tempFolder();
  const port = await pick(data);
  expect(await withLastingPort(data, (other) => other, [port])).toBeGreaterThan(port);
});
