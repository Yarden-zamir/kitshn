// K-818: the Compose containment guard. A Compose app gets only its own folders, networks, volumes and limits. Every
// other setting comes back as an exact risk string (`bind:/data/media`, `devices`, `cap_add:NET_ADMIN`), and only an
// exact entry of the owner-approved `hostAccess` of the card lets it through. New Compose keys are refused until they
// are on the safe lists below, so they never become a way around the guard. Ported from kitshn 2 (`guard.ts`).
//
// Some settings are never allowed, whatever the approval: a service named `kitshn-mesh` (kitshn's own proxy sidecar)
// and any mount at or under `/run/kitshn` (the card's own mesh folder). Both would let the app stand in for kitshn.
//
// Pure, apart from `realpathOnDisk`, which reads the disk. The daemon runs the guard on deploy, bundle deploy and
// rollback (compose-release.ts), and checks the bind and file sources again right before `up`.
import { isRecord } from "@kitshn/core/client";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { Parser, parseAllDocuments, visit } from "yaml";

/** The name of kitshn's own proxy sidecar (compose-release.ts). No app service, alias or container may take it. */
export const MESH_SIDECAR = "kitshn-mesh";
/** The mount of the card's own mesh folder in every container (`MESH_CONTAINER_DIR` of apphost.ts). */
export const KITSHN_RUN_DIR = "/run/kitshn";

/**
 * Compose keys that need no allowance, because they cannot reach past the app's own folders, network and limits.
 * Every other key comes back as a risk string.
 */
const SAFE_SERVICE_KEYS = new Set([
  "build",
  "cap_drop",
  "command",
  "configs",
  "container_name",
  "cpu_shares",
  "cpus",
  "depends_on",
  "deploy",
  "entrypoint",
  "env_file",
  "environment",
  "expose",
  "extra_hosts",
  "healthcheck",
  "hostname",
  "image",
  "init",
  "label_file",
  "labels",
  "logging",
  "mem_limit",
  "mem_reservation",
  "networks",
  "platform",
  "profiles",
  "pull_policy",
  "read_only",
  "restart",
  "scale",
  "secrets",
  "shm_size",
  "stdin_open",
  "stop_grace_period",
  "stop_signal",
  "tmpfs",
  "tty",
  "ulimits",
  "user",
  "volumes",
  "working_dir",
]);
/** Keys whose risk string carries the exact value, such as `network_mode:host` or `cap_add:NET_ADMIN`. */
const VALUE_KEYS = new Set([
  "network_mode",
  "cap_add",
  "security_opt",
  "pid",
  "ipc",
  "userns_mode",
  "uts",
  "cgroup",
]);
/** Keys that are safe with these values. */
const SAFE_VALUES: Readonly<Record<string, readonly string[]>> = {
  // `bridge` and `default` join Docker's shared bridge, where the containers of other apps are.
  network_mode: ["none"],
  ipc: ["private", "shareable", "none"],
  cgroup: ["private"],
  privileged: ["false"],
  use_api_socket: ["false"],
};
const SAFE_BUILD_KEYS = new Set([
  "additional_contexts",
  "args",
  "cache_from",
  "context",
  "dockerfile",
  "dockerfile_inline",
  "labels",
  "no_cache",
  "platforms",
  "pull",
  "tags",
  "target",
]);
const SAFE_TOP_KEYS = new Set(["name", "services", "volumes", "networks", "secrets", "configs"]);

type Json = Record<string, unknown>;
const record = (value: unknown): Json => (isRecord(value) ? value : {});
const list = (value: unknown): Array<unknown> => (Array.isArray(value) ? value : []);
/** Label names of a map or of a list of `name=value`. */
const labelNames = (labels: unknown): Array<string> =>
  Array.isArray(labels)
    ? labels.map((label) => String(label).split("=")[0] ?? "")
    : Object.keys(record(labels));
/** Compose finds the containers, networks and volumes of a project by these labels. */
const composeLabel = (labels: unknown) =>
  labelNames(labels).some((name) => name.startsWith("com.docker.compose."));
