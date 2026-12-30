// The `?demo=1` graph and a fake Worker, so the Rooms app runs with no backend. Ops go through the same
// `applyCall` and K-105 check as the optimistic UI.
import { capabilityCard, type CardSpec } from "./capability-card.ts";
import {
  askedMember,
  DEPLOY_SET_ID,
  DEPLOY_SET_NAME,
  KERNEL_SETS,
  PLACE_SETS,
  GraphError,
  buildGraph,
  leavesOf,
  unbase64,
  type Card,
  type CardId,
  type ChangeId,
  type GraphInput,
  type Member,
  type MemberId,
  type OpOutput,
  type OpName,
  type OpResult,
  type Room,
  type RoomId,
  type Wire,
  type WireId,
  PLACE_EDGE_ID,
  isMachineCard,
  resourceLogs,
  workloadDriver,
  type CardIssue,
  type JsonObject,
  type PlaceLive,
  invitationText,
  normalAddress,
  type MachineConnection,
  DEFAULT_DEPLOY_REFS,
  FIRST_TILES,
  screenOf,
  startScreen,
  firstViewWire,
  MADE_VIEWS,
  cardOfView,
  cardTarget,
  inheritanceChain,
  isView,
  patchTiles,
  roomTarget,
  targetKey,
  type Target,
  viewRights,
  type MoveTargets,
} from "@kitshn/core/client";
import { DEMO_VIEWER, demoMoveAsks, demoSource, says } from "../ask/demo.ts";
import { demoRequests } from "../ask/demo-requests.ts";
import {
  addDemoAsk,
  answerDemoAsk,
  isDemoQueueEvent,
  readDemoQueue,
  resetDemoQueue,
  unanswered,
  type DemoAnswer,
} from "../ask/demo-queue.ts";
import { statusAt } from "../ask/model.ts";
import { actionOp, type RunAction } from "./actions.ts";
import { cardOpGate, moveGate } from "./impact.ts";
import type { AskView } from "../ask/model.ts";
import { PluginOpRefused, resultNotice } from "../lib/plugin-op.ts";
import { demoPanelsSource, demoRouteProblem } from "../panels/demo.ts";
import type { Change } from "../panels/source.ts";
import { allowsPreview, decodeStoreList, storeData, type StoresSource } from "../viewers/stores.ts";
import { applyCall, k105Refusal, pauseModeOf } from "./apply.ts";
import { demoReturn, type ReturnState } from "./demo-returned.ts";
import { appKindOf, type AppOpsSource, type CardDiagnostics } from "./app-ops.ts";
import {
  JELLYFIN_RELEASE,
  RIFFLE_ACTIONS,
  RIFFLE_RELEASES,
  STUDIO_ACTIONS,
  demoActionSchedules,
  demoJobs,
  demoLogs,
} from "./demo-exec.ts";
import { demoEvents } from "./demo-events.ts";
import { visitorState, withStrangers } from "./demo-visitors.ts";
import { demoFetchMeta } from "./demo-meta.ts";
import { demoWaits } from "./demo-waits.ts";
import type { JobsSource } from "./jobs.ts";
import {
  DEMO_ENV_CARDS,
  DEMO_PLAIN_CARDS,
  DEMO_ENV_PREVIEW_VALUES,
  DEMO_ENV_ROOMS,
  DEMO_ENV_VALUES,
  DEMO_ENV_WIRES,
  demoEnvOps,
  DEMO_RECIPE,
  demoRecipeNeeds,
  demoRecipes,
} from "./demo-env.ts";
import type { DevicesSource } from "./devices.ts";
import { cardFace } from "./face.ts";
import { EMPTY_LAYOUT, decodeLayout, type Layout } from "./grid.ts";
import { EVERYONE_MEMBER_ID, KITSHN_ROOM_ID, PRIVATE_ROOM_ID } from "./model.ts";
import { demoOrganizer } from "./organize-demo.ts";
import { DEMO_ACTIVE, demoSites } from "./demo-site.ts";
import { DEMO_PROXY, demoEndpoints } from "./demo-endpoint.ts";
import { configureInput } from "../viewers/endpoint.ts";
import { createSiteMetaStore } from "./site-meta.ts";
import { demoHealth } from "../panels/demo-stats.ts";
import { DEMO_KEY_ACTIONS, DEMO_KEY_VALUES, demoAlerts, demoKeyMeta } from "./demo-keys.ts";
import {
  withScreens,
  type Call,
  type LiveEvent,
  type RoomsSnapshot,
  type RoomsSource,
  type ScreenShown,
} from "./source.ts";
import type { IssuedToken, ProxyToken, ProxyTokensSource } from "../viewers/endpoint.ts";
import { registerIssueMutes, type IssueMutes, type IssueMutesSource } from "../views/health.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** When each step of a demo join happens after the code is made (`demoJoin`). */
const DEMO_JOIN_MS = { registered: 6000, online: 14_000, ssh: 26_000 } as const;
const DAY = 24 * HOUR;
const LATENCY_MS = 220;
/** The demo announces one Ask this long after the map opens, to show the live toast. */
export const DEMO_ASK_DELAY_MS = 2500;

const room = (id: string, name: string, parent: string | null = null): Room => ({
  id: id as RoomId,
  parentRoomId: parent as RoomId | null,
  name,
});

const card = (id: string, roomId: string, spec: Omit<CardSpec, "id" | "roomId"> = {}): Card =>
  capabilityCard({ id, roomId, ...spec });

const person = (id: string, name: string): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name,
  verifier: "person",
  externalId: `${id}@example.com`,
});
/** A place leaf names its place card in `externalId` (K-107), so the map derives the machine's peer links. */
const leaf = (
  id: string,
  name: string,
  verifier: "token" | "repo" | "place",
  externalId: string = id,
): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name,
  verifier,
  externalId,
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

/** The card that holds the tiles. */
export const DEMO_SCREEN = "screen-demo";
/** What each view may do in the demo, as the kernel says it (`viewsFor` of the edge). */
export function demoViews(input: GraphInput, now: number): NonNullable<RoomsSnapshot["views"]> {
  const graph = buildGraph(input);
  return Object.fromEntries(
    input.members.filter(isView).map((member) => {
      const { id, name } = member;
      const cardId = cardOfView(member);
      const may = viewRights(graph, id, input, [DEMO_SCREEN as CardId], now);
      const chain = (target: Target) => inheritanceChain(graph, target).map(targetKey);
      const reads = (target: Target) =>
        may.some(({ on }) => on !== null && chain(target).includes(targetKey(on)));
      const cards = input.cards.filter((each) => reads(cardTarget(each.id)));
      const rooms = new Set([
        ...input.rooms.filter((each) => reads(roomTarget(each.id))).map((each) => each.id),
        ...cards.map(({ roomId }) => roomId),
      ]);
      const all = may.some(({ on }) => on === null);
      const part = { rooms: [...rooms], cards: cards.map((each) => each.id), members: [], wires: [] };
      return [id, { name, ...(cardId && { cardId }), may, reads: all ? ("all" as const) : part }];
    }),
  );
}

/** A proxy of v2: route rules, two secret headers from the vault `secrets`, and one more response header. */
export const DEMO_RULED_PROXY = {
  baseUrl: "https://api.openai.com",
  auth: [
    { key: "OPENAI_API_KEY", header: "authorization", prefix: "Bearer " },
    { key: "OPENAI_ORG_ID", header: "openai-organization" },
  ],
  rules: [
    { methods: ["POST"], path: "/v1/responses" },
    { methods: ["GET"], path: "/v1/models/*" },
  ],
  exposeHeaders: ["x-ratelimit-remaining-requests"],
} as const;

/** The `proxy_token` Member of the token that CI calls the OpenAI proxy with. Only the tokens list holds it. */
export const DEMO_PROXY_TOKEN = "ptok-ci";

/** What the plugins of a card report (`card-issue`), and the disk of studio. */
export const demoCardIssues = (now: number): Record<string, readonly CardIssue[]> => ({
  "model-sync": [{ kind: "model-sync.no_space", severity: "warning", since: now - 3 * HOUR }],
  studio: [
    {
      kind: "machine_disk",
      severity: "warning",
      since: now - 5 * HOUR,
      detail: "Disk nearly full: 22 GB of 315 GB free.",
    },
  ],
  "trek-site": [
    {
      kind: "camera.storage_low",
      severity: "warning",
      since: now - 2 * HOUR,
      detail: "The camera card has 8% of its storage left.",
      advice: {
        steps: ["Move the recordings that you want to keep.", "Let the camera keep fewer days."],
        command: "camera-cli storage --by-day",
      },
    },
  ],
});

