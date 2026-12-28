// The client of a view that a card brings, for a page without a build: `import { onState, ask } from "/_kitshn/view.js"`.
// kitshn serves it on every address of a Site, and `kitshn try` does too. An app of its own takes a copy along.
export const VIEW_SCRIPT_PATH = "/_kitshn/view.js";
export const VIEW_SCRIPT = String.raw`// A view of kitshn: what the person in front of it sees, and what it may ask kitshn to open.
let port = null;
let state = null;
let last = 0;
const listeners = new Set();
const waiting = new Map();

/** The state now, or null before the first one. */
export const getState = () => state;

/** Calls this with the whole state now and after each change. Returns how to stop. */
export function onState(listener) {
  listeners.add(listener);
  if (state) listener(state);
  return () => listeners.delete(listener);
}

/** Asks kitshn for something, such as { ask: "open-card", cardId }. Answers done, waits, refused or unknown. */
export function ask(request) {
  if (!port) return Promise.resolve("refused");
  const id = ++last;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    port.postMessage({ id, request });
  });
}

function hear({ data }) {
  if (data.state) {
    state = data.state;
    // So a page can write its colors as :root[data-theme="dark"].
    document.documentElement.dataset.theme = state.look.dark ? "dark" : "light";
    try {
      for (const listener of listeners) listener(state);
    } finally {
      port.postMessage({ got: data.turn });
    }
  } else if (waiting.has(data.id)) {
    waiting.get(data.id)(data.answer);
    waiting.delete(data.id);
  }
}

addEventListener("message", (event) => {
  if (event.source !== top || window === top || event.data?.kitshn !== "view" || !event.ports[0]) return;
  port = event.ports[0];
  port.onmessage = hear;
});
`;
