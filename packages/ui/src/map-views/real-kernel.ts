// The kernel that an update puts online, next to the page: the real Worker and its Durable Object on `bun:sqlite`, with the
// people, cards and combined approvals of the edge tests. A page test that sends its calls here meets every check of the
// real addresses, which a demo never does.
import { mock } from "bun:test";
import { Database } from "bun:sqlite";
import { afterAll } from "vitest";
import * as native from "undici";
import type { RealKernel } from "./view-kernel.contract.test.tsx";

void mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {},
  // As in the edge tests (vitest.config.ts).
  env: {
    KITSHN_ZONE: "example.com",
    KITSHN_VERSION: "3.0.1",
    KITSHN_STORES_KEY: "test-stores-key-with-at-least-32-characters",
  },
}));
// The page classes of happy-dom hide `set-cookie`, as a browser does. A Worker sets it.
const { Request, Response, Headers, FormData } = native;
const ofPage = {
  Request: globalThis.Request,
  Response: globalThis.Response,
  Headers: globalThis.Headers,
  FormData: globalThis.FormData,
};
Object.assign(globalThis, {
  WebSocketRequestResponsePair: class {},
  Request,
  Response,
  Headers,
  FormData,
});
// Another file can run in the same process after this one.
afterAll(() => void Object.assign(globalThis, ofPage));
void mock.module("cloudflare:test", () => ({
  runInDurableObject: () => Promise.reject(new Error("Not here.")),
}));

type Value = string | number | null | ArrayBuffer | Uint8Array;
/** SQLite gives a view on its bytes, and the storage of a Durable Object gives the bytes. */
const plain = (row: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      value instanceof Uint8Array
        ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
        : value,
    ]),
  );

/** What the kernel uses of its Durable Object. An alarm is only noted, and a live connection never comes. */
function durableState(): DurableObjectState {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  const total = () => {
    const count = db.prepare("SELECT total_changes() AS n");
    const [row] = count.all() as { n: number }[];
    count.finalize();
    return row!.n;
  };
  const exec = (text: string, ...args: Value[]) => {
    const before = total();
    const statement = db.prepare(text);
    const bound = args.map((each) => (each instanceof ArrayBuffer ? new Uint8Array(each) : each));
    const rows = (statement.all(...(bound as never[])) as Record<string, unknown>[]).map(plain);
    statement.finalize();
    const rowsWritten = total() - before;
    let at = 0;
    return {
      toArray: () => rows,
      one() {
        if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}`);
        return rows[0];
      },
      raw: () => rows.map((row) => Object.values(row))[Symbol.iterator](),
      next: () => (at < rows.length ? { done: false, value: rows[at++] } : { done: true, value: undefined }),
      columnNames: rows[0] ? Object.keys(rows[0]) : [],
      rowsRead: rows.length,
      rowsWritten,
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  };
  let alarm: number | null = null;
  const kept = new Map<string, unknown>();
  return {
    id: { toString: () => "home", name: "home" },
    storage: {
      sql: { exec, databaseSize: 0 },
      transactionSync: <T>(body: () => T): T => db.transaction(body)(),
      getAlarm: async () => alarm,
      setAlarm: async (at: number | Date) => void (alarm = Number(at)),
      deleteAlarm: async () => void (alarm = null),
      get: async (key: string) => kept.get(key),
      put: async (key: string, value: unknown) => void kept.set(key, value),
      delete: async (key: string) => kept.delete(key),
      sync: async () => {},
    },
    waitUntil: () => {},
    blockConcurrencyWhile: <T>(work: () => Promise<T>) => work(),
    getWebSockets: () => [],
    getTags: () => [],
    acceptWebSocket: () => {},
    setWebSocketAutoResponse: () => {},
    setHibernatableWebSocketEventTimeout: () => {},
    abort: () => {},
  } as unknown as DurableObjectState;
}

/** A kitshn with combined approvals on, and the browser of its owner. */
export async function realKernel(): Promise<RealKernel> {
  const { fixture } = await import("../../../edge/test/two-approvals.ts");
  const { putCard, putRoom } = await import("../../../edge/src/v3/db/store.ts");
  const { card } = await import("../../../edge/src/v3/db/testkit.ts");
  const { KITSHN_ROOM_ID } = await import("@kitshn/core");
  const { sql, browser, share, shareAll } = await fixture(durableState(), "");
  putRoom(sql, { id: "folder", name: "Folder", parentRoomId: "garden" });
  putCard(sql, card("note", { roomId: "garden" }));
  const ring = { title: "Ring", level: "use", run: ["true"] };
  putCard(sql, card("bell", { roomId: "garden", placeId: "box", capabilities: { actions: { ring } } }));
  return {
    owner: await browser("owner"),
    asksFirst: (view, free) =>
      void shareAll([
        { id: view, targetId: KITSHN_ROOM_ID, who: view, requirements: [{ kind: "page" }] },
        ...(free ?? []).map((targetId) => ({
          id: `${view}-${targetId}`,
          targetId,
          who: view,
          requirements: [],
          ...(targetId === "shed" ? {} : { targetKind: "card" }),
        })),
      ]),
    kimHolds: async (targetId, more) => {
      const { requirements = [], ...grant } = more;
      share(requirements as never, { who: "kim", targetId, targetKind: "room", ...grant });
      return browser("kim");
    },
  };
}