/**
 * The machines that reported to the demo tab: attic runs protocol 4.6 on a host without the OS user check, beside the
 * plugin that copies its models, and studio runs an older daemon that reports no mesh and no Compose guard.
 */
export const demoLiveMachines = (now = Date.now()): Record<string, PlaceLive> => ({
  attic: {
    version: "4.6.0-demo",
    os: "linux arm64",
    plugins: ["compose", "sites", "model-sync"],
    sshReady: true,
    protocol: "4.6.0",
    mesh: "loopback",
    uidCheck: "unsupported",
    composeGuard: true,
    buildCache: { docker: "own", last: { at: now - 2 * DAY, freed: 14_250_000_000 } },
  },
  studio: {
    version: "4.4.2",
    os: "linux x64",
    plugins: ["compose", "sites"],
    sshReady: true,
    protocol: "4.4.0",
  },
});

/** The demo viewer ignores the old daemon of studio, so the Health view opens with one ignored issue. */
export const DEMO_MUTES: IssueMutes = { "machine_unguarded@studio": "forever" };

export function demoGraph(now: number): GraphInput {
  return {
    rooms: [
      room(PRIVATE_ROOM_ID, "Private"),
      room(KITSHN_ROOM_ID, "kitshn"),
      room("home-lab", "Home lab"),
      room("media", "Media", "home-lab"),
      room("sites", "Sites"),
      room("previews", "Previews", "sites"),
      room("games", "Games"),
      room("machines", "Machines"),
      // An office network: a machine with LAN ingress, the wiki it serves on the LAN, and a site a machine serves.
      room("office", "Office"),
      ...DEMO_ENV_ROOMS,
      // The models and the proxy of the agents on attic (protocol 4.5), inside Office so the map keeps its layout.
      room("ai", "AI", "office"),
    ],
    cards: [
      card("studio", "machines", {
        name: "studio",
        capabilities: {
          place: {
            kind: "machine",
            status: "online",
            address: "studio.example.com",
            machine: { key: { kind: "public", publicKey: "demo-key-studio" } },
          },
          actions: STUDIO_ACTIONS,
        },
      }),
      card("pi", "machines", {
        capabilities: {
          place: {
            kind: "machine",
            status: "offline",
            machine: { key: { kind: "public", publicKey: "demo-key-pi" } },
          },
        },
      }),
      // A machine on a private network: no Cloudflare object, and its cards stay on loopback and the mesh until a
      // Wire of everyone opens their LAN port.
      card("attic", "office", {
        capabilities: { place: { kind: "machine", status: "online", ingress: "lan" } },
      }),
      // The built-in place of the Cloudflare edge, which the Worker seeds in Private: always online, with no daemon.
      card(PLACE_EDGE_ID, PRIVATE_ROOM_ID, {
        name: "Cloudflare edge",
        capabilities: { place: { kind: "edge", ingress: "tunnel" } },
      }),
      card("riffle", "home-lab", {
        placeId: "studio",
        capabilities: {
          workload: {
            driver: "compose",
            status: "online",
            address: "riffle.example.com",
            deploy: {
              activeRelease: RIFFLE_RELEASES[0],
              retainedReleases: RIFFLE_RELEASES.slice(0, 3),
              strategy: "blue-green",
              commit: "9f3c2a1d84e6b0c55f1a2e3d4c5b6a7980f1e2d3",
              at: now - 2 * HOUR,
            },
            // A store value changed after its deploy (#384): the card shows "Out of date".
            configDrift: { since: now - 20 * MINUTE, stores: ["secrets"] },
          } as unknown as JsonObject,
          actions: RIFFLE_ACTIONS,
          // An app that holds its own secrets and values beside the vault it reads.
          values_meta: {},
        },
      }),
      // A vault with key metadata: a key that expires soon, an expired key whose test fails, and a tested key.
      card("secrets", "home-lab", {
        capabilities: {
          values_meta: demoKeyMeta(now),
          actions: DEMO_KEY_ACTIONS as unknown as JsonObject,
        },
      }),
      // An outside API that kitshn calls with the key of `secrets`: callers never see the key (demo-endpoint.ts).
      card("anthropic-7f3a1b", "home-lab", {
        name: "Anthropic API",
        capabilities: { proxy: DEMO_PROXY as unknown as JsonObject },
        links: [{ relation: "uses", toCardId: "secrets", config: {} }],
        grantedBy: { proxy: "you" },
      }),
      // A proxy of v2 with route rules and two secret headers; CI calls it with an issued token (demoProxyTokens).
      card("openai-2c9d41", "ai", {
        name: "OpenAI API",
        capabilities: { proxy: DEMO_RULED_PROXY as unknown as JsonObject },
        links: [{ relation: "uses", toCardId: "secrets", config: {} }],
        grantedBy: { proxy: "you" },
      }),
      // The external plugin model-sync serves it on attic.
      card("model-sync", "ai", {
        name: "Model sync",
        placeId: "attic",
        capabilities: { "external:model-sync": {} },
      }),
      card("jellyfin", "media", {
        placeId: "studio",
        capabilities: {
          workload: {
            driver: "compose",
            status: "online",
            deploy: {
              activeRelease: JELLYFIN_RELEASE,
              retainedReleases: [JELLYFIN_RELEASE],
              strategy: "recreate",
              commit: "5d2e8c4a1b0f9e8d7c6b5a49382716f5e4d3c2b1",
              at: now - 14 * HOUR,
            },
          } as unknown as JsonObject,
        },
      }),
      card("photos", "media", {
        placeId: "pi",
        capabilities: { workload: { driver: "compose", status: "stopped" } },
      }),
      // A wiki on the LAN machine that everyone views: the daemon opens its lanPort on the LAN (LAN · Everyone).
      card("wiki", "office", {
        placeId: "attic",
        capabilities: { workload: { driver: "compose", status: "online", lanPort: 8080 } },
      }),
      card("trek-site", "sites", {
        placeId: PLACE_EDGE_ID,
        capabilities: {
          workload: { driver: "site", status: "online", address: "trek.example.com" },
          "external:camera": { icon: "📷" },
          "external:journal": { icon: "📔" },
          // An Active Site, so the Active Site tab shows each of its sections (demo-site.ts).
          data: DEMO_ACTIVE as unknown as JsonObject,
        },
      }),
      // Somebody made the card, and its file never came.
      card("field-app", PRIVATE_ROOM_ID, {
        placeId: PLACE_EDGE_ID,
        capabilities: {
          workload: { driver: "site", hostname: "field-app.example.com", file: "field-app.apk" },
        },
      }),
      // A static site that a machine serves instead of the edge.
      card("handbook", "office", {
        placeId: "attic",
        capabilities: { workload: { driver: "site", status: "online", address: "handbook.example.com" } },
      }),
      card("docs", "sites", {
        placeId: PLACE_EDGE_ID,
        capabilities: { workload: { driver: "cf-worker", status: "online", address: "docs.example.com" } },
      }),
      card("config", "sites", { capabilities: { values_meta: {} } }),
      card("riffle-gh", "sites", {
        name: "example/riffle",
        capabilities: {
          repo: {
            repo: "example/riffle",
            repoId: "101",
            trustedRefs: ["refs/heads/main"],
            previewTrust: "same-repo",
          },
        },
      }),
      card("pr-412", "previews", {
        placeId: PLACE_EDGE_ID,
        capabilities: { workload: { driver: "cf-worker", status: "online" } },
      }),
      // A preview of riffle under the shared cap of its previews (K-906); it ran out of memory (demo-stats.ts). It sits
      // in Private, where a preview card lands unless its recipe suggests a Room.
      card("pr-88", PRIVATE_ROOM_ID, {
        placeId: "studio",
        capabilities: { workload: { driver: "compose", status: "online" } },
        links: [{ relation: "preview_of", toCardId: "riffle", config: { pr: 88 } }],
      }),
      card("pr-415", "previews", {
        placeId: PLACE_EDGE_ID,
        capabilities: { workload: { driver: "cf-worker", status: "unknown" } },
      }),
      card("minecraft", "games", {
        placeId: "studio",
        capabilities: { workload: { driver: "port", status: "online", address: "mc.example.com:25565" } },
      }),
      card("notes-page", PRIVATE_ROOM_ID, {
        name: "notes.html",
        placeId: PLACE_EDGE_ID,
        capabilities: { workload: { driver: "site", file: "notes.html", status: "online" } },
      }),
      card("vite", PRIVATE_ROOM_ID, {
        name: "localhost:5173",
        placeId: "studio",
        capabilities: { workload: { driver: "local-port", status: "offline" } },
      }),
      card("trip-video", PRIVATE_ROOM_ID, {
        name: "trip.mp4",
        placeId: PLACE_EDGE_ID,
        capabilities: { workload: { driver: "site", file: "trip.mp4", status: "online" } },
      }),
      // The card of the DNS zone of this kitshn, as the Worker makes it (zones.ts): in Private, named by its domain.
      card("zone-example_com", PRIVATE_ROOM_ID, { name: "example.com", capabilities: { zone: {} } }),
      card(DEMO_SCREEN, PRIVATE_ROOM_ID, {
        name: "Screen",
        capabilities: { screen: { tiles: FIRST_TILES, start: true } },
      }),
      ...DEMO_ENV_CARDS,
    ],
    members: [
      // The built-in Member that the Worker seeds in every map.
      {
        kind: "leaf",
        id: EVERYONE_MEMBER_ID,
        name: "Everyone",
        verifier: "everyone",
        externalId: "everyone",
      },
      person("you", "you"),
      person("dana", "dana"),
      person("sam", "sam"),
      leaf("claude-laptop", "claude-laptop", "token"),
      leaf("t3-studio", "t3 on studio", "place", "studio"),
      leaf("pi-agent", "agent on pi", "place", "pi"),
      leaf("riffle-repo", "example/riffle", "repo"),
      leaf("ops-bot", "ops bot", "token"),
      leaf("dana-phone", "Dana's Pixel", "token"),
      // An account: Dana signs in with email and with the token of her phone.
      {
        kind: "identity",
        id: "dana-account" as MemberId,
        name: "Dana",
        leafIds: ["dana", "dana-phone"] as MemberId[],
      },
      set("family", "family", ["dana", "sam"]),
      set("agents", "agents", ["claude-laptop", "t3-studio"]),
      // The set of the demo viewer, so `device.invite` with no set has one to pick, as on the Worker.
      set("owners", "owners", ["you"]),
      // K-610: the machines that the owner offers to deploys, and two automated sets that the daemon of studio keeps.
      set(DEPLOY_SET_ID, DEPLOY_SET_NAME, ["t3-studio"]),
      ...[PLACE_SETS.docker, PLACE_SETS["os-linux"]].map((auto): Member => ({
        kind: "set",
        ...auto,
        memberIds: ["t3-studio" as MemberId],
      })),
      // The sets that the kernel keeps from the verifier of each leaf.
      ...(
        [
          [KERNEL_SETS.people, ["you", "dana", "sam"]],
          [KERNEL_SETS.machines, ["t3-studio", "pi-agent"]],
          [KERNEL_SETS.repos, ["riffle-repo"]],
          [KERNEL_SETS.signedIn, []],
        ] as const
      ).map(([auto, memberIds]): Member => ({
        kind: "set",
        ...auto,
        memberIds: [...memberIds] as MemberId[],
      })),
      ...MADE_VIEWS.map((view): Member => ({ kind: "leaf", verifier: "view", ...view })),
    ],
    wires: [
      ...MADE_VIEWS.map(({ id }): Wire => ({ id: id as string as WireId, ...firstViewWire(id) })),
      // K-105: you hold the top Room. A passkey on it, so the demo shows the gates of the one rule (impact.ts) on Rooms
      // that you do not wire.
      wire("w-owner", `room:${KITSHN_ROOM_ID}`, "you", "control", { needsPasskey: true }),
      wire("w-games-you", "room:games", "you", "control", { asks: "dana" as MemberId }),
      wire("w-home-you", "room:home-lab", "you", "control"),
      wire("w-home-family", "room:home-lab", "family", "use"),
      wire("w-home-claude", "room:home-lab", "claude-laptop", "use", {
        ops: ["deploy.start", "compose.logs"],
        asks: "you" as MemberId,
      }),
      wire("w-media-dana", "room:media", "dana", "control"),
      wire("w-sites-you", "room:sites", "you", "control"),
      wire("w-office-you", "room:office", "you", "control"),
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
      // The machine studio uses photos on pi: a peer link that the Links lens draws.
      wire("w-photos-studio", "card:photos", "t3-studio", "use"),
      // The agent on studio calls the Anthropic API through its loopback mesh, and can do nothing else with the card.
      wire("w-anthropic-t3", "card:anthropic-7f3a1b", "t3-studio", "use", { ops: ["proxy.call"] }),
      // The machine pi uses the apps of Home lab on studio through one Room Wire: one peer link to the Room.
      wire("w-home-pi", "room:home-lab", "pi-agent", "use"),
      // A public site: anyone, signed in or not, views it.
      wire("w-trek-everyone", "card:trek-site", EVERYONE_MEMBER_ID, "view"),
      // The wiki on the LAN machine: everyone views it, so its daemon opens port 8080 on the LAN.
      wire("w-wiki-everyone", "card:wiki", EVERYONE_MEMBER_ID, "view"),
      // The top Room: the ops bot runs every op on every card and opens no site.
      wire("w-top-bot", `room:${KITSHN_ROOM_ID}`, "ops-bot", "control", { ops: ["*"] }),
      ...DEMO_ENV_WIRES,
    ],
  };
}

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
        appKindOf(card) === null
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
        cloudflare: cardId === "docs" ? [demoRouteProblem(now)] : [],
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
    async cardStays() {
      await wait();
      return null;
    },
    async removeService() {
      await wait();
      return { ok: true, data: {} };
    },
    async removeSite() {
      await wait();
      return { ok: true, data: {} };
    },
    async teardown() {
      await wait();
      return { ok: true, data: {} };
    },
    async restart() {
      await wait();
      return { ok: true, data: { restarted: true, activeSlot: "g", releaseTag: RIFFLE_RELEASES[0] } };
    },
    async rollback(_cardId, releaseTag) {
      await wait();
      return { ok: true, data: { releaseTag, previousReleaseTag: RIFFLE_RELEASES[0] } };
    },
    // riffle's machine keeps its release and the stores give every key; another app runs its GitHub workflow.
    async redeploy(cardId) {
      await wait();
      return cardId === "riffle"
        ? { ok: true, data: { mode: "machine", releaseTag: RIFFLE_RELEASES[0], jobId: "riffle-redeploy" } }
        : {
            ok: true,
            data: {
              mode: "github-dispatch",
              repo: "example/riffle",
              branch: "main",
              url: "https://github.com/example/riffle/actions/workflows/kitshn.yml",
            },
          };
    },
  };
}

