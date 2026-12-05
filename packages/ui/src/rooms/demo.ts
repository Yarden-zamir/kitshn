// The `?demo=1` graph and a fake Worker, so the Rooms app runs with no backend. Ops go through the same
// `applyCall` and K-105 check as the optimistic UI.
import {
  ADMIN_KIND,
  GraphError,
  buildGraph,
  type Card,
  type CardId,
  type ChangeId,
  type GraphInput,
  type Member,
  type MemberId,
  type OpOutput,
  type OpName,
  type OpResult,
  type AskId,
  type Room,
  type RoomId,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { demoAsks, demoSource } from "../ask/demo.ts";
import type { AskView } from "../ask/model.ts";
import { PluginOpRefused } from "../lib/op.ts";
import { demoPanelsSource } from "../panels/demo.ts";
import type { Change } from "../panels/source.ts";
import type { StreamLine, StreamSource } from "../viewers/LiveStreamViewer.tsx";
import {
  SECRET_STORE,
  VALUE_STORE,
  allowsPreview,
  isStoreCard,
  storeData,
  type StoresSource,
} from "../viewers/stores.ts";
import { applyCall, k105Refusal, pauseModeOf } from "./apply.ts";
import { appKindOf, type AppOpsSource, type CardDiagnostics } from "./app-ops.ts";
import { demoFetchMeta } from "./demo-meta.ts";
import type { DevicesSource } from "./devices.ts";
import { cardFace } from "./face.ts";
import { EMPTY_LAYOUT, decodeLayout, type Layout } from "./grid.ts";
import { KITSHN_ROOM_ID, PRIVATE_ROOM_ID } from "./model.ts";
import { moveInput } from "./pending-moves.ts";
import { createSiteMetaStore } from "./site-meta.ts";
import type { Call, LiveEvent, RoomsSnapshot, RoomsSource } from "./source.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LATENCY_MS = 220;
/** The demo announces one Ask this long after the map opens, to show the live toast. */
export const DEMO_ASK_DELAY_MS = 2500;

/** A pending move Ask, with the exact text that the kernel stores (askText of packages/edge/src/v3/kernel/asks.ts). */
function moveAsk(
  id: string,
  caller: AskView["caller"],
  approver: string,
  cardRef: { readonly id: string; readonly name: string },
  from: { readonly id: string; readonly name: string },
  toRoomId: string,
  reason: string | null,
  expiresAt: number,
): AskView {
  return {
    id: id as AskId,
    caller,
    approver,
    card: { id: cardRef.id as CardId, name: cardRef.name },
    room: { id: from.id as RoomId, name: from.name },
    op: "card.move",
    level: "control",
    command: `card.move ${JSON.stringify({ cardId: cardRef.id, toRoomId })}`,
    reason,
    requested: "once",
    needsPasskey: false,
    expiresAt,
    state: { status: "pending" },
    placeRunsOn: null,
    choices: null,
    chosenPlaceId: null,
  };
}

/** The pending moves of the demo: one that an agent asks you to approve, and a card and a Folder of yours that wait for dana. */
export function demoMoveAsks(now: number): { readonly toAnswer: AskView[]; readonly mine: AskView[] } {
  return {
    toAnswer: [
      moveAsk(
        "ask-move-docs",
        { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" },
        "you",
        { id: "docs", name: "docs" },
        { id: "sites", name: "Sites" },
        "home-lab",
        "Serve the docs next to riffle on the home lab.",
        now + 40 * MINUTE,
      ),
    ],
    mine: [
      moveAsk(
        "ask-move-minecraft",
        { id: DEMO_VIEWER, name: "you", verifier: "person" },
        "dana",
        { id: "minecraft", name: "minecraft" },
        { id: "games", name: "Games" },
        "sites",
        null,
        now + 55 * MINUTE,
      ),
      {
        ...moveAsk(
          "ask-move-previews",
          { id: DEMO_VIEWER, name: "you", verifier: "person" },
          "dana",
          { id: "previews", name: "Previews" },
          { id: "sites", name: "Sites" },
          "games",
          null,
          now + 50 * MINUTE,
        ),
        // A Folder move names no card: the kernel stores the Room of the Folder.
        card: null,
        op: "room.move",
        command: `room.move ${JSON.stringify({ roomId: "previews", toParentRoomId: "games" })}`,
      },
    ],
  };
}

const room = (id: string, name: string, parent: string | null = null, isPublic = false): Room => ({
  id: id as RoomId,
  parentRoomId: parent as RoomId | null,
  name,
  public: isPublic,
});

const card = (
  id: string,
  kind: string,
  roomId: string,
  body: Record<string, string | readonly string[]>,
  extra: Partial<Pick<Card, "public" | "placeId">> = {},
): Card => ({
  id: id as CardId,
  kind,
  roomId: roomId as RoomId,
  public: extra.public ?? false,
  placeId: extra.placeId ?? null,
  body,
});

const person = (id: string, name: string): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name,
  verifier: "person",
  externalId: `${id}@example.com`,
});
const leaf = (id: string, name: string, verifier: "token" | "repo" | "place"): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name,
  verifier,
  externalId: id,
});
const set = (id: string, name: string, memberIds: readonly string[]): Member => ({
  kind: "set",
  id: id as MemberId,
  name,
  memberIds: memberIds as MemberId[],
});

