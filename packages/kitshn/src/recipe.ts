import { Schema } from "effect";
/**
 * K-804, K-812: a Compose app. A machine with all `runsOn` labels builds and runs `file`. The app listens on
 * the socket `$KITSHN_DEFAULT_SOCKET` (K-607), as in KitSHn 1, and the tunnel sends the address there.
 */
/** A relative path that stays inside the repo; the CLI checks it again after symlinks. */
const RepoPath = Schema.String.check(
  Schema.makeFilter((path) =>
    path === "" || path.startsWith("/") || path.split("/").includes("..")
      ? "the path must be inside the repo"
      : undefined,
  ),
);
/** K-806: a binding or class name, a JavaScript identifier. */
const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/));

/** K-806: a Worker app. Each binding name is unique in the app; `ASSETS` belongs to the assets folder. */
export const WorkerApp = Schema.Struct({
  main: RepoPath,
  compatibilityDate: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  compatibilityFlags: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,80}$/))).check(Schema.isMaxLength(20)),
  ),
  build: Schema.optionalKey(Schema.String),
  assets: Schema.optionalKey(
    Schema.Struct({
      folder: RepoPath,
      runWorkerFirst: Schema.optionalKey(
        Schema.Union([
          Schema.Boolean,
          Schema.Array(Schema.String.check(Schema.isPattern(/^!?\/\S{0,200}$/))).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(20),
          ),
        ]),
      ),
    }),
  ),
  kv: Schema.optionalKey(Schema.Array(Identifier).check(Schema.isMaxLength(10))),
  durableObjects: Schema.optionalKey(Schema.Record(Identifier, Identifier).check(Schema.isMaxProperties(10))),
  crons: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^\S+( \S+){4,5}$/))).check(Schema.isMaxLength(3)),
  ),
  vars: Schema.optionalKey(
    Schema.Record(Identifier, Schema.String.check(Schema.isMaxLength(5000))).check(
      Schema.isMaxProperties(50),
    ),
  ),
}).check(
  Schema.makeFilter((app) => {
    const names = workerBindingNames(app);
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    return twice === undefined ? undefined : `the binding name ${twice} is used twice`;
  }),
);

export type WorkerApp = typeof WorkerApp.Type;

/** K-806: every binding name that the recipe gives the Worker, `ASSETS` for the assets folder. */
export const workerBindingNames = (app: {
  readonly assets?: unknown;
  readonly kv?: ReadonlyArray<string>;
  readonly durableObjects?: { readonly [binding: string]: string };
  readonly vars?: { readonly [name: string]: string };
}): Array<string> => [
  ...(app.assets === undefined ? [] : ["ASSETS"]),
  ...(app.kv ?? []),
  ...Object.keys(app.durableObjects ?? {}),
  ...Object.keys(app.vars ?? {}),
];

/** K-805, K-815: how Cloudflare serves a static site, in its deploy and in `kitshn try`. */
export const STATIC_SITE = {
  compatibilityDate: "2026-10-20",
  assets: { not_found_handling: "404-page", html_handling: "auto-trailing-slash" },
} as const;

/** K-806, K-815: how Cloudflare serves the assets folder of a Worker app. */
export const WORKER_ASSETS = { html_handling: "auto-trailing-slash" } as const;
/** K-804: the key of an app; it has no `-`, so a card id reads left to right. */
export const AppKey = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,19}$/));

/**
 * K-820: the keys in deploy order: each app after the apps that it names in `needs.apps`, ties by key. A key that no app
 * has, an app that names itself and a cycle are errors.
 */
export function deployOrder(apps: {
  readonly [key: string]: { readonly needs?: { readonly apps?: ReadonlyArray<string> } };
}): { readonly order: ReadonlyArray<string> } | { readonly error: string } {
  const keys = Object.keys(apps).sort();
  for (const key of keys)
    for (const before of apps[key]?.needs?.apps ?? []) {
      if (before === key) return { error: `The app ${key} needs itself (K-820).` };
      if (!keys.includes(before))
        return { error: `The app ${key} needs ${before}, but no app has that key (K-820).` };
    }
  const order: Array<string> = [];
  while (order.length < keys.length) {
    const next = keys.find(
      (key) =>
        !order.includes(key) && (apps[key]?.needs?.apps ?? []).every((before) => order.includes(before)),
    );
    if (next === undefined) {
      const left = keys.filter((key) => !order.includes(key));
      return { error: `The apps ${left.join(", ")} need each other, a cycle (K-820).` };
    }
    order.push(next);
  }
  return { order };
}

/** K-820: how one app of a run ended. An app with nothing to do for the event counts as `done`. */
export type AppResult = "done" | "failed" | "skipped";

/** K-820: the apps that this app needs and that did not deploy in this run, so this app does not deploy either. */
export const missingNeeds = (
  app: { readonly needs?: { readonly apps?: ReadonlyArray<string> } },
  results: ReadonlyMap<string, AppResult>,
): Array<string> => (app.needs?.apps ?? []).filter((key) => results.get(key) !== "done");
// The public types of index.ts and the schema accept the same recipes; a failing line names the type.
// Strict equality: plain assignability both ways misses a key that is optional on one side only.
// The schema's deploy is a plain array; the public one is non-empty, so the editor refuses `[]` too.
