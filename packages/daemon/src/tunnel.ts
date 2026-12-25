// The parts of the tunnel that both the daemon and `kitshn service install` use.
import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

export const REGIONS = ["region1.v2.argotunnel.com", "region2.v2.argotunnel.com"] as const;
export const EDGE_PORT = 7844;
/** One address of the first region. It only asks the system for the way there, so it may be out of date. */
export const EDGE_ADDRESS = "198.41.192.7";

/**
 * K-632: the metrics port of the tunnel. It moves only when the tunnel does not run and another program holds the port,
 * because cloudflared exits on a busy `--metrics` port. A read of the port decides nothing.
 */
export async function chooseMetricsPort(
  kept: number | null,
  running: boolean,
  isFree: (port: number) => Promise<boolean>,
  freePort: () => Promise<number>,
): Promise<number> {
  if (kept !== null && (running || (await isFree(kept)))) return kept;
  return freePort();
}

const removedMark = (data: string) => join(data, "tunnel-removed");
export const clearTunnelRemoved = (data: string) => rmSync(removedMark(data), { force: true });
/** K-615: honor an existing tunnel removal marker until a new join. */
export const isTunnelRemoved = (data: string) => existsSync(removedMark(data));
export const unlessTunnelRemoved = async (data: string, work: () => Promise<void>) => {
  if (!isTunnelRemoved(data)) await work();
};

/** Listens on `port` (0 picks a free one) and gives the port back, or null when it is busy. */
export const bindMetricsPort = (port: number) =>
  new Promise<number | null>((done) => {
    const server = createServer();
    server.once("error", () => done(null));
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" && address !== null ? address.port : null));
    });
  });
