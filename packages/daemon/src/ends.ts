// The end of two connections that carry one stream: a visitor and an app, or a caller and a Session.
import { dlopen, ptr } from "bun:ffi";
import type { Socket } from "node:net";

/** A side that takes nothing for this long is gone. */
const IDLE_MS = 60_000;
/** What an app may still send once its visitor left. A download would go on to nobody. */
const UNHEARD_BYTES = 16 * 1024 * 1024;

/** How often a broken stream looks whether its other side has everything. */
const LOOK_MS = 50;

const pairs = new WeakMap<Socket, Socket>();
const mac = process.platform === "darwin";
const [count, size] = [new Int32Array(1), new Uint32Array(1)];
/** Asks the system how many bytes of a connection the other computer did not confirm yet. Null: it cannot say. */
const askSystem = (() => {
  try {
    if (mac) {
      const args = ["i32", "i32", "i32", "ptr", "ptr"] as const;
      const c = dlopen("libSystem.dylib", { getsockopt: { args, returns: "i32" } }).symbols;
      // SOL_SOCKET, SO_NWRITE
      return (fd: number) => ((size[0] = 4), c.getsockopt(fd, 0xffff, 0x1024, ptr(count), ptr(size)));
    }
    if (process.platform !== "linux") return null;
    const c = dlopen("libc.so.6", { ioctl: { args: ["i32", "u64", "ptr"], returns: "i32" } }).symbols;
    // SIOCOUTQ
    return (fd: number) => c.ioctl(fd, 0x5411, ptr(count));
  } catch {
    return null;
  }
})();
/**
 * What did not reach the other side yet, here and in the system. Bun writes all that waits here as one piece, so
 * `writableLength` stays the same until the last byte.
 */
function waiting(socket: Socket): number {
  const handle = (socket as unknown as { _handle?: { fd?: number; writeQueueSize?: number } | null })._handle;
  const known = askSystem !== null && (handle?.fd ?? -1) >= 0 && askSystem(handle!.fd!) === 0;
  return (handle?.writeQueueSize ?? socket.writableLength) + (known ? count[0]! : 0);
}

/**
 * Ends both sides together. A side that finished, or broke off, can still have bytes on their way, so the other one gets
 * all of them before it closes. After a side that broke off, it closes with a reset, as nothing else says that a file over
 * plain TCP is not complete. But when this process closed a side (`destroy`), the other one closes at once. Whoever
 * takes the access away calls `cut`, and keeps the stream in its list until `onceOver`: a visitor who left can still have
 * bytes on their way to the app.
 */
export function endTogether(visitor: Socket, app: Socket, idleMs = IDLE_MS): void {
  if (pairs.get(visitor) === app) return;
  pairs.set(visitor, app);
  for (const [from, to] of [
    [visitor, app],
    [app, visitor],
  ] as const) {
    let broke = from.errored != null;
    from.on("error", () => {
      broke = true;
      from.destroy();
    });
    // One that ended already has its last word on the way, such as a 502.
    const closed = () =>
      from.readableEnded || broke || to.writableEnded
        ? leave(
            from,
            to,
            idleMs,
            to === app ? UNHEARD_BYTES : Infinity,
            broke && !from.readableEnded && !to.writableEnded,
          )
        : void to.destroy();
    if (from.destroyed) closed();
    else from.once("close", closed);
  }
}

/** Closes both sides at once, also when the visitor left already. */
export function cut(visitor: Socket): void {
  visitor.destroy();
  pairs.get(visitor)?.destroy();
}

/** Calls `over` once the visitor and its app are gone, and no byte of the stream goes anywhere. */
export function onceOver(visitor: Socket, over: () => void): void {
  visitor.once("close", () => {
    const app = pairs.get(visitor);
    if (app === undefined || app.destroyed) over();
    else app.once("close", over);
  });
}

/** Closes `to` once it has what is on its way. */
function leave(from: Socket, to: Socket, idleMs: number, most: number, broke: boolean) {
  if (to.destroyed) return;
  to.unpipe(from);
  // On a Unix socket this is a normal end.
  const resets = broke && askSystem !== null;
  if (!resets) to.end();
  // It reads on: a socket that closes with unread bytes in it resets the connection, and then the rest gets lost.
  let unheard = 0;
  to.on("data", ({ length }: Buffer) => {
    if ((unheard += length) > most) to.destroy();
  });
  to.resume();
  let waits = waiting(to);
  let since = performance.now();
  const look = setInterval(
    () => {
      const now = waiting(to);
      if (resets && now === 0) return void to.resetAndDestroy();
      if (now !== waits) [waits, since] = [now, performance.now()];
      else if (performance.now() - since >= idleMs) to.destroy();
    },
    resets ? LOOK_MS : idleMs / 12,
  );
  look.unref();
  to.once("close", () => clearInterval(look));
}
