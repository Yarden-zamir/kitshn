// The app host of the daemon: what every app of a machine shares, whatever its driver (`compose` in Docker, `service`
// as a supervised process). Each app has a folder under `apps/<cardId>` with its data, logs and params file, a socket
// folder that kitshn serves it from, and the kitshn variables of K-822: the Access values of its card, its recipe key
// and environment, and those folders. The driver adds what is its own (slots and releases for Compose, the restart
// policy for a service).
import type { CardId } from "@kitshn/core/client";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { Agent } from "node:http";
import { type LookupFunction, connect, type Socket } from "node:net";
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
    // Resolving the whole path would hide the hop count and links that leave the folder and come back.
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

/** Linux `O_PATH` (identical 0o10000000 / 0x200000 on x86_64 and arm64) pins a socket inode without opening it. */
const LINUX_O_PATH = 0x200000;

let darwinPeerPathLoader: Promise<((fd: number) => string | null) | null> | null = null;

/** Lazy macOS `getpeername(2)` reader: returns the listening socket's bound `sun_path` before any byte is written. */
function loadDarwinPeerPath(): Promise<((fd: number) => string | null) | null> {
  if (darwinPeerPathLoader !== null) return darwinPeerPathLoader;
  darwinPeerPathLoader = (async () => {
    if (process.platform !== "darwin") return null;
    try {
      const { dlopen, FFIType, ptr } = await import("bun:ffi");
      const lib = dlopen("libSystem.B.dylib", {
        getpeername: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      return (fd: number): string | null => {
        const buf = new Uint8Array(128);
        const len = new Uint32Array([buf.length]);
        if (lib.symbols.getpeername(fd, ptr(buf), ptr(len)) !== 0 || len[0]! <= 2) return null;
        // On macOS `sockaddr_un` is `{ uint8_t sun_len; sa_family_t sun_family; char sun_path[104]; }`.
        const raw = new TextDecoder().decode(buf.subarray(2, len[0]!));
        const nul = raw.indexOf("\0");
        return nul >= 0 ? raw.slice(0, nul) : raw;
      };
    } catch {
      return null;
    }
  })();
  return darwinPeerPathLoader;
}

/**
 * K-818: connects to an app's Unix domain socket without symlink TOCTOU races.
 * - On Linux, opens the verified socket with `O_PATH | O_NOFOLLOW`, verifies `fstat(fd).isSocket()`, and connects to
 *   `/proc/self/fd/<fd>` so an unlink+symlink swap after `lstat` cannot redirect the connect.
 * - On macOS, connects to the verified path and verifies the connected peer's bound `sun_path` via `getpeername(2)`
 *   before resolving (before any byte is written), destroying the socket immediately if a symlink swap escaped the
 *   app's socket folder.
 */
export async function connectSafeUnixSocket(socketPath: string): Promise<Socket> {
  const verified = safeUnixSocketPath(socketPath);
  if (verified === null) throw new Error("socket is missing or leaves its socket folder");
  const folder = realpathSync(dirname(socketPath));

  if (process.platform === "linux") {
    const fd = openSync(verified, LINUX_O_PATH | constants.O_NOFOLLOW);
    let closed = false;
    const closeFd = () => {
      if (closed) return;
      closed = true;
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    };
    try {
      if (!fstatSync(fd).isSocket()) {
        closeFd();
        throw new Error("pinned path is not a Unix socket");
      }
      // Verify the pinned kernel path against the app's socket folder: O_NOFOLLOW protects only the final component,
      // so without checking `/proc/self/fd/<fd>`, a parent-directory symlink swap could redirect the open outside.
      const realFdPath = readlinkSync(`/proc/self/fd/${fd}`);
      if (realFdPath.endsWith(" (deleted)") || !realFdPath.startsWith(folder + sep)) {
        closeFd();
        throw new Error("Unix socket escaped its socket folder");
      }
      return await new Promise<Socket>((resolveSocket, rejectSocket) => {
        const sock = connect({ path: `/proc/self/fd/${fd}` });
        const onError = (error: Error) => {
          closeFd();
          rejectSocket(error);
        };
        sock.once("error", onError);
        sock.once("connect", () => {
          sock.removeListener("error", onError);
          closeFd();
          resolveSocket(sock);
        });
      });
    } catch (error) {
      closeFd();
      throw error;
    }
  }

  const peerPathOf = process.platform === "darwin" ? await loadDarwinPeerPath() : null;
  return await new Promise<Socket>((resolveSocket, rejectSocket) => {
    const sock = connect({ path: verified });
    const onError = (error: Error) => rejectSocket(error);
    sock.once("error", onError);
    sock.once("connect", () => {
      sock.removeListener("error", onError);
      if (process.platform === "darwin") {
        const fd = (sock as unknown as { _handle?: { fd?: number } })._handle?.fd;
        const peer = typeof fd === "number" && fd >= 0 && peerPathOf !== null ? peerPathOf(fd) : null;
        if (peer === null || !peer.startsWith("/")) {
          sock.destroy();
          rejectSocket(new Error("could not verify Unix socket peer path"));
          return;
        }
        try {
          const norm = join(realpathSync(dirname(peer)), basename(peer));
          if (!norm.startsWith(folder + sep)) {
            sock.destroy();
            rejectSocket(new Error("Unix socket peer escaped its socket folder"));
            return;
          }
        } catch {
          sock.destroy();
          rejectSocket(new Error("Unix socket peer path could not be resolved"));
          return;
        }
      }
      resolveSocket(sock);
    });
  });
}

const lookup: LookupFunction = (_host, _options, done) =>
  done(null, [
    { address: "127.0.0.1", family: 4 },
    { address: "::1", family: 6 },
  ]);
/**
 * How to connect to a port that a person names. A dev server can listen on the IPv6 loopback address alone, as Vite does
 * on macOS. 127.0.0.1 always comes first: else another user of the machine could take the place of a server there by
 * listening on the other address. The long time keeps a busy server from losing its connection to that address.
 */
export const loopback = (port: number) =>
  ({
    host: "localhost",
    port,
    lookup,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 30_000,
  }) as const;

/** One-shot `http.Agent` that hands `http.request` an already-connected, verified Unix socket. */
export function safeUnixAgent(socket: Socket): Agent {
  const agent = new Agent({ keepAlive: false });
  (agent as unknown as { createConnection: () => Socket }).createConnection = () => socket;
  return agent;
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
  options: { readonly validateComposeEnv?: boolean } = {},
): Record<string, string> {
  if (options.validateComposeEnv !== false) {
    for (const name of Object.keys(env)) {
      const problem = composeEnvProblem(name);
      if (problem !== null) throw new Error(`env.${name}: ${problem}.`);
    }
  }
  const teamDomain = access?.teamDomain ?? null;
  const audiences = access?.audiences(cardId) ?? [];
  const hookClientId = access?.hookClientId(cardId) ?? null;
  return {
    ...(teamDomain !== null && teamDomain !== "" && audiences.length > 0
      ? {
          KITSHN_ACCESS_TEAM_DOMAIN: teamDomain,
          KITSHN_ACCESS_AUDIENCES: audiences.map((each) => each.aud).join(","),
          ...(hookClientId === null ? {} : { KITSHN_HOOK_CLIENT_ID: hookClientId }),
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
