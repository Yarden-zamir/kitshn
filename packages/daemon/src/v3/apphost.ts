// The app host of the daemon: what every app of a machine shares, whatever its driver (`compose` in Docker, `service`
// as a supervised process). Each app has a folder under `apps/<cardId>` with its data, logs and params file, a socket
// folder that kitshn serves it from, and the kitshn variables of K-822: the Access values of its card, its recipe key
// and environment, and those folders. The driver adds what is its own (slots and releases for Compose, the restart
// policy for a service).
import type { CardId } from "@kitshn/core/client";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { AccessTable } from "./grants.ts";
import { composeEnvProblem } from "./protocol.ts";

/** The socket that an app serves when it has no port (K-607). */
export const APP_SOCKET = "default.sock";

export const appFolderOf = (data: string, cardId: CardId) => join(data, "apps", cardId);

const shortName = (cardId: CardId) => createHash("sha256").update(cardId).digest("hex").slice(0, 16);

/** K-607: short and fixed in length, so the socket path fits the 104-byte limit of macOS. */
export const appSocketFolder = (data: string, cardId: CardId) => join(data, "s", shortName(cardId));

/** The socket that a card calls its `proxy` cards on (`$KITSHN_MESH_SOCKET`, `CardMeshSockets` of mesh.ts). */
export const MESH_SOCKET = "mesh.sock";
/** Fixed read-only mount target inside Compose containers, so containers never learn the host user or data layout. */
export const MESH_CONTAINER_DIR = "/run/kitshn";
export const MESH_CONTAINER_SOCKET = `${MESH_CONTAINER_DIR}/${MESH_SOCKET}`;

/**
 * The folder of a card's own mesh socket, as short as its socket folder. It is apart from the socket folder, which a
 * Compose remove deletes, because the daemon serves the socket for as long as the grant table names the card.
 */
export const meshSocketFolder = (data: string, cardId: CardId) => join(data, "m", shortName(cardId));

export const meshSocketOf = (data: string, cardId: CardId) =>
  join(meshSocketFolder(data, cardId), MESH_SOCKET);

/**
 * Creates the folder of a card's own mesh socket. A container mounts it, so it must exist before `up`, or Docker
 * creates it as root. Others may search it (0755): a container user of rootless Docker is another user.
 */
export function prepareMeshFolder(data: string, cardId: CardId): string {
  const folder = meshSocketFolder(data, cardId);
  mkdirSync(folder, { recursive: true });
  if (process.platform !== "win32") chmodSync(folder, 0o755);
  return folder;
}

/** Creates the folders of an app, with a socket folder that a container can write (needed for rootless Docker). */
export function prepareAppFolders(data: string, cardId: CardId) {
  const folder = appFolderOf(data, cardId);
  const dataDir = join(folder, "data");
  const logDir = join(folder, "logs");
  const paramsFile = join(folder, "params.env");
  const socketsRoot = join(data, "s");
  const sockets = appSocketFolder(data, cardId);
  mkdirSync(folder, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  mkdirSync(sockets, { recursive: true });
  if (!existsSync(paramsFile)) writeFileSync(paramsFile, "", { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(socketsRoot, 0o775);
    chmodSync(sockets, 0o777);
  }
  return { folder, dataDir, logDir, paramsFile, sockets };
}

export type AppFolders = ReturnType<typeof prepareAppFolders>;

/**
 * K-818: verifies a Unix socket path before the daemon connects to it as the daemon user. Accepts only a real Unix
 * socket at `socketPath`, or a symlink (such as kitshn's blue/green `<slot>/default.sock`) whose real target stays
 * strictly inside `dirname(socketPath)` and is itself a real Unix socket. Refuses symlinks escaping the app's socket
 * folder (for example to `/var/run/docker.sock` or `link.sock`).
 */
export function safeUnixSocketPath(socketPath: string): string | null {
  try {
    const stat = lstatSync(socketPath);
    if (stat.isSocket()) return socketPath;
    if (!stat.isSymbolicLink()) return null;
    // Resolve parent directories rather than calling `realpathSync` on the socket itself: macOS/Bun returns
    // `EOPNOTSUPP` when `realpathSync` tries to open a Unix socket.
    const folder = realpathSync(dirname(socketPath));
    let cur = socketPath;
    for (let hops = 0; hops < 8; hops += 1) {
      const raw = resolve(dirname(cur), readlinkSync(cur));
      const next = join(realpathSync(dirname(raw)), basename(raw));
      if (!next.startsWith(folder + sep)) return null;
      const nextStat = lstatSync(next);
      if (nextStat.isSocket()) return next;
      if (!nextStat.isSymbolicLink()) return null;
      cur = next;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * K-822: the variables of an app: its Access values, its own `env`, then the kitshn values, which win over `env`. The
 * Access values come from the table that the Worker pushes, so each start reads the current ones. The socket folder and
 * the port are those of the slot that the app starts in (a Compose slot, or the one folder of a service).
 */
export function appEnv(
  access: AccessTable | undefined,
  cardId: CardId,
  folders: AppFolders,
  recipe: { readonly recipeKey?: string | undefined; readonly environment?: string | undefined },
  env: Readonly<Record<string, string>>,
  slot: { readonly socketDir: string; readonly port: number | null },
): Record<string, string> {
  for (const name of Object.keys(env)) {
    const problem = composeEnvProblem(name);
    if (problem !== null) throw new Error(`env.${name}: ${problem}.`);
  }
  const teamDomain = access?.teamDomain ?? null;
  const audiences = access?.audiences(cardId) ?? [];
  return {
    ...(teamDomain !== null && teamDomain !== "" && audiences.length > 0
      ? {
          KITSHN_ACCESS_TEAM_DOMAIN: teamDomain,
          KITSHN_ACCESS_AUDIENCES: audiences.map((each) => each.aud).join(","),
        }
      : {}),
    ...env,
    ...(recipe.recipeKey === undefined ? {} : { KITSHN_RECIPE: recipe.recipeKey }),
    ...(recipe.environment === undefined ? {} : { KITSHN_ENVIRONMENT: recipe.environment }),
    KITSHN_DEPLOYMENT: cardId,
    KITSHN_SOCKET_DIR: slot.socketDir,
    KITSHN_DEFAULT_SOCKET: join(slot.socketDir, APP_SOCKET),
    ...(slot.port === null ? {} : { KITSHN_PORT: String(slot.port) }),
    KITSHN_DATA_DIR: folders.dataDir,
    KITSHN_LOG_DIR: folders.logDir,
    KITSHN_PARAMS_FILE: folders.paramsFile,
  };
}
