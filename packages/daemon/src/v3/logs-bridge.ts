// The logs bridge: `kitshn logs` with no identity acts as the whole machine, as a local user of kitshn 2 did, but it
// reaches only the compose log reads. The CLI checks each request with a readable machine.json (machine-cli.ts), and
// the daemon checks each `forward` with no attestation (socket.ts). It loads nothing, so both sides use it.
// Known limit: a temporary bridge for agent threads until T3 Code sets `KITSHN_ATTEST_FILE`. Delete this file then,
// and fix each place that the compiler names.

/** The reason in the notice of a command that takes the bridge. */
export const LOGS_BRIDGE = "kitshn logs with no identity";

/**
 * The ops that the bridge reaches, as the whole machine. Every member of the plugin socket group can read these logs.
 * Ops carry no read-only flag to derive this list from, so it stays explicit. Never add an op that changes state.
 */
export const LOGS_BRIDGE_OPS: ReadonlySet<string> = new Set(["compose.logs", "compose.logs_live"]);

/**
 * Why the bridge does not send `url`, or null. Only `/op/<op>` of `LOGS_BRIDGE_OPS` on `server` passes, with no query
 * or fragment.
 */
export function logsBridgeProblem(url: URL, server: string): string | null {
  const op = url.pathname.startsWith("/op/") ? url.pathname.slice("/op/".length) : null;
  const allowed =
    url.origin === new URL(server).origin &&
    url.search === "" &&
    url.hash === "" &&
    op !== null &&
    LOGS_BRIDGE_OPS.has(op);
  if (allowed) return null;
  return `${LOGS_BRIDGE} reaches only ${[...LOGS_BRIDGE_OPS].join(" and ")}, not ${url.pathname}${url.search}${url.hash}. Set KITSHN_ATTEST or KITSHN_ATTEST_FILE.`;
}