type WireSpec = Partial<Pick<Wire, "ops" | "needsPasskey" | "asks" | "endsAt">>;
const wire = (
  id: string,
  target: `room:${string}` | `card:${string}`,
  who: string,
  level: Wire["level"],
  spec: WireSpec = {},
): Wire => {
  const [kind, targetId] = target.split(":") as ["room" | "card", string];
  const common = {
    id: id as WireId,
    who: who as MemberId,
    level,
    ops: spec.ops ?? null,
    needsPasskey: spec.needsPasskey ?? false,
    asks: spec.asks ?? null,
    endsAt: spec.endsAt ?? null,
  };
  return kind === "room"
    ? { ...common, targetKind: "room", targetId: targetId as RoomId }
    : { ...common, targetKind: "card", targetId: targetId as CardId };
};

export function demoGraph(now: number): GraphInput {
  return {
    rooms: [
      room(PRIVATE_ROOM_ID, "Private"),
      room(KITSHN_ROOM_ID, "kitshn"),
      room("owner", "Owner"),
      room("home-lab", "Home lab"),
      room("media", "Media", "home-lab"),
      room("sites", "Sites"),
      room("previews", "Previews", "sites"),
      room("games", "Games"),
      room("machines", "Machines"),
    ],
    cards: [
      card("admin", "admin", "owner", { title: "admin", status: "online" }),
      card("studio", "place", "machines", {
        title: "studio",
        status: "online",
        address: "studio.example.com",
        labels: ["deploy", "docker"],
      }),
      card("pi", "place", "machines", { title: "pi", status: "offline" }),
      card(
        "riffle",
        "compose-app",
        "home-lab",
        { title: "riffle", status: "online", address: "riffle.example.com" },
        { placeId: "studio" as CardId },
      ),
      card("secrets", "secret-store", "home-lab", { title: "secrets" }),
      card(
        "jellyfin",
        "compose-app",
        "media",
        { title: "jellyfin", status: "online" },
        { placeId: "studio" as CardId },
      ),
      card(
        "photos",
        "compose-app",
        "media",
        { title: "photos", status: "stopped" },
        { placeId: "pi" as CardId },
      ),
      card(
        "trek-site",
        "site",
        "sites",
        { title: "trek-site", status: "online", address: "trek.example.com" },
        { public: true },
      ),
      card("docs", "cf-app", "sites", { title: "docs", status: "online", address: "docs.example.com" }),
      card("config", "value-store", "sites", { title: "config" }),
      card("riffle-gh", "repo", "sites", { title: "example/riffle", repo: "example/riffle", repoId: "101" }),
      card("pr-412", "cf-app", "previews", { title: "pr-412", status: "online" }),
      card("pr-415", "cf-app", "previews", { title: "pr-415", status: "unknown" }),
      card(
        "minecraft",
        "port",
        "games",
        { title: "minecraft", status: "online", address: "mc.example.com:25565" },
        { placeId: "studio" as CardId },
      ),
      card("notes", "file", PRIVATE_ROOM_ID, { title: "notes.html", status: "online" }),
      card("vite", "local-port", PRIVATE_ROOM_ID, { title: "localhost:5173", status: "offline" }),
      card("trip-video", "file", PRIVATE_ROOM_ID, { title: "trip.mp4", status: "online" }),
    ],
    members: [
      person("you", "you"),
      person("dana", "dana"),
      person("sam", "sam"),
      leaf("claude-laptop", "claude-laptop", "token"),
      leaf("t3-studio", "t3 on studio", "place"),
      leaf("riffle-repo", "example/riffle", "repo"),
      leaf("ops-bot", "ops bot", "token"),
      set("family", "family", ["dana", "sam"]),
      set("agents", "agents", ["claude-laptop", "t3-studio"]),
      // The set of the demo viewer, so `device.invite` with no set has one to pick, as on the Worker.
      set("owners", "owners", ["you"]),
    ],
    wires: [
      // A passkey on admin, so the demo shows the gates of the one rule (impact.ts) on Rooms that you do not wire.
      wire("w-owner", "room:owner", "you", "control", { needsPasskey: true }),
      wire("w-games-you", "room:games", "you", "control", { asks: "dana" as MemberId }),
      wire("w-home-you", "room:home-lab", "you", "control"),
      wire("w-home-family", "room:home-lab", "family", "use"),
      wire("w-home-claude", "room:home-lab", "claude-laptop", "use", {
        ops: ["compose.deploy", "compose.logs"],
        asks: "you" as MemberId,
      }),
      wire("w-media-dana", "room:media", "dana", "control"),
      wire("w-sites-you", "room:sites", "you", "control"),
      wire("w-sites-dana", "room:sites", "dana", "view"),
      wire("w-previews-repo", "room:previews", "riffle-repo", "use"),
      wire("w-games-family", "room:games", "family", "use", { endsAt: now + 3 * 60 * MINUTE }),
      wire("w-mc-sam", "card:minecraft", "sam", "control", { endsAt: now + 45 * MINUTE }),
      wire("w-machines-you", "room:machines", "you", "control", { needsPasskey: true }),
      wire("w-machines-t3", "room:machines", "t3-studio", "control", {
        ops: ["exec.run"],
        endsAt: now + 50 * MINUTE,
      }),
      wire("w-video-dana", "card:trip-video", "dana", "view", { endsAt: now + 24 * 60 * MINUTE }),
      // The top Room: the ops bot runs every op on every card and opens no site.
      wire("w-top-bot", `room:${KITSHN_ROOM_ID}`, "ops-bot", "control", { ops: ["*"] }),
    ],
  };
}