type Failure = Extract<OpResult<OpName>, { error: unknown }>["error"];
const refuse = (code: Failure["code"], message: string) => ({ ok: false, error: { code, message } }) as const;

/** The delete gates of the Worker (packages/edge/src/v3/kernel/op.ts), with its words. */
function demoDeleteRefusal(snapshot: RoomsSnapshot, call: Call): string | null {
  const { graph } = snapshot;
  if (call.name === "room.delete") {
    const { roomId } = call.input;
    if (roomId === PRIVATE_ROOM_ID) return "The Private room stays.";
    if (graph.cards.some((card) => card.roomId === roomId))
      return `Room ${roomId} holds cards. Move them out first.`;
    if (graph.rooms.some((room) => room.parentRoomId === roomId))
      return `Room ${roomId} holds folders. Move them out first.`;
  }
  if (call.name === "card.delete" && graph.cards.some((each) => each.placeId === call.input.cardId))
    return `Card ${call.input.cardId} runs cards. Move or delete them first.`;
  if (call.name === "member.delete") {
    const { memberId } = call.input;
    const member = graph.members.find((each) => each.id === memberId);
    if (memberId === EVERYONE_MEMBER_ID) return "The built-in everyone Member stays.";
    if (member === undefined) return `No member ${memberId}.`;
    if (
      member.kind === "leaf" &&
      member.verifier === "place" &&
      graph.cards.some((c) => c.id === member.externalId)
    )
      return `${member.name} is the identity of the machine ${member.externalId}. Remove the machine instead.`;
    if (member.kind === "leaf" && member.verifier === "token")
      return `${member.name} is a token. Revoke it with device.revoke, which also deletes its Access service token.`;
    const approves = graph.wires.filter((wire) => wire.asks === memberId);
    if (approves.length > 0)
      return `${member.name} approves the Wires ${approves.map((wire) => wire.id).join(", ")}. Change their approver first.`;
    // As the kernel: a Wire whose approver set loses its last leaf would ask nobody.
    const before = buildGraph(graph);
    const after = buildGraph(applyCall(snapshot, call, "probe").graph);
    const orphaned = [...after.wires.values()].filter((wire) => {
      const asks = askedMember(wire.asks);
      return asks !== null && leavesOf(before, asks).size > 0 && leavesOf(after, asks).size === 0;
    });
    if (orphaned.length > 0)
      return `Without ${member.name}, nobody approves the Wires ${orphaned.map((wire) => wire.id).join(", ")}. Change their approver first.`;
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
    case "wire.share": {
      const { who, endsAt, timeZone = null } = call.input;
      const link = "https://kitshn.example.com/";
      const wires = who.map((each, index) => {
        const wireId = `${newId}-${index}` as WireId;
        if (!("create" in each))
          return {
            wireId,
            memberId: "memberId" in each ? each.memberId : (each.machine as string as MemberId),
            address: null,
            created: false,
            existing: false,
            invitation: null,
          };
        const address = normalAddress(each.create.externalId);
        return {
          wireId,
          memberId: `${newId}-guest-${index}` as MemberId,
          address,
          created: true,
          existing: false,
          invitation: invitationText({
            name: call.input.targetId,
            link,
            address,
            endsAt,
            ...(timeZone !== null && { timeZone }),
          }),
        };
      });
      return { changeId, wires, endsAt, timeZone, link };
    }
    case "member.set":
      return { memberId: call.input.memberId ?? (newId as MemberId), changeId };
    case "card.create":
      return { cardId: newId as CardId, changeId };
    case "pause.set":
      return { paused };
    case "ask.answer":
      return {};
    case "ask.cancel":
      return {};
    default:
      return { changeId };
  }
}

