// The loopback ports that the daemon picks itself and keeps: of the slot of a Compose app, of a proxy bridge, of its own
// listeners and of the metrics of the tunnel. A port that is needed only for a moment comes from the system (port 0).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { bindMetricsPort } from "../tunnel.ts";
import { probeLoopback } from "./plugins/localhost.ts";

/**
 * No supported system gives these out by itself. A kept port that it does give out can belong to any program after a
 * restart. Defaults: Linux 32768-60999, macOS and Windows 49152-65535, and Kubernetes services 30000-32767.
 */
export const LASTING_PORTS = { first: 20_000, last: 29_999 } as const;

/** The ports of each call of `holdPorts` that still runs, because no file names them yet. */
const calls = new Set<readonly number[]>();

const entries = (folder: string) => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};
const text = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/**
 * Every number in the files of `data` that name ports, also those of apps that are stopped now. A number that is no port
 * only keeps one of 10,000 ports out. Known limit: of a range of ports it finds both ends.
 */
function recorded(data: string): ReadonlySet<number> {
  const apps = entries(join(data, "apps")).flatMap((app) => {
    const folder = join(data, "apps", app);
    const releases = join(folder, "releases");
    return [
      ...["kitshn.json", "pending.json", "service.json"].map((name) => join(folder, name)),
      ...entries(releases).map((release) => join(releases, release, "compose.yaml")),
    ];
  });
  const own = entries(data)
    .filter(
      (name) => name.endsWith("-port") || /^(ports|bridges|localhost|localhost-approved)\.json$/.test(name),
    )
    .map((name) => join(data, name));
  return new Set([...apps, ...own].flatMap((file) => (text(file).match(/\d+/g) ?? []).map(Number)));
}

/** Runs `run`, and until it ends no call of `withLastingPort` gets one of `ports`. */
export async function holdPorts<T>(ports: readonly number[], run: () => T | Promise<T>): Promise<T> {
  // An array of its own, because two calls can hold the same ports.
  const call = [...ports];
  calls.add(call);
  try {
    return await run();
  } finally {
    calls.delete(call);
  }
}

/**
 * Runs `run` with a loopback port that is free now and that nothing of kitshn on this machine has on record. Until `run`
 * ends no other call gets it, so `run` writes it into a file that `recorded` reads. `own`: ports that the caller knows
 * and that may be in no file yet.
 */
export const withLastingPort = <T>(
  data: string,
  run: (port: number) => T | Promise<T>,
  own: readonly number[] = [],
): Promise<T> =>
  holdPorts(own, async () => {
    const { first, last } = LASTING_PORTS;
    const count = last - first + 1;
    const start = Math.floor(Math.random() * count);
    for (let step = 0; step < count; step += 1) {
      const port = first + ((start + step) % count);
      if ([...calls].some((ports) => ports.includes(port)) || recorded(data).has(port)) continue;
      // No `await` since the look, so two calls never take the same one.
      const free = await holdPorts([port], async () =>
        // macOS lets two programs have one port, when only one of them listens on every address.
        (await bindMetricsPort(port)) !== null && !(await probeLoopback(port))
          ? { ran: await run(port) }
          : null,
      );
      if (free !== null) return free.ran;
    }
    throw new Error(`no free loopback port from ${first} to ${last}`);
  });
