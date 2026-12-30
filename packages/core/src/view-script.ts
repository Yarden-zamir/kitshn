// The client of a view that a card brings, for a page without a build: `import { onState, ask } from "/_kitshn/view.js"`.
// kitshn serves it on every address of a Site, and `kitshn try` does too. An app of its own takes a copy along. The other
// end of the line is `connect` in packages/ui/src/map-views/card-view.ts.
export const VIEW_SCRIPT_PATH = "/_kitshn/view.js";
export const VIEW_SCRIPT = String.raw`// A view of kitshn: what it may read for the person in front of it, and what it may ask for.
let port = null;
let state = null;
let last = 0;
const listeners = new Set();
const waiting = new Map();

/** The state now, or null before the first one. */
export const getState = () => state;

/**
 * Calls this with the whole state now and after each change. Returns how to stop. A state that comes while somebody presses
 * something waits until they let go: a page that draws all of it again would take the button away under the press, and the
 * browser then sends no click.
 */
export function onState(listener) {
  listeners.add(listener);
  if (state) listener(state);
  return () => listeners.delete(listener);
}

/** Asks kitshn for something, such as { ask: "open-card", cardId }. kitshn tells the person why it says no. */
export function ask(request) {
  if (!port) return Promise.resolve("refused");
  const id = ++last;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    port.postMessage({ id, request: { screen: state?.screen, ...request } });
  });
}

/** What lies at a point: the nearest element with data-card, or data-into for a Room or Folder. */
function under({ x, y }) {
  for (const element of document.elementsFromPoint(x, y)) {
    const { card, into } = element.dataset ?? {};
    if (card) return { cardId: card };
    if (into) return { roomId: into };
  }
  return null;
}

/**
 * An element with data-preview="<ID of a card>" gets the website of that card. kitshn draws it over the page, so this says
 * where the element is, and in which scrolling part of the page it stays.
 */
let asked = "[]";
let looks = false;
const boxOf = ({ left, top, right, bottom }) => ({ x: left, y: top, width: right - left, height: bottom - top });
function placePreviews() {
  looks = false;
  const previews = [];
  for (const element of document.querySelectorAll("[data-preview]")) {
    const at = element.getBoundingClientRect();
    const within = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    for (let box = element.parentElement; box && box !== document.body; box = box.parentElement) {
      if (getComputedStyle(box).overflow === "visible") continue;
      const edge = box.getBoundingClientRect();
      for (const side of ["left", "top"]) within[side] = Math.max(within[side], edge[side]);
      for (const side of ["right", "bottom"]) within[side] = Math.min(within[side], edge[side]);
    }
    const sees =
      Math.min(at.right, within.right) > Math.max(at.left, within.left) &&
      Math.min(at.bottom, within.bottom) > Math.max(at.top, within.top);
    if (sees) previews.push({ cardId: element.dataset.preview, at: boxOf(at), within: boxOf(within) });
  }
  const now = JSON.stringify(previews);
  if (now === asked) return;
  asked = now;
  ask({ ask: "show-previews", previews });
}
const lookAgain = () => {
  if (port && !looks) looks = requestAnimationFrame(placePreviews) > 0;
};
addEventListener("scroll", lookAgain, { capture: true, passive: true });
addEventListener("resize", lookAgain);
new MutationObserver(lookAgain).observe(document, { subtree: true, childList: true, attributes: true });

let pressed = false;
let changed = false;
let end;
const tell = () => {
  changed = false;
  for (const listener of listeners) listener(state);
};
const letGo = (after) => {
  clearTimeout(end);
  end = setTimeout(() => {
    pressed = false;
    if (changed) tell();
  }, after);
};
addEventListener(
  "pointerdown",
  ({ button, ctrlKey }) => {
    if (button !== 0 || ctrlKey) return;
    pressed = true;
    // The end of a press can get lost, such as over a dialog of the browser.
    letGo(10_000);
  },
  true,
);
// A browser can send the click of a finger a moment later.
for (const kind of ["pointerup", "pointercancel"]) addEventListener(kind, () => pressed && letGo(300), true);
addEventListener("click", () => pressed && letGo(0), true);

function hear({ data }) {
  if (data.state) {
    state = { ...state, ...data.state };
    // So a page can write its colors as :root[data-theme="dark"].
    document.documentElement.dataset.theme = state.look.dark ? "dark" : "light";
    try {
      if (pressed) changed = true;
      else tell();
    } finally {
      port.postMessage({ got: data.turn });
    }
  } else if (data.at) {
    port.postMessage({ under: under(data.at), of: data.of });
  } else if (waiting.has(data.id)) {
    waiting.get(data.id)(data.answer);
    waiting.delete(data.id);
  }
}

addEventListener("message", (event) => {
  if (event.source !== top || window === top || event.data?.kitshn !== "view" || !event.ports[0]) return;
  port = event.ports[0];
  state = null;
  asked = "[]";
  port.onmessage = hear;
});

// A file that somebody drags over the page is for kitshn, which never gives it to the page. Without this, the browser would
// open the file in place of the page.
for (const kind of ["dragenter", "dragover", "drop"])
  addEventListener(kind, (event) => {
    if (!event.dataTransfer?.types.includes("Files") && !event.dataTransfer?.types.includes("text/uri-list")) return;
    event.preventDefault();
    if (kind !== "drop") port?.postMessage({ drag: true });
  });
`;
