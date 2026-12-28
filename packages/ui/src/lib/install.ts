// Whether this browser offers to install the map as an app. Chrome says so once, soon after the load, so main.tsx listens
// from the start. After a no it offers again when it wants to.
import { useSyncExternalStore } from "react";

/** The event of Chrome and Edge. TypeScript does not know it, because no other browser has it. */
export interface InstallOffer extends Event {
  readonly prompt: () => Promise<unknown>;
}

let offer: InstallOffer | null = null;
const listeners = new Set<() => void>();
const set = (next: InstallOffer | null) => {
  offer = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function watchInstall() {
  window.addEventListener("beforeinstallprompt", (event) => set(event as InstallOffer));
  window.addEventListener("appinstalled", () => set(null));
}

/** Opens the question of the browser. null: it offers nothing, for example because kitshn is installed. */
export function useInstall(): (() => void) | null {
  const current = useSyncExternalStore(subscribe, () => offer);
  if (!current) return null;
  return () => {
    // Each offer opens one question.
    set(null);
    void current.prompt().catch(() => {});
  };
}

/** Safari on an iPhone or iPad has Web Push only in an app on the Home Screen. */
export const needsHomeScreen = () =>
  (navigator as { readonly standalone?: boolean }).standalone === false && !("PushManager" in window);