export const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** The app's own folders: first its source, then data, logs and sockets. Build inputs and env files stay in the source. */
export type Roots = readonly [source: string, ...others: Array<string>];

/** A setting that no approval lets through (`kitshn-mesh`, `/run/kitshn`). */
export class ComposeForbidden extends Error {}

/** Whether a container path is `/run/kitshn` or below it, after `.` and `..` and repeated slashes. */
export function inKitshnRun(path: string): boolean {
  if (!path.startsWith("/")) return false;
  const normal = posix.normalize(path).replace(/\/+$/, "");
  return under(normal, KITSHN_RUN_DIR);
}

/** The container paths of a short volume (`src:dst[:mode]`) or a tmpfs entry (`dst[:opts]`). */
const shortPaths = (entry: string) => entry.split(":").filter((part) => part.startsWith("/"));

/**
 * K-818: `docker compose config --format json` escapes every literal `$` as `$$`, and `docker compose up -f -` turns
 * `$$` back into `$`. Unescape before checking paths and settings so the guard checks the exact paths Docker mounts.
 */
export function unescapeComposeConfig(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("$$", "$");
  if (Array.isArray(value)) return value.map(unescapeComposeConfig);
  if (isRecord(value))
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unescapeComposeConfig(v)]));
  return value;
}

/**
 * The settings of a service that no approval lets through: the name `kitshn-mesh` (as service, container name, network
 * alias or link alias) and any mount, tmpfs, secret or config at or under `/run/kitshn`. Reads both raw YAML and
 * `docker compose config --format json`.
 */
export function forbiddenSettings(rawConfig: unknown): Array<string> {
  const config = unescapeComposeConfig(rawConfig);
  const found = new Set<string>();
  const taken = (name: unknown) => typeof name === "string" && name.toLowerCase() === MESH_SIDECAR;
  for (const [name, service] of Object.entries(record(record(config)["services"]))) {
    const s = record(service);
    if (taken(name)) found.add(`service ${name}`);
    if (taken(s["container_name"])) found.add(`container_name ${MESH_SIDECAR}`);
    for (const value of Object.values(record(s["networks"])))
      if (list(record(value)["aliases"]).some(taken)) found.add(`network alias ${MESH_SIDECAR}`);
    for (const value of list(s["networks"])) if (taken(value)) found.add(`network alias ${MESH_SIDECAR}`);
    for (const link of [...list(s["links"]), ...list(s["external_links"])])
      if (typeof link === "string" && link.split(":").some(taken)) found.add(`link alias ${MESH_SIDECAR}`);
    for (const volume of list(s["volumes"])) {
      const paths =
        typeof volume === "string"
          ? shortPaths(volume)
          : [record(volume)["target"], record(volume)["source"]].filter((path) => typeof path === "string");
      for (const path of paths as string[]) if (inKitshnRun(path)) found.add(`mount ${path}`);
    }
    const tmpfs = typeof s["tmpfs"] === "string" ? [s["tmpfs"]] : list(s["tmpfs"]);
    for (const entry of tmpfs)
      if (typeof entry === "string")
        for (const path of shortPaths(entry)) if (inKitshnRun(path)) found.add(`tmpfs ${path}`);
    for (const section of ["secrets", "configs"])
      for (const entry of list(s[section])) {
        const target = record(entry)["target"];
        if (typeof target === "string" && inKitshnRun(target)) found.add(`${section.slice(0, -1)} ${target}`);
      }
    const workdir = s["working_dir"];
    if (typeof workdir === "string" && inKitshnRun(workdir)) found.add(`working_dir ${workdir}`);
  }
  return [...found].sort();
}

/** Throws `ComposeForbidden` when a config has a setting that no approval lets through. */
export function assertNotForbidden(config: unknown): void {
  const found = forbiddenSettings(config);
  if (found.length > 0)
    throw new ComposeForbidden(
      `the Compose settings take what is kitshn's own (${found.join(", ")}): the service name ${MESH_SIDECAR} and mounts at ${KITSHN_RUN_DIR} are never allowed (K-818).`,
    );
}

