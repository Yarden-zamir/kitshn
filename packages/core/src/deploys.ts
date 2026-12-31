// The deploy strategies, slots, release limits and Ask texts of Compose releases (#384). Free of `effect`, so the UI,
// the daemon and the CLI import them through `@kitshn/core/client`; `compose-ops.ts` builds the op schemas on them.
import type { AskTemplate } from "./ask.ts";

/** `recreate`: `docker compose up` in place (the default). `blue-green`: start a second slot, check it, then switch. */
export const DEPLOY_STRATEGIES = ["recreate", "blue-green"] as const;
export type DeployStrategy = (typeof DEPLOY_STRATEGIES)[number];

/** The two slots of a blue/green app. One character each, so a socket path keeps under the 104 bytes of macOS. */
export const DEPLOY_SLOTS = ["b", "g"] as const;
export type DeploySlot = (typeof DEPLOY_SLOTS)[number];

/** The bounds and defaults of `compose.healthcheck` in a recipe. */
export const HEALTHCHECK_LIMITS = {
  intervalMs: { min: 100, max: 5000, default: 500 },
  timeoutMs: { min: 1000, max: 300_000, default: 30_000 },
} as const;

/** How many releases a machine keeps for rollback (`KITSHN_KEEP_RELEASES` on the daemon). */
export const KEEP_RELEASES = { min: 1, max: 20, default: 5 } as const;

/** A release tag: `<UTC yyyymmddhhmmss>-<commit or random>`. It is part of a Docker image tag, so it stays short. */
export const RELEASE_TAG = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const COMMIT_SHA = /^[0-9a-f]{7,40}$/;
export const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The job kinds that change which release of an app runs, so the Deployments list shows them. */
export const DEPLOY_JOB_KINDS = ["deploy", "rollback", "restart"] as const;

export const COMPOSE_RESTART_ASK = {
  text: "restart {card}[ (only the service {service})]",
} as const satisfies AskTemplate;
export const COMPOSE_ROLLBACK_ASK = {
  text: "roll {card} back[ to the release {releaseTag}]",
  secret: ["env"],
} as const satisfies AskTemplate;
export const DEPLOY_REDEPLOY_ASK = {
  text: "redeploy {card} with its current store values[, rebuilding from source{rebuild}]",
} as const satisfies AskTemplate;

/** The command that a person runs when kitshn cannot redeploy an app by itself. */
export const redeployCommand = (appKey: string | null) =>
  appKey === null ? "kitshn deploy" : `kitshn deploy --app ${appKey}`;

/** A Site artifact identifies the bytes at each visible path. Machine tar headers vary between builds. */
export interface SiteArtifactFile {
  readonly path: string;
  readonly sha256: string;
}

export const SITE_RELEASE_STATES = ["staging", "activating", "routing", "cleanup", "confirmed"] as const;
export type SiteReleaseState = (typeof SITE_RELEASE_STATES)[number];

export interface SiteRelease {
  readonly revision: string;
  readonly state: SiteReleaseState;
  readonly placeId: string;
  readonly manifestDigest: string;
  readonly artifactDigest: string;
  /** The addresses of the Site, also when the recipe names none. */
  readonly hostnames?: readonly string[];
  readonly page?: PublishedPage;
  /** The hooks, webhooks and buttons that a preview has not, in words. */
  readonly leftOut?: readonly string[];
  /** It is live, and the app from before an earlier move is still there. Who sent it may not remove that one. */
  readonly oldAppStays?: true;
  /** The Site moves to a machine: so many files are not there yet, and it still works where it is. */
  readonly copying?: number;
}

/** What a publisher reads of a page that is live. */
export interface PublishedPage {
  readonly name: string;
  readonly room: string;
  readonly address: string | null;
  readonly version: number;
  readonly viewers: {
    readonly everyone: boolean;
    readonly people: number;
  };
}

export const SITE_DROP_LIMIT = 500;
/** How the request of a new version from the map starts. The same files on the same version have the same request. */
export const VERSION_REQUEST = "map-";
export type SiteDrop = NonNullable<import("./ops.ts").OpInput<"card.create">["siteDrop"]>;

/** The only manifest the map can reconstruct after a restart. Headers and Active Site inputs stay with their client. */
export function dropManifest(drop: SiteDrop) {
  return { key: "site", move: false, files: drop.files, hostnames: drop.hostname ? [drop.hostname] : [] };
}

export interface ReleaseProgress {
  readonly requestId: string;
  readonly cardId: import("./model.ts").CardId | null;
  readonly revision: string | null;
  readonly state:
    SiteReleaseState | "create" | "deploy" | "changed" | "superseded" | "expired" | "locked" | "denied";
  readonly askId: import("./model.ts").AskId | null;
  readonly source: SiteDrop["source"] | "machine" | "workflow" | "client";
  readonly name: string;
  readonly total: number;
  readonly routedAt: number | null;
  readonly manifestDigest: string | null;
  /** Only for a single requested map drop. */
  readonly draft?: import("./ops.ts").OpInput<"card.create"> & { siteDrop: SiteDrop };
}
