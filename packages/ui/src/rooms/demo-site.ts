import { maybeLook } from "./face.ts";
// The `site` plugin ops of `?demo=1`: the Active Site config of `trek-site` and its data, held in memory, so the Active
// Site tab shows rows, state, deliveries and a SQL answer with no Worker.
import type { CardId, GraphInput } from "@kitshn/core/client";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import type {
  ActiveConfig,
  EntryView,
  HookDelivery,
  KvEntry,
  Json,
  QueryResult,
  SiteChange,
  SiteRow,
  SitesSource,
  WaitingWork,
} from "../viewers/active-site.ts";

const MINUTE = 60_000;
const MB = 1_000_000;
const RIFFLE = "riffle" as CardId;
const SECRETS = "secrets" as CardId;

/** The Active Site config of the demo site: every feature, so each section of the tab has something to show. */
export const DEMO_ACTIVE: ActiveConfig = {
  state: true,
  kv: true,
  live: true,
  collections: {
    guestbook: {
      rules: { read: "view", create: "use", update: "author | control", delete: "author | control" },
    },
    signups: {
      rules: { read: "control", create: "view", update: "control", delete: "control" },
      indexes: ["day"],
    },
  },
  queries: {
    "signups-per-day": {
      level: "control",
      sql: "SELECT json_extract(data, '$.day') AS day, count(*) AS n FROM rows WHERE collection = 'signups' GROUP BY day",
    },
  },
  uploads: { enabled: true, maxBytes: 20 * MB },
  hooks: {
    signup: {
      target: { kind: "card", cardId: RIFFLE, path: "/api/signup" },
      delivery: "queue",
      grantedBy: "you",
    },
    weather: {
      target: { kind: "external", urlStore: { storeId: SECRETS, key: "WEATHER_URL" } },
      envelope: "raw",
      grantedBy: "you",
    },
  },
  ops: { "restart-riffle": { cardId: RIFFLE, op: "compose.restart", level: "control", grantedBy: "you" } },
  inbound: {
    "form-in": {
      auth: { secretStore: { storeId: SECRETS, key: "FORM_SECRET" } },
      target: { kind: "collection", collection: "signups" },
      grantedBy: "you",
    },
  },
  notify: { enabled: true, recipients: ["you", "dana"] },
  crons: { "nightly-digest": { schedule: "0 6 * * *", hook: "signup" } },
};

const row = (
  collection: string,
  id: string,
  data: Record<string, Json>,
  by: string | null,
  ago: number,
): SiteRow => ({
  collection,
  id,
  data,
  version: 1,
  createdBy: by,
  createdAt: Date.now() - ago,
  updatedAt: Date.now() - ago,
});

const delivery = (
  id: string,
  status: HookDelivery["status"],
  attempts: number,
  lastStatus: number | null,
  lastError: string | null,
  ago: number,
): HookDelivery => ({
  id,
  hook: "signup",
  status,
  attempts,
  maxAttempts: 10,
  nextRetryAt: status === "retrying" ? Date.now() + 4 * MINUTE : null,
  targetCard: "riffle",
  targetPlace: "studio",
  lastStatus,
  lastError,
  createdBy: "dana@example.com",
  createdAt: Date.now() - ago,
  updatedAt: Date.now() - ago,
});

export interface DemoSitesOptions {
  readonly wait: () => Promise<unknown>;
  readonly graph: () => GraphInput;
  readonly paused: () => boolean;
  /** Writes `active` into the card body as a recorded change, as the Worker does. */
  readonly configure: (cardId: CardId, active: ActiveConfig) => void;
  /** Puts a change of the time into History. */
  readonly record: (cardId: CardId, summary: string) => void;
  /** Tells open tabs that something moved, as the Worker does after each step. */
  readonly changed: () => void;
}

const DAY = 24 * 60 * MINUTE;
/** How long the demo app stays in each step while its time changes. */
const STEP_MS = 1_600;
/** The work that waited in the demo app at every earlier time. */
const demoWaiting = (to: number): WaitingWork[] => [
  {
    id: "w-1",
    kind: "call",
    name: "signup",
    since: to - 2 * MINUTE,
    targetCard: "riffle",
    fate: to + 3 * MINUTE,
  },
  { id: "w-2", kind: "schedule", name: "signup", since: to - MINUTE, targetCard: "riffle", fate: "unsure" },
  { id: "w-3", kind: "event", name: "guestbook", since: to - MINUTE / 2, targetCard: null, fate: "unsent" },
];