/**
 * Follows symlinks of the longest part of a path that exists, then adds the rest, so a link in the repo or a folder that
 * Docker would create cannot point out of the app's folders.
 */
export function realpathOf(
  path: string,
  realpath: (path: string) => string,
  exists: (path: string) => boolean,
): string {
  const absolute = resolve(path);
  if (exists(absolute)) return realpath(absolute);
  const parent = dirname(absolute);
  return parent === absolute
    ? absolute
    : join(realpathOf(parent, realpath, exists), absolute.slice(parent.length + 1));
}

/**
 * The real path of a source on this disk. A link counts as present even when its target is missing, so a dangling link
 * fails the deploy instead of passing as a folder that Docker would create (K-818).
 */
export function realpathOnDisk(path: string): string {
  try {
    return realpathOf(path, realpathSync, (part) => lstatSync(part, { throwIfNoEntry: false }) !== undefined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(`${path} is or passes a link whose target is missing (K-818)`);
  }
}

/** `${NAME}` and `$NAME` of the kitshn variables only; any other `$` stays, so the path is refused. */
export function withKitshnVars(path: string, vars: Readonly<Record<string, string>>): string {
  return path.replace(
    /\$\{([A-Z0-9_]+)\}|\$([A-Z0-9_]+)/g,
    (whole, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare ?? "";
      return name.startsWith("KITSHN_") && vars[name] !== undefined ? vars[name] : whole;
    },
  );
}

/**
 * K-818: the env and label files of `docker compose config --format json --no-interpolate`, which names them without
 * reading them, or of the Compose file itself, whose relative paths start at `from`. Each must be in the source after
 * symlinks, or be one of `allowedFiles` (the params file of the app).
 * Only kitshn's own variables (`kitshnVars`) fill a `$` in a path: a store value never moves an env file.
 */
export function envFileRisks(
  uninterpolated: unknown,
  roots: Roots,
  real: (path: string) => string,
  options: {
    readonly kitshnVars?: Readonly<Record<string, string>>;
    readonly allowedFiles?: readonly string[];
    readonly from?: string;
    /** What a running release of the app can write to. */
    readonly extraWritable?: readonly string[];
  } = {},
): Array<string> {
  const from = options.from ?? roots[0];
  // The app can write to some folders in its source, and it could change a file there after this check.
  const [source, ...writable] = [...roots, ...(options.extraWritable ?? [])].map(real) as [
    string,
    ...string[],
  ];
  const inSource = (path: string) => under(path, source) && !writable.some((each) => under(path, each));
  const allowed = new Set((options.allowedFiles ?? []).map(real));
  const risks = new Set<string>();
  for (const service of Object.values(record(record(uninterpolated)["services"]))) {
    const s = record(service);
    for (const key of ["env_file", "label_file"]) {
      const entries = typeof s[key] === "string" ? [s[key]] : list(s[key]);
      for (const entry of entries) {
        const raw = typeof entry === "string" ? entry : record(entry)["path"];
        if (typeof raw !== "string") {
          risks.add(`${key}:${String(raw)}`);
          continue;
        }
        const path = withKitshnVars(raw, options.kitshnVars ?? {}).replace(/^~/, homedir);
        if (path.includes("$")) {
          risks.add(`${key}:${raw}`);
          continue;
        }
        const resolved = real(resolve(from, path));
        // `..` after a link leads somewhere else than the text says, and only a relative path is cleaned before.
        const climbs = isAbsolute(path) && path.includes("/../");
        if (climbs || (!inSource(resolved) && !allowed.has(resolved)))
          risks.add(`${key}:${resolve(from, path)}`);
      }
    }
  }
  return [...risks].sort();
}

/** K-818: every bind source of a config, checked again right before `up`. */
export function bindSources(config: unknown): Array<string> {
  return Object.values(record(record(config)["services"])).flatMap((service) =>
    list(record(service)["volumes"]).flatMap((volume) => {
      const v = record(volume);
      return v["type"] === "bind" && typeof v["source"] === "string" ? [v["source"]] : [];
    }),
  );
}

/** K-818: the secret and config files of a config, checked again right before `up`. */
export function fileSources(config: unknown): Array<string> {
  const top = record(config);
  return ["secrets", "configs"].flatMap((section) =>
    Object.values(record(top[section])).flatMap((entry) => {
      const file = record(entry)["file"];
      return typeof file === "string" ? [file] : [];
    }),
  );
}

/**
 * K-818: bind and file sources under a writable bind source of the same app (or of a currently running release of the
 * app in `extraWritable`), after symlinks. Docker follows symlinks at each container start, so through the outer bind
 * the app can turn the inner source into a link to any host path, and a restart or next release mounts that path. The
 * same path twice is fine: no container can replace the root of its own mount.
 */
function nestedSourcesUnescaped(
  config: unknown,
  real: (path: string) => string,
  extraWritable: readonly string[] = [],
): Array<string> {
  const writable = [
    ...Object.values(record(record(config)["services"])).flatMap((service) =>
      list(record(service)["volumes"]).flatMap((volume) => {
        const v = record(volume);
        return v["type"] === "bind" && typeof v["source"] === "string" && v["read_only"] !== true
          ? [real(v["source"])]
          : [];
      }),
    ),
    ...extraWritable.map(real),
  ];
  return [...bindSources(config), ...fileSources(config)].filter((path) => {
    const resolved = real(path);
    return writable.some((outer) => resolved.startsWith(`${outer}/`));
  });
}

function sourceRisksUnescaped(
  config: unknown,
  roots: readonly string[],
  real: (path: string) => string,
  extraWritable: readonly string[] = [],
): Array<string> {
  const realRoots = roots.map(real);
  const inside = (path: string) => realRoots.some((root) => under(real(path), root));
  const link = (path: string) => {
    const absolute = resolve(path);
    for (const [index, root] of roots.entries()) {
      const realRoot = realRoots[index] ?? root;
      // The app's folder itself may be a link, as /var is on macOS; only links below a root count.
      const base = [root, realRoot].find((candidate) => under(absolute, candidate));
      if (base !== undefined) return real(absolute) !== realRoot + absolute.slice(base.length);
    }
    return false;
  };
  const binds = bindSources(config);
  const files = fileSources(config);
  return [
    ...new Set([
      ...binds.filter((path) => !inside(path)).map((path) => `bind:${resolve(path)}`),
      ...files.filter((path) => !inside(path)).map((path) => `file:${resolve(path)}`),
      ...[...binds, ...files].filter(link).map((path) => `link:${resolve(path)}`),
      ...nestedSourcesUnescaped(config, real, extraWritable).map((path) => `nested:${resolve(path)}`),
    ]),
  ].sort();
}

/**
 * K-818: the bind and file sources that need an allowance: one out of the app's folders after symlinks, one that is a
 * link inside them, which the app can re-point before a restart, and one under a writable bind. The daemon checks them
 * with the config, and again right before `up` (`realpathOnDisk` refuses a dangling link).
 */
export function sourceRisks(
  rawConfig: unknown,
  roots: readonly string[],
  real: (path: string) => string,
  extraWritable: readonly string[] = [],
): Array<string> {
  return sourceRisksUnescaped(unescapeComposeConfig(rawConfig), roots, real, extraWritable);
}

/** The value of a key as a risk string: `<key>:<value>` per value of a list, `<key>` for anything else. */
function valueRisks(key: string, value: unknown, ownServices: ReadonlySet<string>): Array<string> {
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((each) => {
    if (typeof each !== "string" && typeof each !== "boolean" && typeof each !== "number") return [key];
    let text = String(each);
    if (key === "cap_add") text = text.toUpperCase().replace(/^CAP_/, "");
    if ((SAFE_VALUES[key] ?? []).includes(text)) return [];
    // Sharing the namespace of a service of this same app reaches nothing new.
    if (
      ["network_mode", "ipc", "pid"].includes(key) &&
      text.startsWith("service:") &&
      ownServices.has(text.slice(8))
    )
      return [];
    return [`${key}:${text}`];
  });
}

/** Host addresses of a published port that only this machine reaches. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "[::1]"]);

/**
 * Whether a published port is the app's own: its recipe port (`${KITSHN_PORT}`) on loopback, which the daemon serves.
 * Any other port, one on every address, or one with no host port (Docker picks one on every address) needs `ports`.
 */
function ownPort(entry: unknown, ownPorts: readonly number[]): boolean {
  if (typeof entry === "string") {
    // `<host>:<published>:<target>`, with `[::1]` as the IPv6 host.
    const v6 = entry.startsWith("[::1]:");
    const parts = (v6 ? entry.slice("[::1]:".length) : entry).split(":");
    if (parts.length !== (v6 ? 2 : 3)) return false;
    const [host, published] = v6 ? ["::1", parts[0]] : [parts[0], parts[1]];
    return LOOPBACK_HOSTS.has(host ?? "") && ownPorts.includes(Number(published));
  }
  const port = record(entry);
  return (
    typeof port["host_ip"] === "string" &&
    LOOPBACK_HOSTS.has(port["host_ip"]) &&
    ownPorts.includes(Number(port["published"]))
  );
}

/** The addresses where the daemon reaches a published port: it connects to 127.0.0.1. */
const VISITOR_HOSTS: ReadonlySet<string> = new Set(["", "0.0.0.0", "127.0.0.1"]);

/**
 * Whether a service of this app has the port where the daemon looks for it, or is in the network of the machine itself.
 * A port over UDP or on another address, and a service with no container, leave it to whoever listens there.
 */
export function publishesPort(rawConfig: unknown, port: number): boolean {
  const has = (published: unknown) => {
    const [first = NaN, last = first] = String(published).split("-").map(Number);
    return first <= port && port <= last;
  };
  return Object.values(record(record(unescapeComposeConfig(rawConfig))["services"])).some((service) => {
    const { network_mode: mode, ports, scale, deploy } = record(service);
    if (Number(scale ?? record(deploy)["replicas"] ?? 1) === 0) return false;
    return (
      mode === "host" ||
      list(ports).some((entry) => {
        if (typeof entry !== "string") {
          const { protocol = "tcp", host_ip: host = "", published } = record(entry);
          return protocol === "tcp" && VISITOR_HOSTS.has(String(host)) && has(published);
        }
        const [address = "", protocol = "tcp"] = entry.split("/");
        const parts = address.split(":");
        return protocol === "tcp" && VISITOR_HOSTS.has(parts.slice(0, -2).join(":")) && has(parts.at(-2));
      })
    );
  });
}

/** The images that an app starts without building them now, and its volumes, by the names that Docker knows. */
export function namesInDocker(rawConfig: unknown, project: string, builds: boolean) {
  const config = record(unescapeComposeConfig(rawConfig));
  const text = (value: unknown) => (typeof value === "string" ? [value] : []);
  return {
    images: Object.values(record(config["services"])).flatMap((service) =>
      !builds || record(service)["build"] === undefined ? text(record(service)["image"]) : [],
    ),
    volumes: Object.entries(record(config["volumes"])).flatMap(([key, volume]) => {
      const { name } = record(volume);
      return text(name ?? `${project}_${key}`);
    }),
  };
}

/**
 * K-818: the settings of a Compose app that need an allowance. `config` is `docker compose config --format json`,
 * interpolated, so a store value such as `${HOST_PATH}` shows as the path that it names. `projects` are the Compose
 * projects whose names the app owns: the project of the slot first, then the project of the card (`pinVolumes`).
 */
export function composeRisks(
  rawConfig: unknown,
  projects: readonly [project: string, ...others: string[]],
  roots: Roots,
  real: (path: string) => string,
  options: {
    /** The loopback port of the slot (`${KITSHN_PORT}`): the app may publish it on loopback with no allowance. */
    readonly ownPorts?: readonly number[];
    /** Allowed bind/file roots when narrower than `roots` (so `apps/<cardId>` with `kitshn.json` is not bindable). */
    readonly bindRoots?: readonly string[];
    /** Writable bind sources of currently running releases of this card, for cross-release nested-bind checks. */
    readonly extraWritable?: readonly string[];
  } = {},
): Array<string> {
  const config = unescapeComposeConfig(rawConfig);
  const risks = new Set<string>(
    sourceRisksUnescaped(config, options.bindRoots ?? roots, real, options.extraWritable),
  );
  // Compose names build inputs relative to the project, which is the source.
  const fromSource = (path: string) => (isAbsolute(path) ? path : join(roots[0], path));
  const inSource = (path: string) => under(real(fromSource(path)), real(roots[0]));
  const top = record(config);
  const ownServices = new Set(Object.keys(record(top["services"])));
  for (const key of Object.keys(top))
    if (!SAFE_TOP_KEYS.has(key) && !key.startsWith("x-")) risks.add(`top:${key}`);
  for (const [serviceName, service] of Object.entries(record(top["services"]))) {
    const s = record(service);
    for (const key of Object.keys(s)) {
      if (SAFE_SERVICE_KEYS.has(key) || key.startsWith("x-")) continue;
      if (key === "ports") {
        if (list(s[key]).some((entry) => !ownPort(entry, options.ownPorts ?? []))) risks.add("ports");
      } else if (VALUE_KEYS.has(key))
        for (const risk of valueRisks(key, s[key], ownServices)) risks.add(risk);
      else if (key in SAFE_VALUES) {
        if (!(SAFE_VALUES[key] ?? []).includes(String(s[key]))) risks.add(key);
      } else risks.add(key);
    }
    // A built image or a container name of another app would take its place on this machine. A plain prefix is not
    // enough: the project a-pr-1 is a prefix of the project a-pr-12.
    const ownNames = projects.map((each) => `${each}-${serviceName}`);
    const own = (name: unknown) => {
      if (typeof name !== "string") return false;
      return ownNames.some((ownName) => {
        if (name === ownName) return true;
        if (!name.startsWith(`${ownName}:`)) return false;
        const tag = name.slice(ownName.length + 1);
        return tag !== "" && !tag.includes(":") && !tag.includes("/") && !tag.includes("@");
      });
    };
    // The name of a build does not matter: kitshn gives it one of its own (K-825).
    // K-818: never let an app reference another card's kept release image (`kitshn-rel/<other>` or
    // `docker.io/kitshn-rel/<other>`, which Docker resolves identically) even without `build`.
    if (typeof s["image"] === "string") {
      const normalized = stripDefaultRegistry(s["image"]).toLowerCase();
      if (
        normalized.startsWith("kitshn-rel/") &&
        !projects.some((each) => normalized.startsWith(`kitshn-rel/${each.toLowerCase()}:`))
      )
        risks.add("image");
    }
    if (
      s["container_name"] !== undefined &&
      (typeof s["container_name"] !== "string" || !ownNames.includes(s["container_name"]))
    )
      risks.add("container_name");
    if ([s["labels"], record(s["build"])["labels"], record(s["deploy"])["labels"]].some(composeLabel))
      risks.add("labels");
    const logging = record(s["logging"]);
    if (logging["driver"] !== undefined && logging["driver"] !== "json-file" && logging["driver"] !== "local")
      risks.add("logging");
    for (const option of Object.keys(record(logging["options"])))
      if (!["max-size", "max-file", "compress"].includes(option)) risks.add("logging");
    for (const value of Object.values(record(s["networks"])))
      if (value !== null && Object.keys(record(value)).length > 0) risks.add("networks.options");
    for (const volume of list(s["volumes"])) {
      const v = record(volume);
      if (v["type"] !== "bind" && v["type"] !== "volume" && v["type"] !== "tmpfs")
        risks.add(`volume:${String(v["type"])}`);
      // A shared mount propagation passes mounts of the container back to the host.
      const propagation = record(v["bind"])["propagation"];
      if (propagation !== undefined && propagation !== "private" && propagation !== "rprivate")
        risks.add("bind.propagation");
    }
    const build = record(s["build"]);
    for (const key of Object.keys(build))
      if (key === "network") {
        if (!["none", "default"].includes(String(build["network"]))) risks.add("build.network");
      } else if (key === "privileged") {
        if (build["privileged"] !== false) risks.add("build.privileged");
      } else if (!SAFE_BUILD_KEYS.has(key)) risks.add(`build.${key}`);
    const context = typeof build["context"] === "string" ? build["context"] : null;
    for (const input of [context, ...Object.values(record(build["additional_contexts"]))]) {
      if (input === null) continue;
      if (typeof input === "string" && input.startsWith("service:") && ownServices.has(input.slice(8)))
        continue;
      if (typeof input !== "string" || input.includes("://") || !inSource(input))
        risks.add(typeof input === "string" ? `build:${input}` : "build:invalid context");
    }
    if (
      context !== null &&
      typeof build["dockerfile"] === "string" &&
      !inSource(resolve(fromSource(context), build["dockerfile"]))
    )
      risks.add(`build:${build["dockerfile"]}`);
    for (const tag of list(build["tags"])) if (!own(tag)) risks.add("build.tags");
    for (const source of list(build["cache_from"]))
      if (typeof source !== "string" || (source.includes("type=") && !source.includes("type=registry")))
        risks.add("build.cache_from");
    for (const name of Object.keys(record(s["networks"])))
      if (name !== "default" && !Object.hasOwn(record(top["networks"]), name)) risks.add(`network:${name}`);
    const deploy = record(s["deploy"]);
    for (const key of Object.keys(deploy))
      if (!["resources", "restart_policy", "replicas", "labels"].includes(key)) risks.add(`deploy.${key}`);
    if (Object.keys(record(record(deploy["resources"])["reservations"])).includes("devices"))
      risks.add("devices");
  }
  const ownName = (name: string) => projects.map((each) => `${each}_${name}`);
  for (const [name, volume] of Object.entries(record(top["volumes"]))) {
    const v = record(volume);
    // A plain named volume of this app; anything else can reach another app's volume or the host (`driver_opts` can
    // bind any host path).
    const own = typeof v["name"] !== "string" || ownName(name).includes(v["name"]);
    if (!own || v["external"] === true || v["driver"] !== undefined || v["driver_opts"] !== undefined)
      risks.add(`volume:${typeof v["name"] === "string" ? v["name"] : name}`);
    if (composeLabel(v["labels"])) risks.add("labels");
  }
  for (const [name, network] of Object.entries(record(top["networks"]))) {
    const n = record(network);
    // The risk names the Docker network, so `network:kitshn-edge` holds whatever key the file uses. Compose gives each
    // service its name as an alias on a shared network, so a service there can take the traffic of another app.
    const risk = `network:${typeof n["name"] === "string" ? n["name"] : name}`;
    // Only a name, labels and `internal`; ipam, ipv6 and drivers can change routing on the host. Compose writes an
    // empty ipam on every network.
    const plain = (key: string) =>
      ["name", "labels", "external", "internal"].includes(key) ||
      (key === "ipam" && Object.keys(record(n[key])).length === 0);
    if (Object.keys(n).some((key) => !plain(key))) risks.add(risk);
    if (composeLabel(n["labels"])) risks.add("labels");
    const own = typeof n["name"] !== "string" || ownName(name).includes(n["name"]);
    if (!own || n["external"] === true) risks.add(risk);
  }
  for (const section of ["secrets", "configs"])
    for (const entry of Object.values(record(top[section])))
      if (record(entry)["environment"] !== undefined) risks.add(`${section}.environment`);
  return [...risks].sort();
}

/** Strips Docker's default registry prefixes (`docker.io/`, `index.docker.io/`, `registry-1.docker.io/`). */
function stripDefaultRegistry(image: string): string {
  const lower = image.toLowerCase();
  for (const prefix of ["docker.io/", "index.docker.io/", "registry-1.docker.io/"]) {
    if (lower.startsWith(prefix)) return image.slice(prefix.length);
  }
  return image;
}

/**
 * K-818: parses the raw Compose YAML with a full YAML 1.2 CST/AST parser and refuses multi-document files, parse
 * errors, YAML directives (`%YAML`, `%TAG`), and any explicit YAML tag (`!!binary`, `!!merge`, `!reset`, `!override`,
 * `!<...>`, etc.). Compose (Go yaml.v3) interprets tags such as `!!binary aW5jbHVkZQ==:` differently from `Bun.YAML`,
 * which would hide `include` or `extends`. Plain scalars containing `!` (such as `command: test ! -f /x`) carry no
 * YAML tag token and pass cleanly.
 */
export function yamlTagOrDirectiveProblem(text: string): string | null {
  // Refuse NUL (catches UTF-16 explicitly) and YAML 1.1 Unicode line breaks (Go yaml.v3 treats U+0085, U+2028,
  // U+2029 as line breaks while YAML 1.2 parsers treat them as ordinary characters inside comments/scalars).
  if (text.includes("\u0000")) return "a Compose file must be UTF-8 without NUL bytes (K-818)";
  if (/[\u0085\u2028\u2029]/.test(text))
    return "a Compose file may not contain Unicode line breaks (U+0085, U+2028, U+2029) (K-818)";
  let hasTagToken = false;
  const walkCst = (node: unknown): void => {
    if (hasTagToken || node === null || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (rec["type"] === "tag") {
      hasTagToken = true;
      return;
    }
    for (const value of Object.values(rec)) {
      if (Array.isArray(value)) {
        for (const item of value) walkCst(item);
      } else if (value !== null && typeof value === "object") {
        walkCst(value);
      }
    }
  };
  for (const token of new Parser().parse(text)) {
    if (token.type === "directive") return "a Compose file may not use YAML directives (K-818)";
    walkCst(token);
  }
  if (hasTagToken)
    return "a Compose file may not use explicit YAML tags such as !!binary, !!merge, !reset or !override (K-818)";
  const docs = parseAllDocuments(text, { strict: true });
  if (docs.length !== 1) return "a Compose file must be one YAML document (K-818)";
  const doc = docs[0]!;
  if (doc.errors.length > 0) return `the Compose file is no valid YAML: ${doc.errors[0]!.message}`;
  if (doc.directives.yaml.explicit) return "a Compose file may not use YAML directives (K-818)";
  let astTag: string | null = null;
  visit(doc, (_key, node) => {
    if (
      node !== null &&
      typeof node === "object" &&
      "tag" in node &&
      typeof node.tag === "string" &&
      node.tag !== ""
    ) {
      astTag = node.tag;
      return visit.BREAK;
    }
  });
  if (astTag !== null)
    return "a Compose file may not use explicit YAML tags such as !!binary, !!merge, !reset or !override (K-818)";
  return null;
}

/**
 * K-818: `docker compose config` inlines `include` and `extends`, so their files and env files never show in its
 * output. The raw Compose file of the app must not use them without an allowance. A real YAML parse sees them in every
 * form: quoted keys, flow style, JSON and merge keys. Throws on explicit YAML tags/directives, on a file that is not
 * one YAML mapping, on a merge key that does not expand, and on a setting that no approval lets through
 * (`ComposeForbidden`).
 */
export function rawRisks(text: string): Array<string> {
  const tagProblem = yamlTagOrDirectiveProblem(text);
  if (tagProblem !== null) throw new Error(tagProblem);
  let document: unknown;
  try {
    document = Bun.YAML.parse(text);
  } catch (error) {
    throw new Error(`the Compose file is no valid YAML: ${(error as Error).message}`);
  }
  if (!isRecord(document)) throw new Error("a Compose file must be one YAML mapping");
  const services = record(document["services"]);
  // Bun expands merge keys; one that stays is a form that Compose may read differently.
  if ("<<" in document || Object.values(services).some((service) => "<<" in record(service)))
    throw new Error("a Compose file has a merge key that does not expand (K-818)");
  assertNotForbidden(document);
  const risks: Array<string> = [];
  if ("include" in document) risks.push("include");
  if (Object.values(services).some((service) => "extends" in record(service))) risks.push("extends");
  return risks;
}

/** The risks that no exact entry of `allowed` approves, sorted. */
export const unapproved = (risks: Iterable<string>, allowed: readonly string[]): Array<string> =>
  [...new Set(risks)].filter((risk) => !allowed.includes(risk)).sort();