/** A History entry of the demo, with the cards that it touches for the card filter. */
type DemoChange = Omit<Change, "undoneBy"> & {
  readonly cards: readonly string[];
  /** The map before and after the change, for its detail in History. */
  readonly before: GraphInput;
  readonly after: GraphInput;
};

/** A kernel-like summary of a call, such as `card.move riffle games`, and the cards that it names. */
function describe(call: Call): Pick<DemoChange, "summary" | "memberName" | "cards"> {
  const input = call.input as Readonly<Record<string, unknown>>;
  const words = Object.values(input).filter((value): value is string => typeof value === "string");
  const cards = [input.cardId, input.targetKind === "card" ? input.targetId : null].filter(
    (value): value is string => typeof value === "string",
  );
  return { summary: [call.name, ...words].join(" "), memberName: "you", cards };
}

/**
 * The map after undoing one change whose map went from `before` to `after`, with every later change kept: what it added
 * goes, what it deleted comes back, and what it changed goes back to `before`. A row that a later change also touched
 * goes back to `before` too.
 */
export function revertChange(current: GraphInput, before: GraphInput, after: GraphInput): GraphInput {
  const revert = <T extends { readonly id: string }>(
    now: readonly T[],
    was: readonly T[],
    then: readonly T[],
  ) => {
    const wasById = new Map(was.map((row) => [row.id, row]));
    const thenById = new Map(then.map((row) => [row.id, row]));
    const kept = now.flatMap((row) => {
      const old = wasById.get(row.id);
      if (old === undefined) return thenById.has(row.id) ? [] : [row];
      return [JSON.stringify(old) === JSON.stringify(thenById.get(row.id)) ? row : old];
    });
    const present = new Set(kept.map((row) => row.id));
    const back = was.filter((row) => !thenById.has(row.id) && !present.has(row.id));
    return [...kept, ...back];
  };
  return {
    rooms: revert(current.rooms, before.rooms, after.rooms),
    cards: revert(current.cards, before.cards, after.cards),
    wires: revert(current.wires, before.wires, after.wires),
    members: revert(current.members, before.members, after.members),
  };
}

/** Three changes from before the demo opened. Their Undo reverts each of them on the map as it is now. */
const seedLog = (now: number, opening: GraphInput): DemoChange[] => {
  const without = (patch: Partial<Pick<GraphInput, "rooms" | "wires">>): GraphInput => ({
    ...opening,
    ...patch,
  });
  return [
    {
      id: "change-seed-1",
      at: now - DAY,
      memberName: "you",
      summary: "room.create Games",
      undoes: null,
      cards: [],
      before: without({ rooms: opening.rooms.filter((room) => room.id !== "games") }),
      after: opening,
    },
    {
      id: "change-seed-2",
      at: now - 2 * HOUR,
      memberName: "you",
      summary: "wire.set w-trek-everyone on card:trek-site",
      undoes: null,
      cards: ["trek-site"],
      before: without({ wires: opening.wires.filter((wire) => wire.id !== "w-trek-everyone") }),
      after: opening,
    },
    {
      id: "change-seed-3",
      at: now - 40 * MINUTE,
      memberName: "dana",
      summary: "wire.set w-mc-sam on card:minecraft",
      undoes: null,
      cards: ["minecraft"],
      before: without({ wires: opening.wires.filter((wire) => wire.id !== "w-mc-sam") }),
      after: opening,
    },
  ];
};

/** The demo has no Worker, so its map arrangement lives in this browser. */
const LAYOUT_KEY = "kitshn-layout-demo";
function readDemoLayout(key: string): Layout | null {
  try {
    const stored = localStorage.getItem(key);
    return stored === null ? null : decodeLayout(JSON.parse(stored));
  } catch {
    return null;
  }
}

/** The demo starts one deploy job on riffle this long after the map opens, to show the live job badge. */
export const DEMO_JOB_DELAY_MS = 1200;

/** The progress lines of the demo deploy job. */
const DEPLOY_LOG: readonly string[] = [
  "pull ghcr.io/example/riffle:sha-4f2c1d9",
  "layer 2/4 done",
  "layer 4/4 done",
  "create container riffle-web-1",
  "start riffle-web-1",
  "health check 1: 200 OK in 41 ms",
  "deploy done in 18.4 s",
];
const LOG_STEP_MS = 600;

/** A deploy job on riffle: one `job.updated` per log line, then success. */
function demoJob(emit: (event: LiveEvent) => void): () => void {
  const job = { type: "job.updated", jobId: "job-deploy", cardId: "riffle", kind: "deploy" } as const;
  let step = -1;
  const timer = setInterval(() => {
    step += 1;
    const line = DEPLOY_LOG[step];
    if (step === 0) emit({ ...job, state: "queued", progress: null });
    else if (line) emit({ ...job, state: "running", progress: line });
    else {
      clearInterval(timer);
      emit({ ...job, state: "succeeded", progress: DEPLOY_LOG.at(-1) ?? "done" });
    }
  }, LOG_STEP_MS);
  return () => clearInterval(timer);
}

const DEMO_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // An app card holds its own keys beside the vault that it reads.
  riffle: { ADMIN_TOKEN: "rfl-admin-4c1e9a" },
  secrets: {
    DATABASE_URL: "postgres://riffle:hunter2@db:5432/riffle",
    SESSION_KEY: "s3cr3t-session-key",
    ANTHROPIC_API_KEY: "sk-ant-demo-key",
    ...DEMO_KEY_VALUES,
  },
  config: { FEED_LIMIT: "200", LOG_LEVEL: "info" },
  ...DEMO_ENV_VALUES,
};
const DEMO_PREVIEW_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  config: { LOG_LEVEL: "debug" },
  ...DEMO_ENV_PREVIEW_VALUES,
};

/** The Member of the demo viewer. */
/** `DEVICE_INVITE_TTL_MS` of the Worker: an invite code works 15 minutes. */
export const DEVICE_INVITE_TTL_MS = 15 * 60 * 1000;

export interface DemoOptions {
  readonly latencyMs?: number;
  /** false: no Ask or job arrives on its own (tests). */
  readonly live?: boolean;
  /** Seed the pending move Asks that the map draws. Default: `live`, so tests opt in. */
  readonly moves?: boolean;
  /** Another map (demo-large.ts): its graph with what belongs to it, over the built-in snapshot. */
  readonly map?: Pick<RoomsSnapshot, "graph" | "layout"> & Partial<RoomsSnapshot>;
  /** kitshn came back from a copy. Default: `?returned=` of the address. */
  readonly returned?: ReturnState;
}

