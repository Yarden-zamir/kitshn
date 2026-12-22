// The page's side of a tap on a notification (lib/open.ts), on the map and on the Approval page.
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { watchOpens, type InPlace } from "../lib/open.ts";
import { holdCount, viewHeld, watchReload } from "../lib/reload.ts";
import { Toast } from "./Toast.tsx";

/** The dialog on top. It makes the page around it inert, so the toast has to be in it. */
const topDialog = () => [...document.querySelectorAll<HTMLElement>("dialog[open]")].at(-1) ?? null;
/** Loads the page. An address that differs from this one in its hash alone changes the hash and loads nothing. */
function loadPage(href: string) {
  const { origin, pathname, search } = window.location;
  window.location.assign(href);
  if (href.startsWith(`${origin}${pathname}${search}#`)) window.location.reload();
}

export function OpenPrompt({
  show,
  load = loadPage,
}: {
  /** How this page shows an address without a load; null when it cannot. */
  readonly show?: (url: URL) => InPlace | null;
  readonly load?: (href: string) => void;
}) {
  /** The address that waits, because this page holds unfinished work and no other window takes it. */
  const [waiting, setWaiting] = useState<string | null>(null);
  const [host, setHost] = useState<HTMLElement>(document.body);
  const free = (href: string) => {
    const inPlace = show?.(new URL(href)) ?? null;
    return href === window.location.href || (inPlace ? !inPlace.leaves || !viewHeld() : holdCount() === 0);
  };
  const isFree = useEffectEvent(free);
  const onShow = useEffectEvent((href: string) => {
    if (!free(href)) return setWaiting(href);
    setWaiting(null);
    const inPlace = show?.(new URL(href)) ?? null;
    if (inPlace) inPlace.show();
    else if (href !== window.location.href) load(href);
  });
  useEffect(
    () =>
      watchOpens(
        (href) => isFree(href),
        (href) => onShow(href),
      ),
    [],
  );

  // A dialog holds the page while it is open, so the toast moves with each hold that comes or goes.
  const holds = useSyncExternalStore(watchReload, holdCount);
  useEffect(() => setHost(topDialog() ?? document.body), [holds, waiting]);
  if (waiting === null) return null;
  const openAnyway = () => {
    // Only a load closes a dialog.
    const inPlace = topDialog() ? null : (show?.(new URL(waiting)) ?? null);
    setWaiting(null);
    if (inPlace) inPlace.show();
    else load(waiting);
  };
  return createPortal(
    <div className="toasts" role="status">
      <Toast action={{ label: "Open it", onClick: openAnyway }} onDismiss={() => setWaiting(null)}>
        You have unfinished work here. Opening the notification loses it.
      </Toast>
    </div>,
    host,
  );
}