const DEPLOY_LOG: readonly [StreamLine["tone"], string][] = [
  ["plain", "compose.deploy riffle on studio"],
  ["plain", "pull ghcr.io/example/riffle:sha-4f2c1d9"],
  ["plain", "layer 1/4 done"],
  ["plain", "layer 2/4 done"],
  ["plain", "layer 3/4 done"],
  ["plain", "layer 4/4 done"],
  ["plain", "create container riffle-web-1"],
  ["warn", "env FEED_LIMIT changed: 100 → 200"],
  ["plain", "start riffle-web-1"],
  ["plain", "health check 1: 200 OK in 41 ms"],
  ["plain", "route riffle.example.com → unix:/run/kitshn/riffle.sock"],
  ["plain", "deploy done in 18.4 s"],
];
const LOG_STEP_MS = 600;

/** A deploy log that plays once and ends. */
export const demoLogs: StreamSource = (onLine, onEnd) => {
  let step = 0;
  const timer = setInterval(() => {
    const entry = DEPLOY_LOG[step];
    if (!entry) {
      clearInterval(timer);
      onEnd("done");
      return;
    }
    onLine({ at: Date.now(), tone: entry[0], text: entry[1] });
    step += 1;
  }, LOG_STEP_MS);
  return () => clearInterval(timer);
};

