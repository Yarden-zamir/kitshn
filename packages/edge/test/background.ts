import { runInDurableObject } from "cloudflare:test";

/** The work that an object does after it answered: its `waitUntil` tasks, and what `track` adds. */
export class Background {
  private readonly running = new Set<Promise<unknown>>();

  constructor(ctx: DurableObjectState) {
    const waitUntil = ctx.waitUntil.bind(ctx);
    ctx.waitUntil = (task) => waitUntil(this.track(task));
  }

  track<T>(task: Promise<T>): Promise<T> {
    const done: Promise<unknown> = task.then(
      () => this.running.delete(done),
      () => this.running.delete(done),
    );
    this.running.add(done);
    return task;
  }

  async done(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }
}

const watched = new WeakMap<DurableObjectState, Background>();

/**
 * Tracks the `waitUntil` tasks that a production object starts from now on. The result waits for them: use it instead
 * of a sleep before an exact comparison. `TestKitshnV3` has its own `backgroundDone()`.
 */
export async function watchBackground(stub: DurableObjectStub<undefined>): Promise<() => Promise<void>> {
  const background = () =>
    runInDurableObject(stub, (_, ctx) => {
      if (!watched.has(ctx)) watched.set(ctx, new Background(ctx));
      return watched.get(ctx)!;
    });
  await background();
  return () => runInDurableObject(stub, (_, ctx) => watched.get(ctx)?.done());
}

let fences = 0;
/**
 * Resolves when the test daemon has every message that the object sent it so far. A refused `state-set` changes
 * nothing, and its answer comes last on the socket. Use it instead of a sleep before "no such message arrived".
 */
export async function received(socket: WebSocket): Promise<void> {
  const requestId = `received-${++fences}`;
  const answered = new Promise<void>((resolve) => {
    const listen = (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      if ((JSON.parse(event.data) as { requestId?: string }).requestId !== requestId) return;
      socket.removeEventListener("message", listen);
      resolve();
    };
    socket.addEventListener("message", listen);
  });
  socket.send(
    JSON.stringify({ type: "state-set", requestId, plugin: "test", blob: null, expectedRev: "none" }),
  );
  await answered;
}
