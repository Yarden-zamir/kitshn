// The `?demo=large` map: 21 Rooms with 138 cards, the size and the shape of a real one, with invented names of a
// realistic length. The screenshots, the legibility check and the pan and zoom timings (scripts/map-readable.ts) run
// on it.
import {
  isView,
  PLACE_EDGE_ID,
  type GraphInput,
  type JsonObject,
  type Member,
  type MemberId,
  type Room,
  type RoomId,
  type Wire,
} from "@kitshn/core/client";
import { capabilityCard } from "./capability-card.ts";
import { DEMO_SCREEN, demoGraph, demoRoomsSource } from "./demo.ts";
import { EMPTY_LAYOUT, type Layout } from "./grid.ts";
import { EVERYONE_MEMBER_ID, KITSHN_ROOM_ID, PRIVATE_ROOM_ID } from "./model.ts";
import type { RoomsSource } from "./source.ts";

/**
 * One line per Room: its name, then its cards. `Name @host` is an app with an address, `Name !stopped` one that is
 * down, `Name $` a store, `Name #` a repository, `Name *` a machine, `Name ~` a page, `Name ^` the built-in
 * Cloudflare edge that the pages run on. `Folder / Name` puts it in a
 * Folder of the Room, and `Name < Store` reads that store.
 */
const ROOMS: readonly (readonly [name: string, ...cards: string[]])[] = [
  [
    "Private",
    "Tax return 2025.html ~",
    "Packing list ~",
    "Router admin @router.example.com",
    "localhost:5173",
    "localhost:8080",
    "Salary notes ~",
    "Moving checklist ~",
    "Draft invitation ~",
    "wedding-speech.html ~",
    "Scratchpad ~",
    "example.com",
    "Cloudflare edge ^",
    "Old backup index ~",
    "Receipts March ~",
    "Previews / pr-118",
    "Previews / pr-121",
    "Previews / pr-124 !stopped",
    "Previews / pr-130",
    "Family tree ~",
    "Garden plan.html ~",
  ],
  [
    "Home automation",
    "Home Assistant @home.example.com < Home secrets",
    "Zigbee2MQTT @zigbee.example.com",
    "Mosquitto broker",
    "Node-RED @flows.example.com < Home secrets",
    "Home secrets $",
    "Frigate cameras @cameras.example.com < Media secrets",
    "ESPHome",
    "Doorbell bridge !stopped",
    "Energy dashboard @energy.example.com",
    "Thermostat sync",
    "Blinds scheduler",
    "Lighting scenes",
    "Sensors / Hallway motion",
    "Sensors / Basement humidity",
    "Sensors / Balcony weather",
    "Sensors / Freezer alarm",
    "Vacuum map",
  ],
  [
    "Monitoring",
    "Grafana @grafana.example.com < Monitoring secrets",
    "Prometheus @prometheus.example.com",
    "Loki",
    "Alertmanager @alerts.example.com < Monitoring secrets",
    "Monitoring secrets $",
    "Uptime Kuma @status.example.com",
    "Node exporter",
    "Blackbox exporter",
    "cAdvisor",
    "Tempo",
    "Speedtest tracker @speed.example.com",
    "Certificate watcher",
    "Disk health !stopped",
    "Network probes",
    "On-call calendar ~",
    "Incident notes ~",
  ],
  [
    "Media",
    "Jellyfin @watch.example.com",
    "Audiobookshelf @books.example.com",
    "Navidrome @music.example.com",
    "Photo library @photos.example.com < Media secrets",
    "Media secrets $",
    "Subtitle finder",
    "Transcoder",
    "Podcast archive",
    "Cover art cache",
    "Playlist importer",
    "Recipe videos @cooking.example.com",
    "Slideshow",
    "Radio streams !stopped",
  ],
  [
    "Developer tools",
    "Gitea @git.example.com < Developer secrets",
    "Package registry @packages.example.com < Developer secrets",
    "Developer secrets $",
    "example/dotfiles #",
    "example/website #",
    "example/infrastructure #",
    "Code search @search.example.com",
    "Build cache",
    "Regex playground ~",
    "JSON formatter ~",
  ],
  [
    "Websites",
    "Personal blog @blog.example.com < Website values",
    "Portfolio @portfolio.example.com < Website values",
    "Documentation @docs.example.com",
    "Link shortener @go.example.com < Website values",
    "Website values $",
    "Newsletter archive ~",
    "Changelog ~",
  ],
  [
    "AI assistants",
    "Open WebUI @chat.example.com < Model keys",
    "Model keys $",
    "Whisper transcriber",
    "Embedding service",
    "Prompt library ~",
    "Agent playground @agents.example.com < Developer secrets",
    "Vector database",
  ],
  [
    "Productivity",
    "Reading list @reading.example.com",
    "Shared calendar @calendar.example.com",
    "Kanban board @boards.example.com",
    "Bookmarks",
    "Meeting notes ~",
    "Habit tracker",
  ],
  [
    "Backups",
    "Backup server @backups.example.com < Backup keys",
    "Backup keys $",
    "Offsite copy < Backup keys",
    "Database dumps < Backup keys",
    "Restore drill ~",
    "Snapshot browser",
  ],
  [
    "Machines",
    "atlas *",
    "raspberry-kitchen *",
    "workstation *",
    "nas-basement *",
    "vps-frankfurt *",
    "old-laptop *",
  ],
  [
    "Games",
    "Minecraft survival @mc.example.com:25565",
    "Valheim",
    "Factorio",
    "Board game night ~",
    "Scoreboard @scores.example.com",
  ],
  [
    "Finance",
    "Budget planner @budget.example.com < Bank tokens",
    "Bank tokens $",
    "Invoice generator < Bank tokens",
    "Subscriptions ~",
    "Exchange rates",
  ],
  ["Family", "Photo wall @wall.example.com", "Shopping list", "Chore wheel ~", "Vacation planner"],
  ["Networking", "WireGuard", "AdGuard Home @dns.example.com", "Reverse proxy"],
  ["Learning", "Flashcards @cards.example.com", "Course videos", "Study plan ~"],
  ["Kitchen", "Recipe book @recipes.example.com", "Meal planner"],
  ["Travel", "Trip journal @trips.example.com < Media secrets", "Flight watcher"],
  ["Office", "Printer queue", "Document scanner @scans.example.com"],
  ["Fitness", "Workout log", "Running routes"],
  ["Experiments", "Generative art gallery ~"],
  ["Archive"],
];

