/**
 * The public face of a recipe (K-801). It has no imports, so its `.d.ts` stands alone for the editor of an
 * app repository. `recipe.ts` checks at compile time that the schema accepts the same values.
 */

/** One entry of `deploy` (K-807). The first entry that matches the event wins. */
export interface DeployEntry {
  readonly on: "push" | "pull_request";
  /** For `push`: the branch. Without it, every branch matches. */
  readonly branch?: string;
  /** The environment name: lowercase letters, digits and `-`. `{pr}` becomes the pull request number. */
  readonly name: string;
  /**
   * The address, one level under a kitshn zone (K-901). Without it, kitshn picks `<repo>[-<name>].<zone>`. A `push`
   * entry may list up to 5 addresses (K-817): the first under the kitshn zone is the main one, and each other is the
   * apex or one name under a zone that kitshn publishes on. All serve the app.
   */
  readonly address?: string | ReadonlyArray<string>;
  /** A pull request environment that kitshn removes when the pull request closes (K-904). */
  readonly ephemeral?: boolean;
  /** The circle that a new environment starts in (K-807). Without it, the card waits in the tray, private. */
  readonly startsIn?: string;
}

/** K-805: a static site. Actions runs `build`, then uploads `output`. */
export interface StaticApp {
  readonly build?: string;
  readonly output: string;
}

/** K-804, K-812: a Compose app. A machine with all `runsOn` labels builds and runs `file`. */
export interface ComposeApp {
  /** At most 10 machine labels. */
  readonly runsOn?: ReadonlyArray<string>;
  /** The Compose file, a path inside the repo. Without it, kitshn takes the file names that Compose finds. */
  readonly file?: string;
  /**
   * K-823: how many instances run. `"one"` (the default) runs on the first machine that qualifies, `"every"` on each,
   * and `{ spread: n }` (1 to 10) on the n least busy. A spread app has no volumes (K-826).
   */
  readonly placement?: "one" | "every" | { readonly spread: number };
}

/**
 * K-806: a Worker app. kitshn bundles `main` with esbuild and gives each environment its own name, addresses and
 * storage, so the recipe names none of them. A binding name is a JavaScript identifier, unique in the app.
 */
export interface WorkerApp {
  /** The entry module, a path inside the repo. */
  readonly main: string;
  /** `YYYY-MM-DD`. */
  readonly compatibilityDate: string;
  /** At most 20. */
  readonly compatibilityFlags?: ReadonlyArray<string>;
  /** Runs before the bundle, as for a static site. */
  readonly build?: string;
  /** Static files that the Worker serves through the binding `ASSETS` (K-805 rules for `_headers` and `_redirects`). */
  readonly assets?: {
    /** A folder inside the repo. */
    readonly folder: string;
    /** `true`, or path patterns such as `/api/*`, that reach the Worker before the files. */
    readonly runWorkerFirst?: boolean | ReadonlyArray<string>;
  };
  /** KV binding names, at most 10. Each environment gets its own namespace. */
  readonly kv?: ReadonlyArray<string>;
  /** Durable Object binding names to the class that `main` exports, at most 10. Each class uses SQLite storage. */
  readonly durableObjects?: { readonly [binding: string]: string };
  /** Cron expressions, at most 3. Only push environments run them, never previews. */
  readonly crons?: ReadonlyArray<string>;
  /** Plain text values, at most 50. Secrets come from `KITSHN_<NAME>` (K-808), never from the recipe. */
  readonly vars?: { readonly [name: string]: string };
}

/** 1 to 20 entries. */
type Deploy = readonly [DeployEntry, ...Array<DeployEntry>];

/** K-820, K-808: what an app needs. `vars` and `secrets` join `apps` with K-808. */
interface Needs<Key extends string> {
  /**
   * Keys of other apps of this repo. They deploy first, and when one of them did not deploy, this app does not deploy
   * either. An app with nothing to do for the event counts as deployed. In `defineApps`, a key that no app of the file
   * has is a type error; kitshn checks it again when it reads the recipe.
   */
  readonly apps?: ReadonlyArray<Key>;
}

/** K-801, K-804: a recipe has exactly one kind: `static`, `compose` or `worker`. `Key` is a key of the repo's apps. */
export type Recipe<Key extends string = string> =
  | {
      readonly static: StaticApp;
      readonly compose?: never;
      readonly worker?: never;
      readonly deploy: Deploy;
      readonly needs?: Needs<Key>;
    }
  | {
      readonly compose: ComposeApp;
      readonly static?: never;
      readonly worker?: never;
      readonly deploy: Deploy;
      readonly needs?: Needs<Key>;
    }
  | {
      readonly worker: WorkerApp;
      readonly static?: never;
      readonly compose?: never;
      readonly deploy: Deploy;
      readonly needs?: Needs<Key>;
    };

