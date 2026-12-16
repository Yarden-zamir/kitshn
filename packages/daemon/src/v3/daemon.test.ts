// The effective containment that a running daemon reports on plugins.sock (`LocalStatus`): the loopback mesh after
// `KITSHN_MESH_PORT`, its OS-user check (K-701), and the Compose guard (K-818).
import { mkdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { startDaemon } from "./daemon.ts";
import { uidCheckStatus } from "./mesh.ts";
import { tempFolder } from "./testkit.ts";

async function daemonWith(meshPort: number | null) {
  const data = join(tempFolder(), "data");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const pluginSocket = join(data, "plugins.sock");
  const stop = await startDaemon({
    version: "test",
    data,
    pluginSocket,
    publicAddresses: async () => ({ v4: null, v6: null }),
    update: async () => ({ ok: true, output: "" }),
    // Port 9 refuses, so the daemon never reaches kitshn and holds no lease.
    identity: {
      server: "http://127.0.0.1:9",
      machineId: "m1",
      clientId: "c",
      clientSecret: "s",
      signingKey: async () => null,
      attestKey: () => null,
    },
    allowedPlugins: new Set(),
    log: () => {},
    meshPort,
    metricsMs: 0,
  });
  onTestFinished(stop);
  return pluginSocket;
}

/** `status` of plugins.sock, as `kitshn status` asks for it. */
const statusOf = (socket: string) =>
  new Promise<{ mesh: { port: number | null; mode: string; uidCheck: string }; composeGuard: boolean }>(
    (resolve, reject) => {
      const client = connect(socket);
      let buffer = "";
      client.on("connect", () => client.write(`${JSON.stringify({ type: "status", id: "status" })}\n`));
      client.on("data", (chunk) => {
        buffer += chunk.toString();
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        client.end();
        resolve((JSON.parse(buffer.slice(0, newline)) as { data: never }).data);
      });
      client.on("error", reject);
    },
  );

describe("daemon containment status", () => {
  it("reports the loopback mesh that listens, its OS-user check and the Compose guard", async () => {
    const status = await statusOf(await daemonWith(0));
    expect(status.mesh.port).toBeGreaterThan(0);
    expect(status.mesh.mode).toBe("loopback");
    expect(status.mesh.uidCheck).toBe(uidCheckStatus(true));
    expect(status.composeGuard).toBe(true);
  });

  it("reports the mesh off when KITSHN_MESH_PORT turns it off, whatever the place asks", async () => {
    const status = await statusOf(await daemonWith(null));
    expect(status.mesh).toMatchObject({ port: null, mode: "off", uidCheck: "off" });
    expect(status.composeGuard).toBe(true);
  });
});