/**
 * The `diagnostics.read` fake: a Cloudflare row in backoff on `docs`, and a few jobs. Only the fields that the card
 * panel reads carry demo data; the rest stay empty.
 */
export function demoAppOps(wait: () => Promise<unknown>, graph: () => GraphInput): AppOpsSource {
  const cardOf = (cardId: CardId) => graph().cards.find((each) => each.id === cardId);
  return {
    async diagnostics(cardId) {
      await wait();
      const card = cardOf(cardId);
      if (!card) throw new PluginOpRefused(`No card ${cardId}.`);
      const now = Date.now();
      const job = (id: string, kind: string, state: string, ago: number, summary: string | null) => ({
        id: `${cardId}-${id}`,
        kind,
        state,
        cardId,
        callerName: "you",
        summary,
        createdAt: now - ago,
      });
      const jobs =
        appKindOf(card.kind) === null
          ? []
          : [
              job(
                "2",
                "deploy",
                cardId === "docs" ? "failed" : "succeeded",
                2 * HOUR,
                cardId === "docs" ? "Cloudflare refused the route: zone not found." : null,
              ),
              job("1", "deploy", "succeeded", 26 * HOUR, null),
            ];
      return {
        scope: "card",
        cloudflare:
          cardId === "docs"
            ? [
                {
                  kind: "worker-route",
                  key: "docs:docs.example.com",
                  state: "error",
                  error: "Cloudflare: zone example.com has no route pattern for docs.example.com (10020).",
                  retryAt: now + 10 * 60_000,
                },
              ]
            : [],
        jobs,
      } as unknown as CardDiagnostics;
    },
    async remove(cardId) {
      await wait();
      // `photos` runs on the offline `pi`, so the Worker finds no route for the op.
      return cardOf(cardId)?.placeId === "pi"
        ? refuse("not-found", "No op compose.remove.")
        : { ok: true, data: null };
    },
    async teardown() {
      await wait();
      return { ok: true, data: {} };
    },
  };
}

type Failure = Extract<OpResult<OpName>, { error: unknown }>["error"];
const refuse = (code: Failure["code"], message: string) => ({ ok: false, error: { code, message } }) as const;

/** The delete gates of the Worker (packages/edge/src/v3/kernel/op.ts), with its words. */
function demoDeleteRefusal({ graph }: RoomsSnapshot, call: Call): string | null {
  if (call.name === "room.delete") {
    const { roomId } = call.input;
    if (roomId === PRIVATE_ROOM_ID) return "The Private room stays.";
    if (graph.cards.some((card) => card.roomId === roomId))
      return `Room ${roomId} holds cards. Move them out first.`;
    if (graph.rooms.some((room) => room.parentRoomId === roomId))
      return `Room ${roomId} holds folders. Move them out first.`;
  }
  if (call.name === "card.delete") {
    const card = graph.cards.find((each) => each.id === call.input.cardId);
    if (card?.kind === ADMIN_KIND) return "The admin card stays (K-105).";
    if (graph.cards.some((each) => each.placeId === call.input.cardId))
      return `Card ${call.input.cardId} runs cards. Move or delete them first.`;
  }
  return null;
}