export function demoRoomsSource({
  latencyMs = LATENCY_MS,
  live = true,
  moves: withMoves = live,
  map,
  returned,
}: DemoOptions = {}): RoomsSource {
  // The layout stays outside `snapshot`, so Undo of a graph change never moves the arrangement back.
  const wait = () => new Promise((resolve) => setTimeout(resolve, latencyMs));
  const seed = map?.graph ?? withStrangers(demoGraph(Date.now()), visitorState());
  const back = demoReturn(
    seed,
    wait,
    () => snapshot,
    (left) => {
      setReturned(left);
      emit({ type: "graph.changed", changeId: null });
    },
    returned,
  );
  const graph0 = back?.snapshot.graph ?? seed;
  let snapshot: RoomsSnapshot = {
    graph: graph0,
    pauseMode: "off",
    viewer: DEMO_VIEWER,
    admin: true,
    canSwitchIdentity: true,
    noes: [
      {
        request: "ask-no-api",
        memberId: "riffle-repo" as MemberId,
        by: "dana" as MemberId,
        at: Date.now() - 20 * 86_400_000,
        text: 'Create Worker app "api" at api.example.com.',
      },
    ],
    layout: EMPTY_LAYOUT,
    recipeNeeds: demoRecipeNeeds(graph0),
    recipeCards: Object.values(DEMO_RECIPE.current.cards) as CardId[],
    connections: {
      studio: {
        agent: "connected",
        generation: "demo",
        lastSeen: Date.now(),
        tunnel: { state: "ready", observedAt: Date.now() },
      },
      pi: { agent: "disconnected", generation: null, lastSeen: Date.now() - 3 * HOUR, tunnel: null },
      attic: { agent: "connected", generation: null, lastSeen: null, tunnel: null },
    },
    cardHealth: demoHealth(Date.now()),
    placements: { riffle: { lastDeploy: "studio", deployed: true, busy: false } },
    emptySites: ["field-app"],
    siteReleases: {
      "trek-site": {
        revision: "20261201134000000-239b468ac1f0b6774de752",
        state: "routing",
        active: "20261201134000000-239b468ac1f0b6774de752",
        page: true,
      },
      handbook: {
        revision: "20261129125700000-66b4828751e90c716edd1c",
        state: "confirmed",
        active: "20261129125700000-66b4828751e90c716edd1c",
        page: true,
      },
    },
    cardAlerts: demoAlerts(graph0, Date.now()),
    cardIssues: demoCardIssues(Date.now()),
    liveMachines: demoLiveMachines(),
    ...map,
    ...back?.snapshot,
  };
  snapshot = demoWaits().in(snapshot);
  const setReturned = (left: RoomsSnapshot["returned"]) => {
    const { returned: _, ...rest } = snapshot;
    snapshot = left === undefined ? rest : { ...rest, returned: left };
  };
  const paused = () => snapshot.pauseMode !== "off";
  const layoutKey = map === undefined ? LAYOUT_KEY : `${LAYOUT_KEY}-map`;
  /** The tiles of each Screen. The one of the demo keeps the key from before there were several. */
  const keyOfTiles = (screen: string) => (screen === DEMO_SCREEN ? layoutKey : `${layoutKey}-${screen}`);
  const tilesOf = (screen: string) =>
    readDemoLayout(keyOfTiles(screen)) ??
    unsaved.get(screen) ??
    (screen === DEMO_SCREEN ? map?.layout : undefined) ??
    EMPTY_LAYOUT;
  const unsaved = new Map<string, Layout>();
  const screensNow = (): readonly ScreenShown[] => {
    const cards = snapshot.graph.cards.filter((each) => screenOf(each) !== null);
    const start = startScreen(cards);
    // A map of a test can have no Screen, and its tiles still need one.
    if (!start) {
      const alone = { tiles: FIRST_TILES, views: null, first: null, start: true, arranges: true };
      return [{ id: DEMO_SCREEN as CardId, name: "Screen", ...alone, layout: tilesOf(DEMO_SCREEN) }];
    }
    return [...(start ? [start] : []), ...cards.filter((each) => each !== start)].map((each) => ({
      id: each.id,
      name: each.name,
      ...screenOf(each)!,
      arranges: true,
      layout: tilesOf(each.id),
    }));
  };
  /** The changes that Undo may still revert. */
  const undoable = new Set<ChangeId>();
  /** What the History panel lists, newest last. */
  const log: DemoChange[] = seedLog(Date.now(), snapshot.graph);
  for (const entry of log) undoable.add(entry.id as ChangeId);
  const listeners = new Set<(event: LiveEvent) => void>();
  let ids = 0;
  let joinCodes = 0;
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
    undoable.add(changeId);
    log.push({ ...entry, id: changeId, at: Date.now(), undoes, before: snapshot.graph, after: next.graph });
    snapshot = next;
    emit({ type: "graph.changed", changeId });
    return changeId;
  };
  const commit = (next: RoomsSnapshot, call: Call): ChangeId => {
    const entry = describe(call);
    // As the kernel: the summary keeps the name of a deleted Member, which the graph no longer has.
    const gone =
      call.name === "member.delete"
        ? snapshot.graph.members.find((each) => each.id === call.input.memberId)
        : undefined;
    return record(
      next,
      gone === undefined ? entry : { ...entry, summary: `${entry.summary} ${gone.name}` },
      call.name === "change.undo" ? call.input.changeId : null,
    );
  };

  /** Another computer, or none yet, holds the machine: none of its apps is there. */
  const withComputer = (placeId: string, key: JsonObject): RoomsSnapshot => {
    const placements = { ...snapshot.placements };
    for (const each of snapshot.graph.cards)
      if (each.placeId === placeId && workloadDriver(each) !== null)
        placements[each.id] = { lastDeploy: null, deployed: false, busy: false, missing: true };
    const cards = snapshot.graph.cards.map((each): Card => {
      const { place, workload } = each.capabilities;
      if (each.placeId === placeId && workload !== undefined && key["kind"] === "public") {
        const { deploy: _deploy, configDrift: _drift, ...config } = workload.config;
        return { ...each, capabilities: { ...each.capabilities, workload: { ...workload, config } } };
      }
      if (each.id !== placeId || place === undefined) return each;
      const config = { ...place.config, machine: { key } };
      return { ...each, capabilities: { ...each.capabilities, place: { ...place, config } } };
    });
    return {
      ...snapshot,
      graph: { ...snapshot.graph, cards },
      ...(key["kind"] === "public" ? { placements } : {}),
    };
  };

  /**
   * A demo join plays out as a real one, so the join dialog shows each step: the machine trades the code (its place
   * card lands), its daemon connects, and later `kitshn ssh install` makes SSH ready.
   */
  const demoJoin = (placeId: string, roomId: string, name: string) => {
    const old = snapshot.graph.cards.find((each) => each.id === placeId);
    const status = (sshReady: boolean) =>
      emit({
        type: "place.status",
        placeId,
        status: {
          version: "3.0.0-demo",
          os: "linux x64",
          plugins: ["compose", "sites"],
          sshReady,
          ...(sshReady
            ? {}
            : {
                sshFirst: {
                  command:
                    "sudo /home/sam/.local/bin/kitshn ssh install --data /home/sam/.local/share/kitshn",
                },
              }),
        },
      });
    setTimeout(() => {
      if (old !== undefined) {
        record(
          withComputer(placeId, { kind: "public", publicKey: `demo-key-${joinCodes}` }),
          { summary: `machine.connect_again ${name} ${placeId}`, memberName: "you", cards: [placeId] },
          null,
        );
        return emit({ type: "place.status", placeId, status: null });
      }
      const place = card(placeId, roomId, { name, capabilities: { place: { kind: "machine" } } });
      const next = { ...snapshot, graph: { ...snapshot.graph, cards: [...snapshot.graph.cards, place] } };
      record(next, { summary: `machine.join ${name} ${placeId}`, memberName: "you", cards: [placeId] }, null);
    }, DEMO_JOIN_MS.registered);
    setTimeout(() => status(false), DEMO_JOIN_MS.online);
    setTimeout(() => status(true), DEMO_JOIN_MS.ssh);
  };

  const values = new Map(
    Object.entries(DEMO_VALUES).map(([id, rows]) => [id, new Map(Object.entries(rows))]),
  );
  const previews = new Map(
    Object.entries(DEMO_PREVIEW_VALUES).map(([id, rows]) => [id, new Map(Object.entries(rows))]),
  );
  /** The sealed keys of each card: every demo key of a card outside `DEMO_PLAIN_CARDS` starts as a secret. */
  const secretKeys = new Map(
    Object.entries(DEMO_VALUES).map(([id, rows]) => [
      id,
      new Set(DEMO_PLAIN_CARDS.has(id) ? [] : Object.keys(rows)),
    ]),
  );
  /** The values of a card, as the `secrets` plugin checks it: every card holds them; a missing card or a pause refuses. */
  const storeRows = (cardId: CardId) => {
    if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to use secrets and values.");
    const found = snapshot.graph.cards.find((each) => each.id === cardId);
    if (!found) throw new PluginOpRefused(`No card ${cardId}.`);
    const rows = values.get(cardId) ?? new Map<string, string>();
    const overrides = previews.get(cardId) ?? new Map<string, string>();
    const secrets = secretKeys.get(cardId) ?? new Set<string>();
    values.set(cardId, rows);
    previews.set(cardId, overrides);
    secretKeys.set(cardId, secrets);
    return { card: found, rows, overrides, secrets };
  };
  const valuesChanged = (cardId: CardId) => {
    snapshot = { ...snapshot, storesRevision: crypto.randomUUID() };
    emit({ type: "card.alerts", cardId });
  };
  const stores: StoresSource = {
    async list(cardId) {
      await wait();
      const { card: found, rows, overrides, secrets } = storeRows(cardId);
      const data = storeData(found);
      // The answer of `secrets.list`: a plain value carries its value, a secret its name only.
      return decodeStoreList({
        keys: [...rows.keys()].sort().map((key) => ({
          key,
          secret: secrets.has(key),
          allowInPreviews: allowsPreview(data, key),
          previewOverride: overrides.has(key),
          ...(secrets.has(key)
            ? {}
            : {
                value: rows.get(key),
                ...(overrides.has(key) ? { previewValue: overrides.get(key) } : {}),
              }),
        })),
      });
    },
    async read(cardId, key) {
      await wait();
      const value = storeRows(cardId).rows.get(key);
      if (value === undefined) throw new PluginOpRefused(`${cardId} has no key ${key}.`);
      return value;
    },
    async set(cardId, key, value, preview, secret) {
      await wait();
      const { rows, overrides, secrets } = storeRows(cardId);
      if (preview && !rows.has(key)) throw new PluginOpRefused(`${cardId} has no key ${key} to override.`);
      (preview ? overrides : rows).set(key, value);
      if (!preview) {
        if (secret) secrets.add(key);
        else secrets.delete(key);
      }
      valuesChanged(cardId);
    },
    async delete(cardId, key, preview) {
      await wait();
      const { rows, overrides, secrets } = storeRows(cardId);
      overrides.delete(key);
      if (!preview) {
        rows.delete(key);
        secrets.delete(key);
      }
      valuesChanged(cardId);
    },
    async configureActions(cardId, actions, mode) {
      await wait();
      if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to change the map.");
      const stamped =
        actions === null
          ? null
          : (Object.fromEntries(
              Object.entries(actions).map(([name, action]) => [
                name,
                { ...(action as JsonObject), grantedBy: "you" },
              ]),
            ) as JsonObject);
      const cards = snapshot.graph.cards.map((each) => {
        if (each.id !== cardId) return each;
        const { actions: previous, ...rest } = each.capabilities;
        if (
          mode === "append" &&
          Object.keys(stamped ?? {}).some((key) => Object.hasOwn(previous?.config ?? {}, key))
        )
          throw new PluginOpRefused("That Action name is already in use.");
        return {
          ...each,
          capabilities:
            stamped === null
              ? rest
              : {
                  ...rest,
                  actions: {
                    version: (each.capabilities.actions?.version ?? 0) + 1,
                    config: mode === "append" ? { ...previous?.config, ...stamped } : stamped,
                    grantedBy: "you",
                  },
                },
        };
      });
      record(
        { ...snapshot, graph: { ...snapshot.graph, cards } },
        { summary: `actions.configure ${cardId}`, memberName: "you", cards: [cardId] },
        null,
      );
    },
    ...demoEnvOps({
      wait,
      graph: () => snapshot.graph,
      rows: (storeId) => {
        const rows = values.get(storeId);
        return rows === undefined
          ? null
          : {
              rows,
              overrides: previews.get(storeId) ?? new Map(),
              secrets: secretKeys.get(storeId) ?? new Set(),
            };
      },
      async run(call) {
        await wait();
        const notice = resultNotice(run(call));
        if (notice !== null) throw new PluginOpRefused(notice);
      },
    }),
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
        identityId: null,
        identityName: null,
        expiresAt: Date.now() + DEVICE_INVITE_TTL_MS,
      };
    },
    // It only takes access away, so it runs during a Pause too, as on the Worker.
    async revoke(memberId) {
      await wait();
      const { graph } = snapshot;
      const found = graph.members.find((each) => each.id === memberId);
      if (found?.kind !== "leaf" || found.verifier !== "token")
        throw new PluginOpRefused(
          `Member ${memberId} is no token.`,
          false,
          found === undefined ? "not-found" : "invalid",
        );
      const approves = graph.wires.filter((each) => each.asks === memberId);
      if (approves.length > 0)
        throw new PluginOpRefused(
          `${found.name} approves the Wires ${approves.map((each) => each.id).join(", ")}. Change their approver first.`,
          false,
          "invalid",
        );
      const members = graph.members
        .filter((each) => each.id !== memberId)
        .map((each) =>
          each.kind === "set"
            ? { ...each, memberIds: each.memberIds.filter((id) => id !== memberId) }
            : each.kind === "identity"
              ? { ...each, leafIds: each.leafIds.filter((id) => id !== memberId) }
              : each,
        );
      const wires = graph.wires.filter((each) => each.who !== memberId);
      const next = { ...snapshot, graph: { ...graph, members, wires } };
      const entry = { summary: `device.revoke ${found.name} ${memberId}`, memberName: "you", cards: [] };
      // The demo has no Access, so it answers as for a token that an invite made and kitshn deleted.
      return { changeId: record(next, entry, null), serviceTokenDeleted: true };
    },
    async askAgain(request) {
      await wait();
      const no = snapshot.noes?.find((each) => each.request === request);
      if (!no)
        throw new PluginOpRefused(
          "There is no such no any more. The repository can ask.",
          false,
          "not-found",
        );
      const next = { ...snapshot, noes: snapshot.noes?.filter((each) => each !== no) };
      const entry = { summary: `deploy.ask_again ${no.memberId} api`, memberName: "you", cards: [] };
      record(next, entry, null);
    },
  };

  /** The pending move Asks: an answer or a cancel takes one out, as on the Worker. */
  const moves = withMoves ? demoMoveAsks(Date.now()) : { toAnswer: [], mine: [] };
  const drop = (list: AskView[], askId: string) => {
    const at = list.findIndex((ask) => ask.id === askId);
    return at < 0 ? null : (list.splice(at, 1)[0] ?? null);
  };
  // A new demo map starts a new Ask queue, which `/ask/<askId>?demo=1` shares (demo-queue.ts).
  resetDemoQueue();
  const askSource = { ...demoSource({ moves: withMoves }), requests: demoRequests() };
  const issueMutes = demoIssueMutes(wait);
  const jobs = {
    ...demoJobs(wait),
    async update(...[placeId, jobIds]: Parameters<JobsSource["update"]>): ReturnType<JobsSource["update"]> {
      await wait();
      const connection = snapshot.connections![placeId]!;
      const next: MachineConnection = {
        ...connection,
        update: { why: "starting", since: connection.update!.since, count: 0, open: [] },
      };
      snapshot = { ...snapshot, connections: { ...snapshot.connections, [placeId]: next } };
      emit({ type: "place.connection", placeId, connection: next });
      return { ok: true, data: { closed: jobIds.length } };
    },
  };
  /** What an approved Ask of this map runs, as the caller retries it once the Ask is approved. */
  const onApproved = new Map<string, () => void>();
  /** The Asks of the queue whose answer this map has acted on. */
  const settled = new Set<string>();
  let asked = 0;

  /** An Ask that the demo viewer makes: it waits in the shared queue until someone answers it. */
  const makeAsk = (
    op: string,
    level: AskView["level"],
    command: string,
    target: { readonly cardId: CardId | undefined; readonly roomId: RoomId | null },
    approver: string,
    intent: string | null,
    retry: () => void,
    moves?: MoveTargets,
  ): OpResult<OpName> => {
    asked += 1;
    const card = snapshot.graph.cards.find((each) => each.id === target.cardId);
    const room = snapshot.graph.rooms.find((each) => each.id === target.roomId);
    const askId = `ask-demo-${asked}` as AskView["id"];
    addDemoAsk({
      id: askId,
      caller: { id: DEMO_VIEWER, name: "you", verifier: "person" },
      approver,
      card: card === undefined ? null : { id: card.id, name: cardFace(card).title },
      room: room === undefined ? null : { id: room.id, name: room.name },
      op,
      ...(moves && { moves }),
      level,
      command,
      decision: says(
        op.startsWith("action.") ? { lost: "Undo cannot take back what an action did." } : "history",
      ),
      intent,
      requested: "once",
      needsPasskey: false,
      expiresAt: Date.now() + HOUR,
      state: { status: "pending" },
      placeRunsOn: null,
      choices: null,
      chosenPlaceId: null,
      deploy: null,
    });
    onApproved.set(askId, retry);
    emit({ type: "ask.created", askId });
    return { ok: false, askId };
  };

  /** Acts on an answer of the queue: an approved Ask runs its call once, and the map hears that it is answered. */
  const settle = (askId: string, answer: DemoAnswer) => {
    if (settled.has(askId)) return;
    settled.add(askId);
    const queued =
      drop(moves.toAnswer, askId) ?? readDemoQueue().made.find((ask) => ask.id === askId) ?? null;
    // The demo agent retries an approved move at once, as an agent does after `ask.read` says approved.
    const move = queued?.moves;
    if (answer === "approved" && !onApproved.has(askId) && move?.what.targetKind === "card")
      run({ name: "card.move", input: { cardId: move.what.targetId, toRoomId: move.toRoomId } }, true);
    if (answer === "approved") onApproved.get(askId)?.();
    onApproved.delete(askId);
    emit({ type: "ask.answered", askId: askId as AskView["id"], state: answer });
  };

  /** A demo Action asks first when the one rule says so, as `action.<name>` does on the Worker. */
  const runAction: RunAction = async (cardId, action, params, opts) => {
    const graph = buildGraph(snapshot.graph);
    const card = graph.cards.get(cardId);
    const options = { complete: true, pauseMode: snapshot.pauseMode };
    const op = actionOp(action.name);
    if (
      card !== undefined &&
      cardOpGate(graph, DEMO_VIEWER, card, action.level, op, Date.now(), options).kind === "ask"
    ) {
      await wait();
      const gate = cardOpGate(graph, DEMO_VIEWER, card, action.level, op, Date.now(), options);
      return makeAsk(
        op,
        action.level,
        `${op} ${JSON.stringify({ cardId, params })}`,
        { cardId, roomId: card.roomId },
        (gate.kind === "ask" ? gate.approverName : undefined) ?? "an owner",
        opts.intent ?? null,
        () => void jobs.run(cardId, action, params, opts),
      );
    }
    return jobs.run(cardId, action, params, opts);
  };

  /** `approved`: the caller retries a call whose Ask was approved, so it runs with no second Ask. */
  const organize = demoOrganizer();
  const run = (
    call: Call,
    approved = false,
    options?: Parameters<RoomsSource["call"]>[2],
  ): OpResult<OpName> => {
    if (call.name === "ask.cancel") {
      const queue = readDemoQueue();
      const inQueue =
        queue.made.some((ask) => ask.id === call.input.askId) &&
        queue.answers[call.input.askId] === undefined;
      if (drop(moves.mine, call.input.askId) === null && !inQueue)
        return refuse("not-found", `No request ${call.input.askId}.`);
      if (inQueue) {
        settled.add(call.input.askId);
        onApproved.delete(call.input.askId);
        answerDemoAsk(call.input.askId, "denied");
      }
      emit({ type: "ask.answered", askId: call.input.askId, state: "denied" });
      return { ok: true, data: {} };
    }
    // The demo misses no answer, and a read is no change of its History.
    if (call.name === "ask.read") return refuse("internal", "The demo tells each answer at once.");
    if (call.name === "change.undo") {
      const entry = log.find((each) => each.id === call.input.changeId);
      if (!entry || !undoable.has(call.input.changeId))
        return refuse("not-found", `No change ${call.input.changeId}.`);
      // Undo reverts this change only: the changes after it stay.
      const graph = revertChange(snapshot.graph, entry.before, entry.after);
      try {
        buildGraph(graph);
      } catch {
        return refuse("refused", "A later change depends on this one, so it cannot be undone alone.");
      }
      undoable.delete(call.input.changeId);
      return { ok: true, data: { changeId: commit({ ...snapshot, graph }, call) } };
    }
    if (call.name === "pause.set") {
      if (call.input.restartPages) {
        const { pageStop: _, ...running } = snapshot;
        snapshot = running;
      } else snapshot = { ...snapshot, pauseMode: pauseModeOf(call.input) };
      if (back !== null && snapshot.returned === "waits") setReturned(back.afterResume());
      emit({ type: "graph.changed", changeId: null });
      return { ok: true, data: { paused: paused() } };
    }
    // Until the first Resume after a return, only these two run.
    const takesOut =
      snapshot.returned === "waits" && (call.name === "member.delete" || call.name === "wire.delete");
    if (paused() && !takesOut) return refuse("paused", "kitshn is paused. Resume to change the map.");
    if (call.name === "card.stage_icon") {
      const { base64, contentType } = call.input;
      const image = new Blob([unbase64(base64)], { type: contentType });
      return { ok: true, data: { icon: "image:" + URL.createObjectURL(image) } };
    }
    if (call.name === "organize.createRoomAndMove") {
      const { cards, parentRoomId, wires } = call.input;
      return organize(
        snapshot,
        call,
        options?.passkey === true,
        (text, approver, approve) =>
          makeAsk(
            call.name,
            "control",
            text,
            { cardId: cards[0]?.cardId, roomId: parentRoomId },
            approver,
            options?.intent ?? null,
            approve,
          ) as OpResult<typeof call.name>,
        (next, roomId) =>
          record(
            next,
            {
              summary: `${call.name} ${roomId} ${cards.length} ${wires.length}`,
              memberName: "you",
              cards: cards.map((c) => c.cardId),
            },
            null,
          ),
      );
    }
    if (call.name === "machine.join") {
      // As the Worker: a one-time code, and no change until the machine joins.
      const again = call.input.placeId;
      const machine = snapshot.graph.cards.find((each) => each.id === again);
      if (again !== undefined) {
        if (machine === undefined || !isMachineCard(machine))
          return refuse("not-found", `No machine ${again}.`);
        joinCodes += 1;
        const name = cardFace(machine).title;
        if (call.input.cutOff) {
          record(
            withComputer(again, { kind: "waiting" }),
            { summary: `machine.cut_off ${name} ${again}`, memberName: "you", cards: [again] },
            null,
          );
          emit({ type: "place.status", placeId: again, status: null });
        }
        demoJoin(again, machine.roomId, name);
        const token = `kjt_demo${String(joinCodes).padStart(4, "0")}`;
        return {
          ok: true,
          data: { token, expiresAt: Date.now() + HOUR, roomId: machine.roomId, placeId: machine.id },
        };
      }
      const roomId = call.input.roomId ?? PRIVATE_ROOM_ID;
      if (!snapshot.graph.rooms.some((room) => room.id === roomId))
        return refuse("not-found", `No Room ${roomId}.`);
      joinCodes += 1;
      const token = `kjt_demo${String(joinCodes).padStart(4, "0")}`;
      const placeId = `demo-join-${joinCodes}`;
      demoJoin(placeId, roomId, call.input.name ?? "machine");
      return { ok: true, data: { token, expiresAt: Date.now() + HOUR, roomId, placeId } };
    }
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
    // As the Worker: a move that the one rule answers with an Ask waits for its answer, and changes nothing yet.
    if (call.name === "card.move" && !approved) {
      const graph = buildGraph(snapshot.graph);
      const card = graph.cards.get(call.input.cardId);
      const gate =
        card === undefined
          ? null
          : moveGate(graph, DEMO_VIEWER, [card], call.input.toRoomId, Date.now(), {
              complete: true,
              pauseMode: snapshot.pauseMode,
            });
      if (card !== undefined && gate?.kind === "ask") {
        const input = { cardId: call.input.cardId, toRoomId: call.input.toRoomId };
        return makeAsk(
          "card.move",
          "control",
          `move the card ${card.id} to the Room ${input.toRoomId}`,
          { cardId: card.id, roomId: card.roomId },
          gate.approverName ?? "an owner",
          null,
          () => void run({ name: "card.move", input }, true),
          { what: cardTarget(card.id), toRoomId: input.toRoomId },
        );
      }
    }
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
    checkRoute: async () => ({ outcome: "unavailable" }),
    load: async () => ({
      ...withScreens(snapshot, screensNow()),
      recipeNeeds: demoRecipeNeeds(snapshot.graph),
      views: demoViews(snapshot.graph, Date.now()),
    }),
    async saveTiles(tiles, screen) {
      const layout = patchTiles(tilesOf(screen), tiles);
      unsaved.set(screen, layout);
      try {
        localStorage.setItem(keyOfTiles(screen), JSON.stringify(layout));
      } catch {
        // A full or blocked storage only loses the arrangement, which is visual.
      }
    },
    async call(name, input, options) {
      await wait();
      return run({ name, input } as Call, false, options) as OpResult<typeof name>;
    },
    subscribe(onEvent, onStatus) {
      listeners.add(onEvent);
      onStatus("open");
      // An answer on `/ask/<askId>?demo=1` in another tab lands here.
      const onStorage = (event: StorageEvent) => {
        if (!isDemoQueueEvent(event)) return;
        for (const [askId, answer] of Object.entries(readDemoQueue().answers)) settle(askId, answer);
      };
      window.addEventListener("storage", onStorage);
      if (!live)
        return () => {
          listeners.delete(onEvent);
          window.removeEventListener("storage", onStorage);
        };
      const ask = setTimeout(() => onEvent({ type: "ask.created", askId: "ask-deploy" }), DEMO_ASK_DELAY_MS);
      let stopJob = () => {};
      const job = setTimeout(() => (stopJob = demoJob(onEvent)), DEMO_JOB_DELAY_MS);
      return () => {
        listeners.delete(onEvent);
        window.removeEventListener("storage", onStorage);
        clearTimeout(ask);
        clearTimeout(job);
        stopJob();
      };
    },
    asks: {
      ...askSource,
      async answer(input, options) {
        const result = await askSource.answer(input, options);
        settle(input.askId, input.answer === "approve" ? "approved" : "denied");
        return result;
      },
    },
    panels: withIssueMutes(
      issueMutes,
      demoPanelsSource({
        wait,
        changeGraphs: (changeId) => log.find((entry) => entry.id === changeId) ?? null,
        async cardJobs() {
          const lists = await Promise.all(
            (["riffle", "studio"] as CardId[]).map(async (cardId) => {
              const result = await jobs.list(cardId);
              return result.ok ? result.data.jobs : [];
            }),
          );
          return lists.flat();
        },
        graph: () => snapshot.graph,
        ...(back !== null && { returned: back.source }),
        changes: (cardId) =>
          log
            .filter((entry) => cardId === null || entry.cards.includes(cardId))
            .map(({ cards: _cards, before: _before, after: _after, ...entry }) => ({
              ...entry,
              undoneBy: log.find((other) => other.undoes === entry.id)?.id ?? null,
            }))
            .reverse(),
      }),
    ),
    // The Inbox and `/ask` read one queue. The Inbox holds the Asks that wait for you; the Asks that you made wait for
    // their approver, whom `/ask/<askId>?demo=1` plays.
    inbox: async () =>
      (await askSource.load(null as never)).filter(
        (ask) => ask.caller.id !== DEMO_VIEWER && statusAt(ask, Date.now()) === "pending",
      ),
    mine: async () => [
      ...moves.mine,
      ...unanswered(readDemoQueue().made).filter((ask) => ask.caller.id === DEMO_VIEWER),
    ],
    // The demo plays live logs on each app card, as the Worker serves logs only there (K-1802).
    logs: (card) => (resourceLogs(card) === null ? null : demoLogs(card.id)),
    apps: demoAppOps(wait, () => snapshot.graph),
    jobs,
    runAction,
    actionSchedules: demoActionSchedules(wait, jobs.runs, issueMutes),
    events: demoEvents(wait, Date.now(), paused),
    stores,
    recipes: demoRecipes(wait),
    devices,
    sites: demoSites({
      wait,
      changed: () => emit({ type: "graph.changed", changeId: null }),
      graph: () => snapshot.graph,
      paused,
      configure(cardId, active) {
        const cards = snapshot.graph.cards.map((each) =>
          each.id === cardId
            ? {
                ...each,
                capabilities: {
                  ...each.capabilities,
                  data: {
                    version: (each.capabilities.data?.version ?? 0) + 1,
                    config: active as JsonObject,
                    grantedBy: "you",
                  },
                },
              }
            : each,
        );
        const next = { ...snapshot, graph: { ...snapshot.graph, cards } };
        record(next, { summary: `site.configure ${cardId}`, memberName: "you", cards: [cardId] }, null);
      },
      record: (cardId, summary) =>
        void record({ ...snapshot }, { summary, memberName: "you", cards: [cardId] }, null),
    }),
    async linkRepo(cardId, repo, settings) {
      await wait();
      if (paused()) throw new Error("Kitshn is paused.");
      const cards = snapshot.graph.cards.map((each) =>
        each.id !== cardId
          ? each
          : {
              ...each,
              capabilities: {
                ...each.capabilities,
                repo: {
                  version: 1,
                  config: {
                    trustedRefs: DEFAULT_DEPLOY_REFS,
                    previewTrust: "same-repo",
                    ...each.capabilities.repo?.config,
                    ...settings,
                    repo,
                    repoId: "101",
                  } as JsonObject,
                  grantedBy: null,
                },
              },
            },
      );
      record(
        { ...snapshot, graph: { ...snapshot.graph, cards } },
        { summary: "github.link_repo " + cardId + " " + repo, memberName: "you", cards: [cardId] },
        null,
      );
    },
    endpoints: withTokens(
      demoProxyTokens(wait, paused),
      demoEndpoints({
        wait,
        graph: () => snapshot.graph,
        paused,
        configure(cardId, endpoint) {
          // As the Worker stores it: the input of `proxy.configure`, with the card of the key as a `uses` link.
          const { grantedBy: _, ...input } = endpoint;
          const sent = configureInput(cardId, input);
          const vault = "vaultId" in sent ? sent.vaultId : null;
          const config = sent.proxy as unknown as JsonObject;
          const cards = snapshot.graph.cards.map((each) =>
            each.id === cardId
              ? {
                  ...each,
                  links: [
                    ...each.links.filter((link) => link.relation !== "uses"),
                    ...(vault === null ? [] : [{ relation: "uses" as const, toCardId: vault, config: {} }]),
                  ],
                  capabilities: {
                    ...each.capabilities,
                    proxy: { version: (each.capabilities.proxy?.version ?? 0) + 1, config, grantedBy: "you" },
                  },
                }
              : each,
          );
          const next = { ...snapshot, graph: { ...snapshot.graph, cards } };
          record(next, { summary: `proxy.configure ${cardId}`, memberName: "you", cards: [cardId] }, null);
        },
      }),
    ),
    siteMeta: createSiteMetaStore(
      demoFetchMeta((cardId) => {
        const found = snapshot.graph.cards.find((each) => each.id === cardId);
        return found ? cardFace(found).address : null;
      }, wait),
    ),
    async upload(cardId) {
      // The demo keeps no bytes: the panel previews the files and shows how a new version ends.
      await wait();
      return { cardIds: [cardId] };
    },
  };
}

