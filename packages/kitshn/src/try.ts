// K-815: `kitshn try` builds one app of the recipe file and runs it on this machine. It calls no kitshn server.
import { connect, createServer } from "node:net";
import { fail } from "./cli-error.ts";
/** K-815: the wrangler that runs a static site or a Worker app here, pinned. npx downloads it, as esbuild (K-806). */
export const WRANGLER = "wrangler@4.158.0";

/**
 * K-815: forwards the port of `try` to the socket of a Compose app. It is a container because Docker Desktop gives the
 * host no working socket that a container made in a bind mount, while another container can use it.
 */
export const SOCAT_IMAGE =
  "alpine/socat:1.8.1.1@sha256:7f9a06753033f2b7de18edc2353f2c15153413d95a039163c6db270fc7a6c3b0";

export function pickApp<R>(
  apps: { readonly [key: string]: R },
  key: string | null,
): { readonly key: string; readonly recipe: R } {
  const keys = Object.keys(apps);
  const picked = key ?? (keys.length === 1 ? keys[0] : undefined);
  if (picked === undefined)
    return fail(`kitshn.recipe.ts has the apps ${keys.join(", ")}; name one with --app.`);
  const recipe = Object.hasOwn(apps, picked) ? apps[picked] : undefined;
  if (!recipe) return fail(`kitshn.recipe.ts has no app ${picked}; it has ${keys.join(", ")}.`);
  return { key: picked, recipe };
}

/**
 * No supported system gives these ports to a program by itself (see `LASTING_PORTS` of the daemon, which keeps the range
 * above). A port that the system chose for a moment can belong to another program before its server listens.
 */
const PORTS = { first: 10_000, last: 19_999 } as const;
let next = PORTS.first + Math.floor(Math.random() * (PORTS.last - PORTS.first + 1));

/** Whether a program answers on this port of localhost. macOS lets two have one port when one listens on every address. */
const answers = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect({ host: "localhost", port });
    const end = (is: boolean) => {
      socket.destroy();
      done(is);
    };
    socket.once("connect", () => end(true)).once("error", () => end(false));
    // It neither answers nor refuses, so it is no port to choose.
    socket.setTimeout(1000, () => end(true));
  });
const canListen = (port: number) =>
  new Promise<boolean>((done) => {
    const server = createServer().once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });

/** A free port of loopback for a server that starts later. Each call of one process gives another one. */
export async function freePort(): Promise<number> {
  for (let tries = PORTS.last - PORTS.first; tries >= 0; tries--) {
    const port = next;
    next = port === PORTS.last ? PORTS.first : port + 1;
    if (!(await answers(port)) && (await canListen(port))) return port;
  }
  return fail(`No port from ${PORTS.first} to ${PORTS.last} is free. Name one with --port.`);
}
