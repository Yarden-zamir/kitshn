// The end of two connections that carry one stream: a visitor and an app, or a caller and a Session.
import type { Socket } from "node:net";

/** A side that takes nothing for this long is gone. */
const IDLE_MS = 60_000;
/** What an app may still send once its visitor left. A download would go on to nobody. */
const UNHEARD_BYTES = 16 * 1024 * 1024;

const pairs = new WeakMap<Socket, Socket>();
/** What still waits here. Bun writes all of it as one piece, so `writableLength` stays the same until the last byte. */
const waiting = (socket: Socket) =>
  (socket as unknown as { _handle?: { writeQueueSize?: number } | null })._handle?.writeQueueSize ??
  socket.writableLength;

/**
 * Ends both sides together. A side that finished, or broke off, can still have bytes on their way, so the other one gets
 * all of them before it closes. But when this process closed a side (`destroy`), the other one closes at once. Whoever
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
        ? leave(from, to, idleMs, to === app ? UNHEARD_BYTES : Infinity)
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
function leave(from: Socket, to: Socket, idleMs: number, most: number) {
  if (to.destroyed) return;
  to.unpipe(from);
  to.end();
  // It reads on: a socket that closes with unread bytes in it resets the connection, and then the rest gets lost.
  let unheard = 0;
  to.on("data", ({ length }: Buffer) => {
    if ((unheard += length) > most) to.destroy();
  });
  to.resume();
  let waits = waiting(to);
  let since = performance.now();
  const look = setInterval(() => {
    const now = waiting(to);
    if (now !== waits) [waits, since] = [now, performance.now()];
    else if (performance.now() - since >= idleMs) to.destroy();
  }, idleMs / 12);
  look.unref();
  to.once("close", () => clearInterval(look));
}
