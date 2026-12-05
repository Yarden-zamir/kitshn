// K-815: `kitshn try` builds one app of the recipe file and runs it on this machine. It calls no kitshn server.
import { type AddressInfo, createServer } from "node:net";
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
    return fail(`kitshn.config.ts has the apps ${keys.join(", ")}; name one with --app.`);
  const recipe = Object.hasOwn(apps, picked) ? apps[picked] : undefined;
  if (!recipe) return fail(`kitshn.config.ts has no app ${picked}; it has ${keys.join(", ")}.`);
  return { key: picked, recipe };
}

/** Known limit: another program can take the port before the app does. Revisit when that happens; --port avoids it. */
export function freePort(): Promise<number> {
  return new Promise((done, failed) => {
    const server = createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}
