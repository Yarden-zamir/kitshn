// What waits for a machine starts at once when the map hears that the machine is back.
const waiting = new Set<(placeId: string) => void>();

/** The map heard that this machine connected. */
export function machineConnected(placeId: string) {
  for (const heard of waiting) heard(placeId);
}

/** Waits for `ms`, or until this machine is back. */
export const machineBack = (placeId: string | null, ms: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiting.delete(heard);
      resolve();
    };
    const heard = (id: string) => {
      if (id === placeId) done();
    };
    const timer = setTimeout(done, ms);
    waiting.add(heard);
  });