/** The output that the Worker would send for `call`. */
function outputOf(call: Call, newId: string, changeId: ChangeId, paused: boolean): OpOutput<OpName> {
  switch (call.name) {
    case "room.create":
      return { roomId: newId as RoomId, changeId };
    case "wire.set":
      return { wireId: call.input.wireId ?? (newId as WireId), changeId };
    case "member.set":
      return { memberId: call.input.memberId ?? (newId as MemberId), changeId };
    case "card.create":
      return { cardId: newId as CardId, changeId };
    case "pause.set":
      return { paused };
    case "ask.answer":
      return { wireId: null };
    case "ask.cancel":
      return {};
    default:
      return { changeId };
  }
}

/** A History entry of the demo, with the cards that it touches for the card filter. */
type DemoChange = Omit<Change, "undoneBy"> & { readonly cards: readonly string[] };

/** A kernel-like summary of a call, such as `card.move riffle games`, and the cards that it names. */
function describe(call: Call): Pick<DemoChange, "summary" | "memberName" | "cards"> {
  if (call.name === "place.set_labels") {
    const { placeId, labels } = call.input;
    return {
      summary: `place.set_labels ${placeId} ${labels.join(",")}`,
      memberName: "you",
      cards: [placeId],
    };
  }
  const input = call.input as Readonly<Record<string, unknown>>;
  const words = Object.values(input).filter((value): value is string => typeof value === "string");
  const cards = [input.cardId, input.targetKind === "card" ? input.targetId : null].filter(
    (value): value is string => typeof value === "string",
  );
  return { summary: [call.name, ...words].join(" "), memberName: "you", cards };
}

/** Three changes from before the demo opened. Their Undo restores the opening map. */
const seedLog = (now: number): DemoChange[] => [
  {
    id: "change-seed-1",
    at: now - DAY,
    memberName: "you",
    summary: "room.create Games",
    undoes: null,
    cards: [],
  },
  {
    id: "change-seed-2",
    at: now - 2 * HOUR,
    memberName: "you",
    summary: "card.set_public trek-site true",
    undoes: null,
    cards: ["trek-site"],
  },
  {
    id: "change-seed-3",
    at: now - 40 * MINUTE,
    memberName: "dana",
    summary: "wire.set w-mc-sam on card:minecraft",
    undoes: null,
    cards: ["minecraft"],
  },
];

/** The demo has no Worker, so its map arrangement lives in this browser. */
const LAYOUT_KEY = "kitshn-layout-demo";
function readDemoLayout(): Layout {
  try {
    const stored = localStorage.getItem(LAYOUT_KEY);
    return stored === null ? EMPTY_LAYOUT : decodeLayout(JSON.parse(stored));
  } catch {
    return EMPTY_LAYOUT;
  }
}

/** The demo starts one deploy job on riffle this long after the map opens, to show the live job badge. */
export const DEMO_JOB_DELAY_MS = 1200;

/** A deploy job on riffle: one `job.updated` per log line, then success. */
function demoJob(emit: (event: LiveEvent) => void): () => void {
  const job = { type: "job.updated", jobId: "job-deploy", cardId: "riffle", kind: "deploy" } as const;
  let step = -1;
  const timer = setInterval(() => {
    step += 1;
    const line = DEPLOY_LOG[step];
    if (step === 0) emit({ ...job, state: "queued", progress: null });
    else if (line) emit({ ...job, state: "running", progress: line[1] });
    else {
      clearInterval(timer);
      emit({ ...job, state: "succeeded", progress: DEPLOY_LOG.at(-1)?.[1] ?? "done" });
    }
  }, LOG_STEP_MS);
  return () => clearInterval(timer);
}

const DEMO_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  secrets: { DATABASE_URL: "postgres://riffle:hunter2@db:5432/riffle", SESSION_KEY: "s3cr3t-session-key" },
  config: { FEED_LIMIT: "200", LOG_LEVEL: "info" },
};
const DEMO_PREVIEW_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  config: { LOG_LEVEL: "debug" },
};

