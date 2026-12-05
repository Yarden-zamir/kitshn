// Pure Cloudflare Worker / Static Assets deploy metadata helpers shared by v3 `cf-app` (zero Worker runtime deps).
import { WORKER_ASSETS, type WorkerApp, workerBindingNames } from "kitshn/recipe";
import type { AppAccess } from "../shared/machine.ts";

/** K-805: the most text of a `_headers` or `_redirects` file that kitshn passes on. */
export const CONFIG_FILE_LIMIT = 100_000;

/** K-805: the Worker of a static site. Static assets answer every file request directly on Cloudflare. */
export const STATIC_WORKER = `export default { fetch(request, env) { return env.ASSETS.fetch(request); } };\n`;

/** The asset manifest of the direct upload flow: paths to a 32-hex hash and a size. */
export function parseManifest(value: unknown): Record<string, { hash: string; size: number }> | string {
  if (typeof value !== "object" || value === null) return "The deploy needs its file manifest.";
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 20_000) return "A static site has 1 to 20,000 files.";
  const manifest: Record<string, { hash: string; size: number }> = {};
  for (const [path, item] of entries) {
    const file = item as { hash?: unknown; size?: unknown } | null;
    if (!path.startsWith("/") || path.length > 500) return `The path ${path} is not valid.`;
    if (typeof file?.hash !== "string" || !/^[0-9a-f]{32}$/.test(file.hash))
      return `The hash of ${path} is not valid.`;
    if (typeof file.size !== "number" || file.size < 0 || file.size > 25 * 1024 * 1024)
      return `${path} is larger than 25 MB, the limit of a static asset.`;
    manifest[path] = { hash: file.hash, size: file.size };
  }
  return manifest;
}

/** K-805: the `_headers` or `_redirects` file of a static site, which Cloudflare applies to its responses. */
export function parseConfigFile(
  name: "_headers" | "_redirects",
  value: unknown,
): string | null | { readonly error: string } {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return { error: `The ${name} file must be text or null.` };
  if (new TextEncoder().encode(value).length > CONFIG_FILE_LIMIT)
    return { error: `The ${name} file is larger than ${CONFIG_FILE_LIMIT / 1000} KB.` };
  return value;
}

/** K-806, K-808: secret bindings for a Worker app. Cloudflare takes at most 5 KB per secret. */
export function parseWorkerSecrets(
  value: unknown,
): { readonly secrets: Readonly<Record<string, string>> } | { readonly error: string } {
  if (value === undefined || value === null) return { secrets: {} };
  if (typeof value !== "object" || Array.isArray(value)) return { error: "The secrets must be an object." };
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 100) return { error: "A Worker takes at most 100 secret values." };
  const secrets: Record<string, string> = {};
  for (const [name, text] of entries) {
    if (!/^[A-Z0-9_]{1,64}$/.test(name)) return { error: `${name} is not a valid secret name.` };
    if (typeof text !== "string" || new TextEncoder().encode(text).length > 5 * 1024)
      return { error: `The value of ${name} must be text of at most 5 KB.` };
    secrets[name] = text;
  }
  return { secrets };
}

/** K-806: upload metadata of a Worker app (bindings, Durable Object SQLite exports, assets, and Access vars). */
export function workerMetadata(
  app: WorkerApp,
  input: {
    readonly kv: ReadonlyMap<string, string>;
    readonly secrets: Readonly<Record<string, string>>;
    readonly access: AppAccess;
    readonly assets: {
      readonly jwt: string;
      readonly headers: string | null;
      readonly redirects: string | null;
    } | null;
  },
): { readonly metadata: Record<string, unknown> } | { readonly error: string } {
  const names = workerBindingNames(app);
  const clash = Object.keys(input.secrets).find((name) => names.includes(name));
  if (clash !== undefined)
    return { error: `Secret ${clash} clashes with a binding of the recipe: ${clash}.` };
  if (app.assets !== undefined && input.assets === null)
    return { error: "The recipe names an assets folder, but the deploy sent no assets." };
  const bindings: Array<Record<string, string>> = [];
  if (app.assets !== undefined) bindings.push({ type: "assets", name: "ASSETS" });
  for (const name of app.kv ?? []) {
    const id = input.kv.get(name);
    if (id === undefined) return { error: `The KV namespace of ${name} is missing. Run the deploy again.` };
    bindings.push({ type: "kv_namespace", name, namespace_id: id });
  }
  for (const [name, className] of Object.entries(app.durableObjects ?? {}))
    bindings.push({ type: "durable_object_namespace", name, class_name: className });
  for (const [name, text] of Object.entries(app.vars ?? {}))
    bindings.push({ type: "plain_text", name, text });
  for (const [name, text] of Object.entries(input.secrets))
    bindings.push({ type: "secret_text", name, text });
  // K-822: a var or secret of the app with the same name wins.
  const access = {
    KITSHN_ACCESS_TEAM_DOMAIN: input.access.teamDomain,
    KITSHN_ACCESS_AUDIENCES: input.access.audiences.join(","),
  };
  for (const [name, text] of Object.entries(access))
    if (!names.includes(name) && !(name in input.secrets)) bindings.push({ type: "plain_text", name, text });
  const runWorkerFirst = app.assets?.runWorkerFirst;
  const classes = [...new Set(Object.values(app.durableObjects ?? {}))].sort();
  const metadata = {
    main_module: "worker.js",
    compatibility_date: app.compatibilityDate,
    compatibility_flags: [...(app.compatibilityFlags ?? [])],
    bindings,
    observability: { enabled: true },
    ...(classes.length > 0
      ? {
          exports: Object.fromEntries(
            classes.map((name) => [name, { type: "durable-object", storage: "sqlite" }]),
          ),
        }
      : {}),
    ...(app.assets !== undefined && input.assets !== null
      ? {
          assets: {
            jwt: input.assets.jwt,
            config: {
              ...WORKER_ASSETS,
              ...(runWorkerFirst === undefined
                ? {}
                : {
                    run_worker_first:
                      typeof runWorkerFirst === "boolean" ? runWorkerFirst : [...runWorkerFirst],
                  }),
              ...(input.assets.headers ? { _headers: input.assets.headers } : {}),
              ...(input.assets.redirects ? { _redirects: input.assets.redirects } : {}),
            },
          },
        }
      : {}),
  };
  return { metadata };
}