/** v3 backup hook for machine apps (`compose`, `ports`, `plugin`). */
export interface V3Backup {
  readonly paths: ReadonlyArray<string>;
  readonly dump?: ReadonlyArray<string>;
  readonly quiesce?: ReadonlyArray<string>;
  readonly resume?: ReadonlyArray<string>;
  readonly stop?: ReadonlyArray<string>;
  readonly start?: ReadonlyArray<string>;
  readonly service?: string;
}

/** v3 store reference (`secret-store` or `value-store` card). */
export interface V3StoreRef {
  readonly kind: "secret-store" | "value-store";
  readonly keys?: ReadonlyArray<string>;
}

/** v3 pull request preview settings. */
export interface V3Previews {
  /** Preview hostname pattern containing `{pr}`, e.g. `app-pr-{pr}.example.com`. */
  readonly hostname?: string;
  /** Open previews to everyone (`view`); default false. */
  readonly public?: boolean;
  /** Optional Room id for non-public previews. */
  readonly room?: string;
  /** Swap a store for another store card in previews, or `null` to omit it. */
  readonly stores?: { readonly [cardId: string]: string | null };
}

/** v3 Docker Compose app on a placed machine card. */
export interface V3ComposeApp {
  readonly file: string;
  readonly hostname: string | ReadonlyArray<string>;
  readonly port?: number;
  readonly build?: boolean;
  /** The labels that a machine needs to run a new card, such as `["docker", "arch:arm64"]`. Default `["docker"]`. */
  readonly runsOn?: ReadonlyArray<string>;
}

/** v3 Cloudflare Worker or Workers Static Assets site. Set `main`, `assets`, or both. */
export interface V3CfApp {
  readonly main?: string;
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: ReadonlyArray<string>;
  readonly build?: string;
  readonly assets?: {
    readonly folder: string;
    readonly runWorkerFirst?: boolean | ReadonlyArray<string>;
  };
  readonly kv?: ReadonlyArray<string>;
  readonly durableObjects?: { readonly [binding: string]: string };
  readonly crons?: ReadonlyArray<string>;
  readonly vars?: { readonly [name: string]: string };
  readonly hostname?: string | ReadonlyArray<string>;
}

interface V3AppCommon<Key extends string> {
  /**
   * The card id. Leave it out: a `compose` or `cf-app` app then finds its card on deploy, and its first deploy asks
   * the Owner to create the card. Other apps deploy to the card with the app key as id.
   */
  readonly card?: string;
  /** The Room (name or id) of a new card. Only a first deploy reads it; the map decides after that. */
  readonly room?: string;
  /** True to open a new card to everyone. Only a first deploy reads it; the map decides after that. */
  readonly public?: boolean;
  /** Branch filter for `push` deploys (defaults to the repository default branch). */
  readonly branch?: string;
  readonly needs?: Needs<Key>;
  readonly stores?: { readonly [cardId: string]: V3StoreRef };
  readonly previews?: V3Previews;
  readonly backup?: V3Backup;
}

/** One app in a v3 `kitshn.config.ts`: set exactly one plugin field. */
export type V3App<Key extends string = string> = V3AppCommon<Key> &
  (
    | {
        readonly compose: V3ComposeApp;
        readonly "cf-app"?: never;
        readonly site?: never;
        readonly file?: never;
        readonly ports?: never;
        readonly plugin?: never;
      }
    | {
        readonly "cf-app": V3CfApp;
        readonly compose?: never;
        readonly site?: never;
        readonly file?: never;
        readonly ports?: never;
        readonly plugin?: never;
      }
    | {
        readonly site: { readonly output: string };
        readonly compose?: never;
        readonly "cf-app"?: never;
        readonly file?: never;
        readonly ports?: never;
        readonly plugin?: never;
      }
    | {
        readonly file: { readonly path: string };
        readonly compose?: never;
        readonly "cf-app"?: never;
        readonly site?: never;
        readonly ports?: never;
        readonly plugin?: never;
      }
    | {
        readonly ports: {
          readonly hostname: string;
          readonly port: number;
          readonly protocol: "tcp" | "udp";
          readonly srv?: string;
        };
        readonly compose?: never;
        readonly "cf-app"?: never;
        readonly site?: never;
        readonly file?: never;
        readonly plugin?: never;
      }
    | {
        readonly plugin: { readonly kind: string; readonly config: unknown };
        readonly compose?: never;
        readonly "cf-app"?: never;
        readonly site?: never;
        readonly file?: never;
        readonly ports?: never;
      }
  );

export type V3Apps = { readonly [key: string]: V3App };

/** The apps of a repo by key. */
export type Apps = V3Apps;

/** The one export of `kitshn.config.ts` for a repo with one app (key `app`). */
export const defineApp = <const T extends V3App<never>>(app: T): T => app;

/** The one export of `kitshn.config.ts` for a repo with several apps. */
export const defineApps = <const Key extends string>(apps: {
  readonly [K in Key]: V3App<NoInfer<Key>>;
}): V3Apps => apps;
