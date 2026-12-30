// `kitshn try` of an app with a `view`: the page of the view in a frame as in kitshn, with a map that nobody owns. It reads
// each request as kitshn does, and says which need of the recipe allows it.
import {
  buildGraph,
  cardTarget,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  OPERATION_LEVELS,
  PRIVATE_ROOM_ID,
  readViewRequest,
  roomTarget,
  SCREEN_LEVELS,
  VIEW_CONTRACT,
  VIEW_REQUESTS,
  VIEW_SCRIPT,
  VIEW_SCRIPT_PATH,
  viewMay,
  viewNames,
  viewNeeds,
  viewPolicy,
  type Card,
  type CardId,
  type MemberId,
  type RoomId,
  type ViewCard,
  type ViewRight,
  type ViewRoom,
  type ViewState,
  type WireId,
} from "@kitshn/core/client";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ViewWish } from "./view-sync.ts";

export const TRY_VIEW_PATH = "/_kitshn/view";

const YOU = "you" as MemberId;
const SCREEN = "screen" as CardId;
const room = (id: string, name: string, color: number | null, parentId: string | null = null): ViewRoom => ({
  id: id as RoomId,
  name,
  parentId: parentId as RoomId | null,
  isPrivate: color === null,
  isPublic: false,
  color,
  pending: null,
});
const card = (
  id: string,
  roomId: string,
  kind: string,
  line: string,
  more: Partial<ViewCard> = {},
): ViewCard => ({
  id: id as CardId,
  roomId: roomId as RoomId,
  name: id,
  icon: { symbol: kind === "Machine" ? "server" : "globe", tint: null, text: null, image: null },
  preview: null,
  lan: null,
  kind,
  health: "ok",
  wrong: null,
  advice: null,
  on: null,
  line,
  running: null,
  isPublic: false,
  isAlone: false,
  main: null,
  pending: null,
  ...more,
});
const ROOMS = [
  room(PRIVATE_ROOM_ID, "Private", null),
  room("home", "Home lab", 0),
  room("media", "Media", 0, "home"),
  room("empty", "Empty Room", 1),
];
/** One of each: a problem, something that runs, a change that waits, a Folder, a name that is no plain text. */
const CARDS = [
  card("studio", "home", "Machine", "Connected"),
  card("pi", "home", "Machine", "Offline", {
    health: "problem",
    wrong: "Offline",
    advice: {
      steps: ["Turn it on, and check its internet connection.", "If it is on, run this on it."],
      command: { text: "kitshn status", on: "machine" },
      plugin: null,
    },
  }),
  card("photos", "media", "Compose app", "photos.example.com", {
    on: { cardId: "studio" as CardId, name: "studio" },
    main: { kind: "visit", url: "https://photos.example.com" },
    running: { label: "deploying", state: "active" },
  }),
  card("backup", "home", "Compose app", "Stopped", {
    on: { cardId: "pi" as CardId, name: "pi" },
    health: "off",
    wrong: "Stopped",
  }),
  card("notes", "home", "Static site", "notes.example.com", {
    name: "Notes & <b>plans</b>, with a name that is much longer than most of them are",
    pending: {
      kind: "move",
      toRoomId: "empty" as RoomId,
      waits: "approval",
      label: "Moves to Empty Room, waits for Dana",
      askId: null,
      mayAnswer: false,
    },
  }),
  card("draft", PRIVATE_ROOM_ID, "Static site", "Static site", { isAlone: true, health: "unknown" }),
];
const DRIVERS: Readonly<Record<string, object>> = {
  Machine: { place: { kind: "machine" } },
  "Compose app": { workload: { driver: "compose" } },
  "Static site": { workload: { driver: "site" } },
};
const factsCard = ({ id, roomId, name, kind, on }: ViewCard): Card => ({
  id,
  roomId,
  name,
  placeId: on?.cardId ?? null,
  icon: null,
  notes: "",
  links: [],
  tags: [],
  capabilities: Object.fromEntries(
    Object.entries(DRIVERS[kind]!).map(([key, config]) => [key, { version: 1, config, grantedBy: null }]),
  ),
});
export const SAMPLE_STATE: ViewState = {
  contract: VIEW_CONTRACT,
  screen: SCREEN,
  rooms: ROOMS,
  cards: CARDS,
  facts: {
    graph: buildGraph({
      rooms: [
        { id: KITSHN_ROOM_ID, name: "kitshn", parentRoomId: null },
        ...ROOMS.map(({ id, name, parentId }) => ({ id, name, parentRoomId: parentId })),
      ],
      cards: CARDS.map(factsCard),
      members: [
        {
          kind: "leaf",
          id: EVERYONE_MEMBER_ID,
          name: "Everyone",
          verifier: "everyone",
          externalId: "everyone",
        },
        { kind: "leaf", id: YOU, name: "You", verifier: "person", externalId: "" },
        { kind: "leaf", id: "dana" as MemberId, name: "Dana", verifier: "person", externalId: "" },
      ],
      wires: (["you", "dana"] as const).map((who, index) => ({
        ...roomTarget(index === 0 ? KITSHN_ROOM_ID : ("home" as RoomId)),
        id: `w-${who}` as WireId,
        who: who as MemberId,
        level: index === 0 ? "control" : "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      })),
    }),
    moreWires: false,
    viewer: YOU,
    complete: false,
    now: Date.now(),
    approvers: {},
    looks: [],
    health: {},
    alerts: {},
    needs: {},
    placements: {},
    releases: {},
    emptySites: [],
    machines: new Map([
      ["studio" as CardId, { dot: "online", label: "Connected" }],
      ["pi" as CardId, { dot: "offline", label: "Offline" }],
    ]),
    activity: new Map(),
    env: new Map(),
    pages: {},
    moves: [],
    changes: [],
  },
  tiles: { version: 1, rooms: {}, slots: {}, windows: {}, display: {} },
  selected: [],
  openCard: null,
  spotlight: null,
  linked: false,
  searchText: null,
  found: null,
  lens: { id: "clean" },
  show: null,
  command: null,
  share: null,
  naming: null,
  busy: false,
  moved: null,
  made: null,
  dropRoom: null,
  dropMember: null,
  may: [...(Object.keys(VIEW_REQUESTS) as (keyof typeof VIEW_REQUESTS)[]), "call"],
  paused: null,
  look: {
    dark: false,
    phone: false,
    narrow: false,
    touch: false,
    stillness: false,
    covered: { right: 0, bottom: 0 },
  },
  settings: {
    favicons: true,
    livePreviews: false,
    livePreviewsAbove: 1,
    tooltips: true,
    snapRoomsToGrid: false,
    defaultPanMode: "select",
    overviewBelow: 0,
    pendingOnMap: true,
    envAlerts: true,
  },
};

/** What the needs of a recipe allow, on any place: `kitshn try` knows no Room of yours. */
const rightsOf = ({ needs }: ViewWish): readonly ViewRight[] =>
  needs.flatMap((want) => {
    const made = viewNeeds(want, () => roomTarget(KITSHN_ROOM_ID));
    if ("problem" in made) return [];
    return made.map(({ level, ops, asks }) => ({
      on: null,
      level,
      ops,
      needsPasskey: false,
      asks: asks ? ("page" as const) : false,
    }));
  });
const levelOf = (name: string) =>
  Object.hasOwn(SCREEN_LEVELS, name)
    ? SCREEN_LEVELS[name as keyof typeof SCREEN_LEVELS]
    : name === "action.*"
      ? "use"
      : (OPERATION_LEVELS[name] ?? "control");

/** What kitshn would answer, and why, for whoever writes the page. */
export function tryAnswer(
  view: ViewWish,
  value: unknown,
): { readonly answer: unknown; readonly says: string } {
  const request = readViewRequest(value);
  if (request === "unknown") return { answer: "unknown", says: "kitshn does not know this request." };
  if (request === "malformed")
    return { answer: "refused", says: "A field of this request is missing or wrong." };
  const names = viewNames(request);
  const lacks = names.filter(
    (op) =>
      viewMay(rightsOf(view), SAMPLE_STATE.facts.graph, [
        { ...cardTarget(SCREEN), level: levelOf(op), op },
      ]) === "no",
  );
  if (lacks.length > 0)
    return {
      answer: request.ask === "call" ? { why: `This view may not run ${lacks.join(", ")}.` } : "refused",
      says: `This view may not do that. Add ${lacks.join(", ")} to its needs.`,
    };
  const asks = names.some(
    (op) =>
      viewMay(rightsOf(view), SAMPLE_STATE.facts.graph, [
        { ...cardTarget(SCREEN), level: levelOf(op), op },
      ]) !== "run",
  );
  return {
    answer: request.ask === "call" ? { result: null } : request.ask === "menu" ? "refused" : "done",
    says: asks
      ? "Allowed. In kitshn, this person says yes first."
      : "Allowed. Nothing happens here: this is demo data.",
  };
}

/** A \`Map\` goes to the page as a list of its entries under this name. */
const MAP = "$map";
const sample = JSON.stringify(SAMPLE_STATE, (_key, value: unknown) =>
  value instanceof Map ? { [MAP]: [...value] } : value,
).replaceAll("<", "\\u003c");

const page = (view: ViewWish) => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>View with demo data</title>
<style>:root{color-scheme:light dark}body{margin:0;height:100vh;display:flex;flex-direction:column;font:15px/1.4 system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;padding:8px 12px;border-bottom:1.5px solid}
iframe{flex:1;border:0;width:100%}output{flex:1;text-align:right}</style>
<header><strong id="name"></strong><span>demo data of kitshn try</span>
<label><input type="checkbox" id="dark"> Dark</label><label><input type="checkbox" id="empty"> Nothing shared</label>
<output>Waits for the page…</output></header>
<iframe id="view" sandbox="allow-scripts allow-same-origin" allow="" referrerpolicy="no-referrer"></iframe>
<script type="module">
const view = ${JSON.stringify({ name: view.name, path: view.path ?? "/" }).replaceAll("<", "\\u003c")};
const sample = JSON.parse(${JSON.stringify(sample).replaceAll("<", "\\u003c")}, (key, value) => (value?.${MAP} ? new Map(value.${MAP}) : value));
const [frame, says] = [document.querySelector("#view"), document.querySelector("output")];
document.querySelector("#name").textContent = view.name;
let port = null, turn = 0;
const send = () => {
  const look = { ...sample.look, dark: document.querySelector("#dark").checked };
  const none = document.querySelector("#empty").checked ? { rooms: [], cards: [] } : {};
  port?.postMessage({ state: { ...sample, ...none, look }, turn: ++turn });
};
frame.onload = () => {
  port?.close();
  const line = new MessageChannel();
  port = line.port1;
  port.onmessage = async ({ data }) => {
    if (data?.got) says.textContent = "The page has the state.";
    if (typeof data?.id !== "number") return;
    const { answer, says: why } = await (await fetch(${JSON.stringify(TRY_VIEW_PATH)}, { method: "POST", body: JSON.stringify(data.request ?? null) })).json();
    says.textContent = JSON.stringify(data.request) + ": " + why;
    port.postMessage({ id: data.id, answer });
  };
  frame.contentWindow.postMessage({ kitshn: "view", contract: sample.contract }, location.origin, [line.port2]);
  send();
};
for (const box of document.querySelectorAll("input")) box.onchange = send;
frame.src = view.path;
</script></html>`;

/** Answers what belongs to the view, and says whether it did. Any other page gets the rule of a view in its frame. */
export function serveTryView(
  view: ViewWish | false | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  if (!view) return false;
  const [path] = (req.url ?? "/").split("?");
  const send = (type: string, body: string) => {
    res.writeHead(200, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  };
  if (path === VIEW_SCRIPT_PATH) return send("text/javascript", VIEW_SCRIPT);
  if (path === TRY_VIEW_PATH) {
    if (req.method !== "POST") return send("text/html", page(view));
    let text = "";
    req.on("data", (chunk: Buffer) => void (text = (text + chunk.toString()).slice(0, 1_000_000)));
    req.on("end", () => {
      let value: unknown = null;
      try {
        value = JSON.parse(text);
      } catch {
        // No JSON is no request.
      }
      send("application/json", JSON.stringify(tryAnswer(view, value)));
    });
    return true;
  }
  if (req.headers["sec-fetch-dest"] === "iframe")
    res.setHeader("content-security-policy", viewPolicy(view.loads ?? []));
  return false;
}
