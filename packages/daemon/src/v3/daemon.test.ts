// The effective containment that a running daemon reports on plugins.sock (`LocalStatus`): the loopback mesh after
// `KITSHN_MESH_PORT`, its OS-user check (K-701), and the Compose guard (K-818).
import { mkdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { fingerprintOf, newMachineKey } from "@kitshn/core/machine";
import type { MachineIdentity } from "./connect.ts";
import { startDaemon } from "./daemon.ts";
import { localAddresses } from "../../../kitshn/src/v3/local-network.ts";
import { uidCheckStatus } from "./mesh.ts";
import { CONNECT_PONG, type DaemonV3Message, type LocalDoorAt, V3_PROTOCOL } from "./protocol.ts";
import { tempFolder, until } from "./testkit.ts";

async function daemonWith(meshPort: number | null, identity: Partial<MachineIdentity> = {}) {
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
      ...identity,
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

describe("the direct route on the local network", () => {
  // It opens a port on a real address of the computer. On macOS the firewall would ask the person who runs the tests.
  it.skipIf(process.platform !== "linux" || localAddresses().length === 0)(
    "names its addresses only after a policy that wants it, opens the port for one caller, and takes all back",
    async () => {
      const key = await newMachineKey();
      const fingerprint = await fingerprintOf(key.x);
      const heard: DaemonV3Message[] = [];
      let socket: Bun.ServerWebSocket<unknown> | null = null;
      const say = (message: object) => void socket!.send(JSON.stringify(message));
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request, self) => (self.upgrade(request) ? undefined : new Response(null, { status: 426 })),
        websocket: {
          open(ws) {
            socket = ws;
            say({ type: "challenge", challenge: "c", fingerprint });
          },
          message(ws, text) {
            const message = JSON.parse(String(text)) as { type: string };
            if (message.type === "ping") return void ws.send(CONNECT_PONG);
            if (message.type === "answer")
              return say({ type: "accepted", fingerprint, protocol: V3_PROTOCOL });
            heard.push(message as DaemonV3Message);
          },
        },
      });
      onTestFinished(() => void server.stop(true));
      let revision = 0;
      const policy = (localNetwork?: "direct" | "off") => {
        const issuedAt = Date.now();
        const rest = { peers: [], revoked: [], transitions: [], cards: [], teamDomain: null };
        say({
          type: "grants",
          tables: [],
          places: [],
          hash: "h",
          policy: {
            ...rest,
            revision: ++revision,
            issuedAt,
            expiresAt: issuedAt + 120_000,
            ...(localNetwork === undefined ? {} : { localNetwork }),
          },
        });
      };
      const applied = () =>
        until(
          () => heard.some((m) => m.type === "policy-applied" && m.revision === revision),
          "the policy",
          20_000,
        );
      const told = () => heard.flatMap((message) => (message.type === "local-network" ? [message.at] : []));
      const reaches = ({ addresses, port }: LocalDoorAt) =>
        new Promise<boolean>((done) => {
          const probe = connect({ host: addresses[0]!, port }, () => (probe.destroy(), done(true)));
          probe.on("error", () => done(false));
        });

      await daemonWith(null, { server: `http://127.0.0.1:${server.port}`, signingKey: async () => key });
      // Its first words after the handshake. It refuses a policy that comes before that.
      await until(() => heard.some(({ type }) => type === "status"), "the daemon", 20_000);
      // An older kitshn names no mode, and would not understand the message.
      policy();
      await applied();
      expect(told()).toEqual([]);
      policy("direct");
      await until(() => told().length === 1, "its addresses", 20_000);
      const at = told()[0]!;
      expect(at.addresses).toEqual(localAddresses());
      expect(await reaches(at)).toBe(false);
      say({ type: "local-expect", name: "a.local.invalid" });
      for (let i = 0; i < 100 && !(await reaches(at)); i++) await Bun.sleep(20);
      expect(await reaches(at)).toBe(true);
      policy("off");
      await until(() => told().length === 2, "the end of it", 20_000);
      expect(told()[1]).toBeNull();
      expect(await reaches(at)).toBe(false);
      say({ type: "local-expect", name: "b.local.invalid" });
      await Bun.sleep(200);
      expect(await reaches(at)).toBe(false);
    },
    60_000,
  );
});