/** The Member of the demo viewer. */
const DEMO_VIEWER = "you" as MemberId;
/** `DEVICE_INVITE_TTL_MS` of the Worker: an invite code works 15 minutes. */
export const DEVICE_INVITE_TTL_MS = 15 * 60 * 1000;

export interface DemoOptions {
  readonly latencyMs?: number;
  /** false: no Ask or job arrives on its own (tests). */
  readonly live?: boolean;
  /** Seed the pending move Asks that the map draws. Default: `live`, so tests opt in. */
  readonly moves?: boolean;
}

export function demoRoomsSource({
  latencyMs = LATENCY_MS,
  live = true,
  moves: withMoves = live,
}: DemoOptions = {}): RoomsSource {
  // The layout stays outside `snapshot`, so Undo of a graph change never moves the arrangement back.
  let snapshot: RoomsSnapshot = {
    graph: demoGraph(Date.now()),
    pauseMode: "off",
    viewer: DEMO_VIEWER,
    admin: true,
    layout: EMPTY_LAYOUT,
  };
  const paused = () => snapshot.pauseMode !== "off";
  let layout = readDemoLayout();
  const history = new Map<ChangeId, RoomsSnapshot>();
  /** What the History panel lists, newest last. */
  const log: DemoChange[] = seedLog(Date.now());
  for (const entry of log) history.set(entry.id as ChangeId, snapshot);
  const listeners = new Set<(event: LiveEvent) => void>();
  let ids = 0;
  const wait = () => new Promise((resolve) => setTimeout(resolve, latencyMs));
  const emit = (event: LiveEvent) => {
    for (const listener of listeners) listener(event);
  };
  const record = (
    next: RoomsSnapshot,
    entry: Pick<DemoChange, "summary" | "memberName" | "cards">,
    undoes: ChangeId | null,
  ): ChangeId => {
    ids += 1;
    const changeId = `change-${ids}` as ChangeId;
    history.set(changeId, snapshot);
    log.push({ ...entry, id: changeId, at: Date.now(), undoes });
    snapshot = next;
    emit({ type: "graph.changed", changeId });
    return changeId;
  };
  const commit = (next: RoomsSnapshot, call: Call): ChangeId =>
    record(next, describe(call), call.name === "change.undo" ? call.input.changeId : null);

  const values = new Map(
    Object.entries(DEMO_VALUES).map(([id, rows]) => [id, new Map(Object.entries(rows))]),
  );
  const previews = new Map(
    Object.entries(DEMO_PREVIEW_VALUES).map(([id, rows]) => [id, new Map(Object.entries(rows))]),
  );
  /** The rows of a store card, as the `stores` plugin checks it: a missing card or a pause refuses. */
  const storeRows = (cardId: CardId) => {
    if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to use a store.");
    const found = snapshot.graph.cards.find((each) => each.id === cardId);
    if (!found || !isStoreCard(found)) throw new PluginOpRefused(`No store card ${cardId}.`);
    const rows = values.get(cardId) ?? new Map<string, string>();
    const overrides = previews.get(cardId) ?? new Map<string, string>();
    values.set(cardId, rows);
    previews.set(cardId, overrides);
    return { card: found, rows, overrides };
  };
  const stores: StoresSource = {
    async list(cardId) {
      await wait();
      const { card: found, rows, overrides } = storeRows(cardId);
      const data = storeData(found);
      const keys = [...rows.keys()].sort().map((key) => ({
        key,
        allowInPreviews: allowsPreview(data, key),
        previewOverride: overrides.has(key),
      }));
      return found.kind === SECRET_STORE
        ? { kind: SECRET_STORE, keys }
        : {
            kind: VALUE_STORE,
            keys,
            values: Object.fromEntries(rows),
            previewValues: Object.fromEntries(overrides),
          };
    },
    async read(cardId, key) {
      await wait();
      const value = storeRows(cardId).rows.get(key);
      if (value === undefined) throw new PluginOpRefused(`${cardId} has no key ${key}.`);
      return value;
    },
    async set(cardId, key, value, preview) {
      await wait();
      const { rows, overrides } = storeRows(cardId);
      if (preview && !rows.has(key)) throw new PluginOpRefused(`${cardId} has no key ${key} to override.`);
      (preview ? overrides : rows).set(key, value);
    },
    async delete(cardId, key, preview) {
      await wait();
      const { rows, overrides } = storeRows(cardId);
      overrides.delete(key);
      if (!preview) rows.delete(key);
    },
  };

  /** The `device` plugin with the Worker's checks and words (packages/edge/src/v3/kernel/devices.ts). */
  const devices: DevicesSource = {
    async invite(name, memberSetId) {
      await wait();
      if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to change the map.");
      const { members } = snapshot.graph;
      const set =
        memberSetId === null
          ? members.find((each) => each.kind === "set" && each.memberIds.includes(DEMO_VIEWER))
          : members.find((each) => each.id === memberSetId);
      if (set?.kind !== "set") throw new PluginOpRefused(`No Member set ${memberSetId ?? "holds you"}.`);
      const code = [...crypto.getRandomValues(new Uint8Array(16))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      return {
        code,
        link: `${window.location.origin}/join/device#code=${code}`,
        name,
        memberSetId: set.id,
        memberSetName: set.name,
        expiresAt: Date.now() + DEVICE_INVITE_TTL_MS,
      };
    },
    async revoke(memberId) {
      await wait();
      if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to change the map.");
      const { graph } = snapshot;
      const found = graph.members.find((each) => each.id === memberId);
      if (found?.kind !== "leaf" || found.verifier !== "token")
        throw new PluginOpRefused(`Member ${memberId} is no token.`);
      const approves = graph.wires.filter((each) => each.asks === memberId);
      if (approves.length > 0)
        throw new PluginOpRefused(
          `${found.name} approves the Wires ${approves.map((each) => each.id).join(", ")}. Change their approver first.`,
        );
      const members = graph.members
        .filter((each) => each.id !== memberId)
        .map((each) =>
          each.kind === "set" ? { ...each, memberIds: each.memberIds.filter((id) => id !== memberId) } : each,
        );
      const wires = graph.wires.filter((each) => each.who !== memberId);
      const next = { ...snapshot, graph: { ...graph, members, wires } };
      const entry = { summary: `device.revoke ${found.name} ${memberId}`, memberName: "you", cards: [] };
      // The demo has no Access, so it answers as for a token that an invite made and kitshn deleted.
      return { changeId: record(next, entry, null), serviceTokenDeleted: true };
    },
  };

  /** The pending move Asks: an answer or a cancel takes one out, as on the Worker. */
  const moves = withMoves ? demoMoveAsks(Date.now()) : { toAnswer: [], mine: [] };
  const drop = (list: AskView[], askId: string) => {
    const at = list.findIndex((ask) => ask.id === askId);
    return at < 0 ? null : (list.splice(at, 1)[0] ?? null);
  };
  const askSource = demoSource();

  const run = (call: Call): OpResult<OpName> => {
    if (call.name === "ask.cancel") {
      if (drop(moves.mine, call.input.askId) === null)
        return refuse("not-found", `No Ask ${call.input.askId}.`);
      emit({ type: "ask.answered", askId: call.input.askId, state: "denied" });
      return { ok: true, data: {} };
    }
    if (call.name === "change.undo") {
      const before = history.get(call.input.changeId);
      if (!before) return refuse("not-found", `No change ${call.input.changeId}.`);
      history.delete(call.input.changeId);
      return { ok: true, data: { changeId: commit({ ...before, pauseMode: snapshot.pauseMode }, call) } };
    }
    if (call.name === "pause.set") {
      snapshot = { ...snapshot, pauseMode: pauseModeOf(call.input) };
      emit({ type: "graph.changed", changeId: null });
      return { ok: true, data: { paused: paused() } };
    }
    if (paused()) return refuse("paused", "kitshn is paused. Resume to change the map.");
    if (
      call.name === "wire.set" &&
      call.input.targetKind === "room" &&
      call.input.targetId === PRIVATE_ROOM_ID
    )
      return refuse("invalid", "The Private room holds no Wires.");
    const deleteRefusal = demoDeleteRefusal(snapshot, call);
    if (deleteRefusal !== null) return refuse("invalid", deleteRefusal);
    const k105 = k105Refusal(snapshot, call, Date.now());
    if (k105 !== null) return refuse("k105", k105);
    ids += 1;
    const newId = `demo-${ids}`;
    const next = applyCall(snapshot, call, newId);
    try {
      buildGraph(next.graph);
    } catch (error) {
      if (error instanceof GraphError) return refuse("invalid", error.message);
      throw error;
    }
    return { ok: true, data: outputOf(call, newId, commit(next, call), paused()) };
  };

  return {
    load: async () => ({ ...snapshot, layout }),
    async saveLayout(next) {
      layout = next;
      try {
        localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
      } catch {
        // A full or blocked storage only loses the arrangement, which is visual.
      }
    },
    async call(name, input) {
      await wait();
      return run({ name, input } as Call) as OpResult<typeof name>;
    },
    subscribe(onEvent, onStatus) {
      listeners.add(onEvent);
      onStatus("open");
      if (!live) return () => listeners.delete(onEvent);
      const ask = setTimeout(() => onEvent({ type: "ask.created", askId: "ask-deploy" }), DEMO_ASK_DELAY_MS);
      let stopJob = () => {};
      const job = setTimeout(() => (stopJob = demoJob(onEvent)), DEMO_JOB_DELAY_MS);
      return () => {
        listeners.delete(onEvent);
        clearTimeout(ask);
        clearTimeout(job);
        stopJob();
      };
    },
    asks: {
      ...askSource,
      load: async (askId) => [...(await askSource.load(askId)), ...moves.toAnswer],
      async answer(input, options) {
        const answered = drop(moves.toAnswer, input.askId);
        // The demo agent retries an approved move at once, as an agent does after `ask.read` says approved.
        const move = answered === null ? null : moveInput(answered);
        if (input.answer === "approve" && move?.kind === "card")
          run({ name: "card.move", input: { cardId: move.id, toRoomId: move.to } });
        const result = await askSource.answer(input, options);
        if (answered !== null)
          emit({
            type: "ask.answered",
            askId: input.askId,
            state: input.answer === "approve" ? "approved" : "denied",
          });
        return result;
      },
    },
    panels: demoPanelsSource({
      wait,
      run,
      graph: () => snapshot.graph,
      changes: (cardId) =>
        log
          .filter((entry) => cardId === null || entry.cards.includes(cardId))
          .map(({ cards: _cards, ...entry }) => ({
            ...entry,
            undoneBy: log.find((other) => other.undoes === entry.id)?.id ?? null,
          }))
          .reverse(),
    }),
    inbox: async () => [
      ...demoAsks(Date.now()).filter((ask) => ask.state.status === "pending"),
      ...moves.toAnswer,
    ],
    mine: async () => [...moves.mine],
    // The demo plays one deploy log on each app card, as the Worker serves logs only there (K-1802).
    logs: (card) => (appKindOf(card.kind) === null ? null : demoLogs),
    apps: demoAppOps(wait, () => snapshot.graph),
    stores,
    devices,
    siteMeta: createSiteMetaStore(
      demoFetchMeta((cardId) => {
        const found = snapshot.graph.cards.find((each) => each.id === cardId);
        return found ? cardFace(found).address : null;
      }, wait),
    ),
    async upload() {
      // The demo keeps no bytes: the card shows the upload state, and the panel previews the file locally.
      await wait();
    },
  };
}