const slug = (name: string) =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");

const workload = (driver: string, more: JsonObject = {}): JsonObject => ({
  driver,
  status: "online",
  ...more,
});

/** The capabilities and the place of a card from the marks after its name. */
function specOf(marks: string, store: string | undefined) {
  const host = /@(\S+)/.exec(marks)?.[1];
  if (marks.includes("$")) return { capabilities: { values_meta: {} } };
  if (marks.includes("*")) return { capabilities: { place: { kind: "machine", status: "online" } } };
  if (marks.includes("^")) return { capabilities: { place: { kind: "edge", ingress: "tunnel" } } };
  if (marks.includes("#")) return { capabilities: { repo: { repo: "example/repo", repoId: "1" } } };
  if (marks.includes("~"))
    return { placeId: PLACE_EDGE_ID, capabilities: { workload: workload("site", { file: "index.html" }) } };
  return {
    placeId: "atlas",
    capabilities: {
      workload: workload("compose", {
        ...(host === undefined ? {} : { address: host }),
        ...(marks.includes("!stopped") ? { status: "stopped" } : {}),
        ...(store === undefined ? {} : { envBindings: { stores: [slug(store)] } }),
      }),
    },
  };
}

export function largeDemoGraph(now: number): GraphInput {
  const base = demoGraph(now);
  const rooms: Room[] = [
    { id: PRIVATE_ROOM_ID, parentRoomId: null, name: "Private" },
    { id: KITSHN_ROOM_ID, parentRoomId: null, name: "kitshn" },
  ];
  // kitshn itself makes the Screen, and the share of each view below.
  const cards = base.cards.filter(({ id }) => id === DEMO_SCREEN);
  for (const [name, ...lines] of ROOMS) {
    const roomId = name === "Private" ? PRIVATE_ROOM_ID : (`large-${slug(name)}` as RoomId);
    if (name !== "Private") rooms.push({ id: roomId, parentRoomId: null, name });
    for (const line of lines) {
      const [, folder, title, marks, store] = /^(?:(.+) \/ )?(.+?)((?: [@!$#*~^]\S*)*)(?: < (.+))?$/.exec(
        line,
      )!;
      const folderId = folder === undefined ? null : (`${roomId}-${slug(folder)}` as RoomId);
      if (folderId !== null && !rooms.some((room) => room.id === folderId))
        rooms.push({ id: folderId, parentRoomId: roomId, name: folder! });
      cards.push(
        capabilityCard({
          id: marks!.includes("^") ? PLACE_EDGE_ID : slug(title!),
          roomId: folderId ?? roomId,
          name: title!,
          ...specOf(marks!, store),
        }),
      );
    }
  }
  const wire = (id: string, targetKind: "room" | "card", targetId: string, who = "you"): Wire =>
    ({
      id,
      targetKind,
      targetId,
      who,
      level: who === "you" ? "control" : "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    }) as Wire;
  return {
    rooms,
    cards,
    members: [...base.members, ...manyMembers()],
    wires: [
      ...base.wires.filter(({ who }) => isView(base.members.find(({ id }) => id === who))),
      wire("large-owner", "room", KITSHN_ROOM_ID),
      ...rooms
        .filter(
          (room) => room.parentRoomId === null && room.id !== PRIVATE_ROOM_ID && room.id !== KITSHN_ROOM_ID,
        )
        .map((room) => wire(`large-${room.id}`, "room", room.id)),
      wire("large-blog", "card", "personal-blog", EVERYONE_MEMBER_ID),
      wire("large-status", "card", "uptime-kuma", EVERYONE_MEMBER_ID),
      wire("large-loki", "card", "loki", "dana"),
      wire("large-photos", "card", "photo-library", "family"),
      wire("large-assistant", "card", "home-assistant", "family"),
    ],
  };
}

/** As many Members as a real kitshn has: each repository, token and connection is one, and a group can hold many. */
function manyMembers(): Member[] {
  const leaves = (count: number, verifier: "place" | "repo" | "token", name: (n: number) => string) =>
    Array.from({ length: count }, (_, n) => ({
      id: `large-${verifier}-${n}` as MemberId,
      kind: "leaf" as const,
      verifier,
      externalId: verifier === "repo" ? `example/${name(n)}` : `large-${verifier}-${n}`,
      name: name(n),
    }));
  const connections = leaves(140, "place", (n) => `${["Assistant", "Editor", "Notebook"][n % 3]} · app-${n}`);
  const sets = Array.from({ length: 25 }, (_, n) => ({
    id: `large-set-${n}` as MemberId,
    kind: "set" as const,
    name: `Group ${n + 1}`,
    memberIds: connections.slice(n * 5, n * 5 + 5).map(({ id }) => id),
  }));
  return [
    ...connections,
    ...leaves(28, "repo", (n) => `project-${n}`),
    ...leaves(10, "token", (n) => `token-${n}`),
    ...sets,
  ];
}

/** A few larger tiles, as a person sizes them, and no Room that anybody placed. */
const LAYOUT: Layout = {
  ...EMPTY_LAYOUT,
  slots: {
    "card:grafana": { col: 0, row: 0, w: 3, h: 2 },
    "card:jellyfin": { col: 0, row: 0, w: 2, h: 2 },
    "card:personal-blog": { col: 0, row: 0, w: 2, h: 2 },
    "room:large-home-automation-sensors": { col: 0, row: 0, w: 2, h: 2 },
  },
  // The addresses of this demo lead nowhere, so a live frame would stay blank.
  display: { "card:grafana": { livePreview: "off" } },
};

export function largeDemoSource(): RoomsSource {
  const now = Date.now();
  return demoRoomsSource({
    live: false,
    map: {
      graph: largeDemoGraph(now),
      layout: LAYOUT,
      cardHealth: {
        "node-red": { state: "unhealthy", since: now - 720_000, service: "web", restarts: 0, exitCode: null },
        prometheus: {
          state: "oom-killed",
          since: now - 3_600_000,
          service: "web",
          restarts: 2,
          exitCode: 137,
        },
        loki: { state: "crash-loop", since: now - 60_000, service: "loki", restarts: 9, exitCode: 1 },
      },
      cardAlerts: { "bank-tokens": { expiring: 1, expired: 0, failing: 0 } },
      connections: {},
      placements: {},
      siteReleases: {},
      cardIssues: {},
      liveMachines: {},
    },
  });
}
