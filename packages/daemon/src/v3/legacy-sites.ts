// #348: the sites that kitshn 2 runs on this machine. A v2 daemon keeps them in `<data>/sites.json`: each Compose
// app on its socket, and each server of `kitshn expose`. The v2 import made their cards (`compose-app`, `site.live`),
// so daemon v3 reports them as tunnel exposures under the card ids of that import, and their tunnel rules stay.
import type { CardId } from "@kitshn/core/client";
import { liveSiteId } from "@kitshn/edge/sites";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { parseSiteFile } from "../sites.ts";
import { appSocketFolder } from "../sockets.ts";
import type { Exposure, Service } from "./protocol.ts";

export interface LegacySitesOptions {
  readonly data: string;
  /** The v2 machine id, which is the id of the imported place card. */
  readonly machineId: string;
  /** The DNS zone from the last `accepted`; null before it, so no hostname is known yet. */
  readonly zone: () => string | null;
  readonly log: (text: string) => void;
}

const LOOPBACK = "http://localhost:";

/**
 * The service of a `sites.json` target: `http://localhost:<port>` or `unix:<path>`. null for anything else, such as
 * `http://localhost:bad`, which `parseSiteFile` lets through.
 */
function serviceOf(target: string): Service | null {
  if (target.startsWith("unix:")) return { kind: "unix", path: target.slice("unix:".length) };
  if (!target.startsWith(LOOPBACK)) return null;
  const digits = target.slice(LOOPBACK.length);
  const port = Number(digits);
  const numeric = digits.length > 0 && digits.length <= 5 && [...digits].every((c) => c >= "0" && c <= "9");
  return numeric && port >= 1 && port <= 65535 ? { kind: "port", port } : null;
}

/**
 * The exposures of the sites of `sites.json`. A Compose app answers on a socket in its own folders (K-607), and its v2
 * Compose project is its card id; any other site is the live site card of this machine (K-1104). A missing file means
 * no sites. A broken file gives none, and the Worker keeps their rules meanwhile.
 */
export function legacySites({ data, machineId, zone, log }: LegacySitesOptions): () => Exposure[] {
  const file = join(data, "sites.json");
  const appsFolder = join(data, "apps");
  let lastProblem = "";
  const problem = (text: string) => {
    if (text !== lastProblem && text !== "") log(text);
    lastProblem = text;
  };
  return () => {
    const domain = zone();
    if (domain === null || !existsSync(file)) return [];
    let sites: ReturnType<typeof parseSiteFile>;
    try {
      sites = parseSiteFile(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      sites = null;
    }
    if (sites === null) {
      problem(
        `${file} is broken, so its sites are not reported; kitshn keeps their tunnel rules until it is fixed.`,
      );
      return [];
    }
    const bad = sites.filter((site) => serviceOf(site.target) === null).map((site) => site.name);
    problem(
      bad.length === 0
        ? ""
        : `${file}: ${bad.join(", ")} name no loopback port or socket, so they are not reported.`,
    );
    const projects = existsSync(appsFolder)
      ? readdirSync(appsFolder, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : [];
    // K-607: the short sockets folder of a project, or its folder from before 2026-10-30.
    const projectOf = (path: string) =>
      projects.find(
        (project) =>
          path.startsWith(`${appSocketFolder(data, project)}${sep}`) ||
          path.startsWith(`${join(appsFolder, project)}${sep}`),
      ) ?? null;
    return sites.flatMap((site): Exposure[] => {
      const service = serviceOf(site.target);
      if (service === null) return [];
      const project = service.kind === "unix" ? projectOf(service.path) : null;
      return [
        {
          kind: "tunnel",
          cardId: (project ?? liveSiteId(machineId, site.name)) as CardId,
          hostname: `${site.name}.${domain}`,
          service,
          ...(site.dev ? { httpHostHeader: "localhost" as const } : {}),
        },
      ];
    });
  };
}
