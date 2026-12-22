// What a page does when somebody taps a notification. `public/sw.js` asks each open page in turn, because only the page
// knows whether it holds unfinished work (reload.ts) and whether it can show the target without a load.

/** `ANSWER_MS` of `public/sw.js`: after it, the service worker shows this page and opens no other window. */
export const ANSWER_MS = 300;
/** A page that wakes later than this was not the one that the person tapped for. */
export const FORGET_MS = 30_000;

/** How the map shows a target without a load. */
export interface InPlace {
  /** What is on the screen now goes away. */
  readonly leaves: boolean;
  readonly show: () => void;
}

/**
 * Hears the taps. `open` gets the address and whether this window is the only place for it, and answers whether the
 * service worker shows this page. False: it opens the address in another window.
 */
export function watchOpens(open: (href: string, only: boolean) => boolean): () => void {
  const worker = navigator.serviceWorker;
  if (!worker) return () => {};
  const listener = ({ data, ports }: MessageEvent) => {
    if (data?.type !== "kitshn:open" || typeof data.href !== "string" || typeof data.at !== "number") return;
    if (!URL.canParse(data.href) || new URL(data.href).origin !== window.location.origin) return;
    const age = Date.now() - data.at;
    if (age > FORGET_MS) return;
    // Half of the time: an answer that is still under way when the service worker gives up must not say "elsewhere".
    ports[0]?.postMessage(open(data.href, age > ANSWER_MS / 2 || installed()));
  };
  worker.addEventListener("message", listener);
  worker.startMessages();
  return () => worker.removeEventListener("message", listener);
}

/** An installed app on a phone has one window, so a second one could take the place of the first. */
const installed = () =>
  (navigator as { standalone?: boolean }).standalone === true ||
  ["standalone", "minimal-ui", "fullscreen"].some(
    (mode) => window.matchMedia(`(display-mode: ${mode})`).matches,
  );
