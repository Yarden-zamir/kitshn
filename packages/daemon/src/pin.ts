// K-632: the tunnel's edge pin. cloudflared connects to two edge regions, and from some ISPs region 2 lands far
// away; every visitor of a card then takes that detour. kitshn 2 measured both regions and pinned the near one, and a machine
// keeps such a pin.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

export const REGIONS = ["region1.v2.argotunnel.com", "region2.v2.argotunnel.com"] as const;
export const EDGE_PORT = 7844;

/** The pin that the tunnel service carries, or none. */
export interface PinState {
  readonly pin: { readonly region: (typeof REGIONS)[number]; readonly edges: ReadonlyArray<string> } | null;
  /** The result of the last measure with an answer, so a change needs two in a row. */
  readonly faster: (typeof REGIONS)[number] | null;
  /** The watch dropped the pin, and no measure has decided since. */
  readonly dropped: boolean;
}

export const NO_PIN: PinState = { pin: null, faster: null, dropped: false };
/** The pin's tunnel flags: `--edge` per address and HTTP/2, because a pin with QUIC timed out in the test. */
export const pinArgs = (state: PinState): Array<string> =>
  state.pin === null
    ? []
    : [...state.pin.edges.flatMap((edge) => ["--edge", `${edge}:${EDGE_PORT}`]), "--protocol", "http2"];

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

export function readPin(file: string): PinState {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<PinState>;
    const pin = value.pin;
    const ok =
      pin === null ||
      (typeof pin === "object" &&
        pin !== undefined &&
        (REGIONS as ReadonlyArray<string>).includes(pin.region) &&
        Array.isArray(pin.edges) &&
        pin.edges.every((edge) => typeof edge === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(edge)));
    return ok
      ? {
          pin: pin ?? null,
          faster: (REGIONS as ReadonlyArray<string>).includes(value.faster ?? "")
            ? (value.faster ?? null)
            : null,
          dropped: value.dropped === true,
        }
      : NO_PIN;
  } catch {
    return NO_PIN;
  }
}