export function demoSites({
  wait,
  graph,
  paused,
  configure,
  record,
  changed,
}: DemoSitesOptions): SitesSource {
  const state = new Map<string, KvEntry>([
    [
      "trek-site",
      {
        value: { trip: "Dolomites 2027", days: 9, packed: ["boots", "map", "stove"] },
        version: 7,
        updatedAt: Date.now() - 12 * MINUTE,
        updatedBy: "dana@example.com",
      },
    ],
  ]);
  let rows: SiteRow[] = [
    row("guestbook", "r-01", { name: "Sam", note: "Count me in for day 3!" }, "sam@example.com", 40 * MINUTE),
    row(
      "guestbook",
      "r-02",
      { name: "Dana", note: "Bringing the stove." },
      "dana@example.com",
      3 * 60 * MINUTE,
    ),
    row("signups", "s-01", { day: 1, email: "lee@example.org" }, null, 20 * MINUTE),
    row("signups", "s-02", { day: 1, email: "kim@example.org" }, null, 90 * MINUTE),
    row("signups", "s-03", { day: 2, email: "ray@example.org" }, null, 5 * 60 * MINUTE),
  ];
  let deliveries: HookDelivery[] = [
    delivery("d-104", "retrying", 3, 503, "riffle answered 503 Service Unavailable", 2 * MINUTE),
    delivery("d-103", "queued", 0, null, null, MINUTE),
    delivery("d-102", "delivered", 1, 200, null, 25 * MINUTE),
    delivery("d-100", "completed", 1, 200, null, 45 * MINUTE),
    delivery("d-101", "failed", 10, null, "riffle is offline", 26 * 60 * MINUTE),
  ];

  /** The change of the time, and the rows that its Undo brings back. */
  let change: { last: SiteChange; before: SiteRow[] } | null = null;
  let waiting: WaitingWork[] = [];
  const closed = () => change !== null && ["closing", "restoring", "checking"].includes(change.last.state);
  /** The steps of the Worker, on a timer. */
  const changeTime = async (cardId: CardId, kind: "back" | "undo", to: number, then: SiteRow[]) => {
    const now = Date.now();
    record(
      cardId,
      `site.${kind === "back" ? "go_back" : "undo_go_back"} ${cardId} ${new Date(to).toISOString()}`,
    );
    const base: SiteChange = {
      change: (change?.last.change ?? 0) + 1,
      kind,
      state: "closing",
      to,
      by: "you",
      startedAt: now,
      endedAt: null,
      undo: null,
      problem: null,
      shapeProblem: null,
      missing: null,
    };
    const before = rows;
    change = { last: base, before };
    for (const state of ["restoring", "checking"] as const) {
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
      change = { last: { ...base, state }, before };
      changed();
    }
    await new Promise((resolve) => setTimeout(resolve, STEP_MS));
    rows = then;
    waiting = kind === "back" ? demoWaiting(to) : [];
    change = {
      last: {
        ...base,
        state: kind === "back" ? "open" : "undone",
        endedAt: Date.now(),
        undo: kind === "back" ? { at: now, until: now + 30 * DAY } : null,
        missing: kind === "back" ? { names: ["hut-booking.pdf"], count: 1 } : { names: [], count: 0 },
      },
      before,
    };
    changed();
  };

  /** A site card of the demo map, as the plugin reads it: a missing card or a pause refuses. */
  const site = (cardId: CardId) => {
    if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to change a site.");
    const found = graph().cards.find((each) => each.id === cardId);
    if (maybeLook(found) !== "site") throw new PluginOpRefused(`No site card ${cardId}.`);
    if (closed()) throw new PluginOpRefused("The app changes its time now. Try again when it is open.");
    return found;
  };
  const kv = (cardId: CardId): EntryView =>
    state.get(cardId) ?? { value: null, version: 0, updatedAt: null, updatedBy: null };
  const stored = (cardId: CardId) => state.get(cardId);

  return {
    async configure(cardId, active) {
      await wait();
      site(cardId);
      configure(cardId, active);
    },
    async kvGet(cardId) {
      await wait();
      site(cardId);
      return kv(cardId);
    },
    async kvSet(cardId, _key, value) {
      await wait();
      site(cardId);
      const next = {
        value,
        version: kv(cardId).version + 1,
        updatedAt: Date.now(),
        updatedBy: "you@example.com",
      };
      state.set(cardId, next);
      return next;
    },
    async rows(cardId, query) {
      await wait();
      site(cardId);
      const where = Object.entries(query.where ?? {});
      return {
        rows: rows.filter(
          (each) =>
            each.collection === query.collection &&
            where.every(([field, value]) => each.data[field] === value),
        ),
        cursor: null,
      };
    },
    async deleteRow(cardId, collection, id) {
      await wait();
      site(cardId);
      rows = rows.filter((each) => !(each.collection === collection && each.id === id));
    },
    async sql(cardId, sql) {
      await wait();
      site(cardId);
      return demoSql(rows, sql);
    },
    async uploadStats(cardId) {
      await wait();
      site(cardId);
      return { count: 14, totalBytes: 38 * MB };
    },
    async deliveries(cardId) {
      await wait();
      site(cardId);
      return deliveries;
    },
    async replay(cardId, deliveryId) {
      await wait();
      site(cardId);
      const found = deliveries.find((each) => each.id === deliveryId);
      if (
        found === undefined ||
        (found.status !== "delivered" && found.status !== "completed" && found.status !== "failed")
      )
        throw new PluginOpRefused(`${cardId} has no delivered, completed or failed hook call ${deliveryId}.`);
      const next: HookDelivery = {
        ...found,
        status: "queued",
        attempts: 0,
        lastStatus: null,
        lastError: null,
        updatedAt: Date.now(),
      };
      deliveries = [next, ...deliveries.filter((each) => each.id !== deliveryId)];
      return next;
    },
    async time() {
      await wait();
      return { unable: null, earliest: Date.now() - 30 * DAY, last: change?.last ?? null };
    },
    async goBack(cardId, to) {
      await wait();
      site(cardId);
      // The row that someone deleted by mistake.
      const lost = row(
        "guestbook",
        "r-03",
        { name: "Lee", note: "I bring the map." },
        null,
        Date.now() - to + DAY,
      );
      void changeTime(cardId, "back", to, [...rows.filter((each) => each.createdAt <= to), lost]);
    },
    async undoGoBack(cardId, id) {
      await wait();
      site(cardId);
      if (change?.last.change !== id || change.last.undo === null)
        throw new PluginOpRefused("There is nothing to undo here any more.");
      void changeTime(cardId, "undo", change.last.undo.at, change.before);
    },
    async waiting(cardId) {
      await wait();
      site(cardId);
      return waiting;
    },
    async decideWaiting(cardId, id) {
      await wait();
      site(cardId);
      waiting = waiting.filter((each) => each.id !== id);
    },
    async exportData(cardId) {
      await wait();
      site(cardId);
      const entry = stored(cardId);
      return {
        version: 1,
        kv:
          entry === undefined
            ? []
            : [
                {
                  scope: "shared",
                  key: "state",
                  value: entry.value,
                  version: entry.version,
                  updatedAt: entry.updatedAt,
                  updatedBy: entry.updatedBy,
                },
              ],
        rows,
        uploads: [],
      };
    },
    async importData(cardId, snapshot) {
      await wait();
      site(cardId);
      if (snapshot.rows !== undefined) rows = [...snapshot.rows];
      const imported = snapshot.kv?.find((each) => each.scope === "shared" && each.key === "state");
      if (snapshot.kv !== undefined)
        if (imported === undefined) state.delete(cardId);
        else state.set(cardId, imported);
      return { kv: snapshot.kv?.length ?? 0, rows: snapshot.rows?.length ?? 0 };
    },
  };
}

