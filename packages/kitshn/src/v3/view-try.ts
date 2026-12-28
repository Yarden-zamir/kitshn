// `kitshn try` of an app with a `view`: the page of the view in a frame as in kitshn, with a map that nobody owns.
import {
  readCardViewRequest,
  VIEW_CONTRACT,
  VIEW_SCRIPT,
  VIEW_SCRIPT_PATH,
  viewPolicy,
  type ViewCard,
  type ViewRoom,
  type ViewState,
} from "@kitshn/core/client";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ViewWish } from "./view-sync.ts";

export const TRY_VIEW_PATH = "/_kitshn/view";

const icon = (symbol: string) => ({ symbol, tint: null, text: null, image: null });
const room = (id: string, name: string, color: number | null, parentId: string | null = null): ViewRoom =>
  ({ id, name, parentId, isPrivate: color === null, isPublic: false, color, pending: null }) as ViewRoom;
const studio = { cardId: "studio", name: "studio" };
const card = (id: string, roomId: string, kind: string, line: string, more: object = {}): ViewCard =>
  ({
    id,
    roomId,
    name: id,
    icon: icon(kind === "Machine" ? "server" : "globe"),
    kind,
    health: "ok",
    on: null,
    line,
    running: null,
    isPublic: false,
    isAlone: false,
    main: null,
    pending: null,
    ...more,
  }) as ViewCard;
/** One of each: a problem, something that runs, a change that waits, a Folder, a name that is no plain text. */
export const SAMPLE_STATE: ViewState = {
  contract: VIEW_CONTRACT,
  rooms: [
    room("private", "Private", null),
    room("home", "Home lab", 0),
    room("media", "Media", 0, "home"),
    room("empty", "Empty Room", 1),
  ],
  cards: [
    card("studio", "home", "Machine", "Connected"),
    card("pi", "home", "Machine", "Offline", { health: "problem" }),
    card("photos", "media", "Compose app", "photos.example.com", {
      on: studio,
      main: { kind: "visit", url: "https://photos.example.com" },
      running: { label: "Something runs", state: "active" },
    }),
    card("backup", "home", "Compose app", "Stopped", { on: { cardId: "pi", name: "pi" }, health: "off" }),
    card("notes", "home", "Static site", "notes.example.com", {
      name: "Notes & <b>plans</b>, with a name that is much longer than most of them are",
      pending: {
        kind: "move",
        toRoomId: null,
        waits: "approval",
        label: "Moves",
        askId: null,
        mayAnswer: false,
      },
    }),
    card("draft", "private", "Static site", "Static site", { isAlone: true, health: "unknown" }),
  ],
  selected: [],
  openCard: null,
  search: null,
  show: null,
  dropRoom: null,
  paused: null,
  look: { dark: false, phone: false, touch: false, stillness: false, covered: { right: 0, bottom: 0 } },
} as ViewState;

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
const sample = ${JSON.stringify(SAMPLE_STATE).replaceAll("<", "\\u003c")};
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
    const answer = await (await fetch(${JSON.stringify(TRY_VIEW_PATH)}, { method: "POST", body: JSON.stringify(data.request ?? null) })).json();
    says.textContent = "Asked: " + JSON.stringify(data.request) + " → " + answer;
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
    req.on("data", (chunk: Buffer) => void (text = (text + chunk.toString()).slice(0, 10_000)));
    req.on("end", () => {
      let answer = "refused";
      try {
        answer = typeof readCardViewRequest(JSON.parse(text), SAMPLE_STATE) === "string" ? "refused" : "done";
      } catch {
        // No JSON is no request.
      }
      send("application/json", JSON.stringify(answer));
    });
    return true;
  }
  if (req.headers["sec-fetch-dest"] === "iframe")
    res.setHeader("content-security-policy", viewPolicy(view.loads ?? []));
  return false;
}
