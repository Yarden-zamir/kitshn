// Why direct Sessions to this machine do not work (`status.sessionProblem`, section 3). There is no relay
// through the Durable Object. Local diagnostics include no session host, a tunnel with no connection to
// Cloudflare (often port 7844 blocked), a session host that kitshn did not accept, or an sshd that does not trust kitshn.
import { readFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { CHECK_HEADER, SESSION_PATH, isRecord } from "@kitshn/core/client";
import { join } from "node:path";
import { EDGE_ADDRESS, EDGE_PORT, REGIONS } from "../tunnel.ts";
import type { ExposureOutcome } from "./protocol.ts";

/**
 * The tunnel as its metrics port says (K-632): `ready` with a connection to Cloudflare, `down` with none, `stopped`
 * when cloudflared does not answer, `unknown` when the daemon knows no metrics port.
 */
export type TunnelState = "ready" | "down" | "stopped" | "unknown";

export interface SessionFacts {
  readonly placeId: string;
  /** The session host, or null when kitshn sent no zone or the place id is no DNS label (`sessionHostname`). */
  readonly hostname: string | null;
  readonly zone: string | null;
  readonly tunnel: TunnelState;
  /** Whether TCP to the tunnel edge on port 7844 connects; null when the daemon did not try. */
  readonly edge: boolean | null;
  /** The last `exposure-result` of the `exec` bucket; null before the first. */
  readonly exposure: ExposureOutcome | null;
  /** `sshProblem` of ssh.ts. */
  readonly ssh: string | null;
}

/** No hostnames, provider errors, SSH diagnostics or other raw machine data cross this boundary. */
export function tunnelStatus({
  hostname,
  tunnel,
  exposure,
}: SessionFacts): import("@kitshn/core/client").TunnelReport["state"] {
  if (!hostname) return "no-host";
  if (tunnel === "down" || tunnel === "stopped") return tunnel;
  if (exposure?.dropped.some((entry) => entry.hostname === hostname)) return "rejected";
  return exposure?.accepted.some((entry) => entry.hostname === hostname) ? tunnel : "unconfirmed";
}

/** The first reason why a client cannot open a Session here, or null when nothing is known to be wrong. */
export function sessionProblem(facts: SessionFacts): string | null {
  const { hostname } = facts;
  if (hostname === null)
    return facts.zone === null
      ? "kitshn sent no zone yet, so this machine has no session host"
      : `the place id ${facts.placeId} is no DNS label, so this machine has no session host`;
  if (facts.tunnel === "stopped") return "the tunnel (cloudflared) does not run: run kitshn service install";
  if (facts.tunnel === "down")
    return facts.edge === false
      ? `the tunnel has no connection to Cloudflare: port ${EDGE_PORT} looks blocked on this network`
      : "the tunnel has no connection to Cloudflare";
  const dropped = facts.exposure?.dropped.find((entry) => entry.hostname === hostname);
  if (dropped !== undefined) return `kitshn did not accept the session host ${hostname}: ${dropped.reason}`;
  if (facts.exposure !== null && !facts.exposure.accepted.some((entry) => entry.hostname === hostname))
    return `kitshn did not accept the session host ${hostname} yet`;
  if (facts.ssh !== null) return `exec.ssh: ${facts.ssh}`;
  return null;
}

export interface TunnelProbe {
  readonly state: TunnelState;
  /** The connections to Cloudflare, normally four. null: cloudflared did not say. */
  readonly connections: number | null;
}

/** The tunnel from cloudflared's `/ready` on its metrics port (`tunnel-metrics-port` of the data folder). */
export async function probeTunnel(data: string, timeoutMs = 2000): Promise<TunnelProbe> {
  const unknown: TunnelProbe = { state: "unknown", connections: null };
  let port: number;
  try {
    port = Number(readFileSync(join(data, "tunnel-metrics-port"), "utf8").trim());
  } catch {
    return unknown;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return unknown;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/ready`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: unknown = await response.json().catch(() => null);
    const connections = isRecord(body) ? body["readyConnections"] : null;
    return {
      state: response.ok ? "ready" : "down",
      connections: typeof connections === "number" ? connections : null,
    };
  } catch {
    return { state: "stopped", connections: null };
  }
}

/** Since when the tunnel holds one connection. `before` is the answer of the last probe. */
export const singleSince = (before: number | null, probe: TunnelProbe, now: number): number | null =>
  probe.state === "ready" && probe.connections === 1 ? (before ?? now) : null;

/** An answer of this size needs full packets. A path that loses only those still lets every small answer through. */
export const LARGE_BYTES = 64 * 1024;
/** `no`: silence, or an error of Cloudflare. `unsure`: something else answered, such as a login page. */
export type Passes = "yes" | "no" | "unsure";

/** Fetches a large answer from the daemon behind a session host (`https://<host>`), the way that a visitor gets one. */
export async function largePasses(
  origin: string,
  token: { readonly clientId: string; readonly clientSecret: string },
  timeoutMs: number,
): Promise<Passes> {
  try {
    const answer = await fetch(new URL(SESSION_PATH, origin), {
      headers: {
        [CHECK_HEADER]: crypto.randomUUID(),
        "cf-access-client-id": token.clientId,
        "cf-access-client-secret": token.clientSecret,
      },
      redirect: "manual",
      // A connection of before could be the broken part.
      keepalive: false,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { byteLength } = await answer.arrayBuffer();
    if (answer.status === 200 && byteLength === LARGE_BYTES) return "yes";
    return answer.status >= 500 ? "no" : "unsure";
  } catch {
    return "no";
  }
}

/** The address that this machine uses towards the tunnel edge, so a VPN counts. It sends nothing. null: no network. */
export const edgeSource = () =>
  new Promise<string | null>((resolve) => {
    const socket = createSocket("udp4");
    const done = (address: string | null) => {
      socket.close();
      resolve(address);
    };
    socket.once("error", () => done(null));
    socket.connect(EDGE_PORT, EDGE_ADDRESS, () => done(socket.address().address));
  });

/** Whether TCP to the first tunnel region on port 7844 connects. */
export const probeEdge = (timeoutMs = 3000) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: REGIONS[0], port: EDGE_PORT });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