/**
 * The demo runs no SQLite. It answers two simple queries from its rows: the count by collection, and
 * `SELECT * FROM rows [WHERE collection = '<name>'] [LIMIT <n>]`. Any other query answers one row that says so, so a
 * sample never passes for the result of the query.
 */
export function demoSql(rows: readonly SiteRow[], sql: string): QueryResult {
  const text = sql.toLowerCase().split(" ").filter(Boolean).join(" ");
  if (text.includes("count(") && text.includes("group by collection")) {
    const counts = new Map<string, number>();
    for (const each of rows) counts.set(each.collection, (counts.get(each.collection) ?? 0) + 1);
    return {
      rows: [...counts].map(([collection, count]) => ({ collection, rows: count })),
      truncated: false,
    };
  }
  if (text.startsWith("select * from rows")) {
    const quoted = text.split("collection = '")[1];
    const collection = quoted === undefined ? null : quoted.slice(0, quoted.indexOf("'"));
    const limit = Number(text.split(" limit ")[1] ?? "500");
    const found = rows.filter((each) => collection === null || each.collection === collection);
    const shown = found.slice(0, Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 500) : 500);
    return {
      rows: shown.map((each) => ({
        id: each.id,
        collection: each.collection,
        data: JSON.stringify(each.data),
      })),
      truncated: shown.length < found.length && shown.length === 500,
    };
  }
  return {
    rows: [
      {
        demo: "The demo runs no SQLite, so this is no result of your query. Try SELECT * FROM rows WHERE collection = 'guestbook' LIMIT 10.",
      },
    ],
    truncated: false,
  };
}