/** The demo panels, with the mutes that the Health view reads beside them. */
function withIssueMutes<T extends object>(mutes: IssueMutesSource, panels: T): T {
  registerIssueMutes(panels, mutes);
  return panels;
}

/** The mutes of the demo viewer, kept in memory like the Worker's `notify_mutes`. */
export function demoIssueMutes(
  wait: () => Promise<unknown>,
  seed: IssueMutes = DEMO_MUTES,
): IssueMutesSource {
  let mutes: Record<string, number | "forever"> = { ...seed };
  return {
    async read() {
      await wait();
      return { ...mutes };
    },
    async mute(kind, cardId, until) {
      await wait();
      const key = cardId === null ? kind : `${kind}@${cardId}`;
      const { [key]: _old, ...rest } = mutes;
      mutes = until === null ? rest : { ...rest, [key]: until };
    },
  };
}

/** The endpoints of the demo, with the issued tokens of its proxies. */
const withTokens = <T extends object>(
  tokens: ProxyTokensSource,
  endpoints: T,
): T & { tokens: ProxyTokensSource } => ({
  ...endpoints,
  tokens,
});

/** The issued tokens of the demo proxies, kept in memory: the demo map draws no `proxy_token` Member. */
export function demoProxyTokens(wait: () => Promise<unknown>, paused: () => boolean): ProxyTokensSource {
  const now = Date.now();
  let tokens: (ProxyToken & { readonly cardId: string })[] = [
    {
      cardId: "openai-2c9d41",
      memberId: DEMO_PROXY_TOKEN,
      name: "CI on GitHub",
      endsAt: now + 60 * DAY,
      createdAt: now - 30 * DAY,
      rules: [{ methods: ["POST"], path: "/v1/responses" }],
    },
    {
      cardId: "openai-2c9d41",
      memberId: "ptok-old",
      name: "Laptop script",
      endsAt: now - 2 * DAY,
      createdAt: now - 32 * DAY,
      rules: null,
    },
  ];
  let issued = 0;
  return {
    async list(cardId) {
      await wait();
      return tokens.filter((token) => token.cardId === cardId);
    },
    async issue(cardId, input): Promise<IssuedToken> {
      await wait();
      if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to issue a token.");
      issued += 1;
      const memberId = `ptok-demo-${issued}`;
      const endsAt = Date.now() + input.expiresInDays * DAY;
      tokens = [
        ...tokens,
        {
          cardId,
          memberId,
          name: input.name,
          endsAt,
          createdAt: Date.now(),
          rules: input.rules ?? null,
        },
      ];
      return {
        token: `kitshn_proxy_grant_${memberId}.d3m0n0nce${issued}.${"x".repeat(43)}`,
        memberId,
        endsAt,
      };
    },
    async revoke(_cardId, memberId) {
      await wait();
      if (paused()) throw new PluginOpRefused("kitshn is paused. Resume to revoke a token.");
      tokens = tokens.filter((token) => token.memberId !== memberId);
    },
  };
}
