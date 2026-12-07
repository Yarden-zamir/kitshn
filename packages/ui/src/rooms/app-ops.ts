// The operations of one app card: `diagnostics.read` for its Cloudflare problems and its jobs, and the lifecycle ops
// that stop the app but keep the card (`compose.remove` on its machine, `cf-app.teardown` on Cloudflare).
import type { CardId, ComposeOpOutput } from "@kitshn/core/client";
import type { Diagnostics } from "@kitshn/edge/reads";
import { isRecord } from "../lib/kernel.ts";
import { callPluginOp, pluginData, type CallOpOptions, type PluginOpResult } from "../lib/op.ts";

export type CardDiagnostics = Extract<Diagnostics, { readonly scope: "card" }>;
export type CfObject = CardDiagnostics["cloudflare"][number];
export type JobRow = CardDiagnostics["jobs"][number];

export interface AppOpsSource {
  /** `diagnostics.read` of one card. A refusal throws `PluginOpRefused` with its text. */
  readonly diagnostics: (cardId: CardId) => Promise<CardDiagnostics>;
  /** `compose.remove`: `docker compose down` on the machine; `volumes` also deletes the volumes and data folder. */
  readonly remove: (cardId: CardId, volumes: boolean) => Promise<PluginOpResult>;
  /** `cf-app.teardown`: deletes the Worker script and its KV namespaces. */
  readonly teardown: (cardId: CardId) => Promise<PluginOpResult>;
  /** `compose.restart`: restarts the containers of the active release, with no rebuild. */
  readonly restart: (cardId: CardId, opts?: GateCall) => Promise<PluginOpResult>;
  /** `compose.rollback`: starts a release that the machine keeps; kitshn reads the env from the stores. */
  readonly rollback: (cardId: CardId, releaseTag: string, opts?: GateCall) => Promise<PluginOpResult>;
  /** `deploy.redeploy`: the app again with its current store values (`RedeployOutput` in `data`). */
  readonly redeploy: (cardId: CardId, opts?: GateCall) => Promise<PluginOpResult>;
}

/** How a gated control sends its op: through the passkey route, and with the Why of an Ask. */
export type GateCall = Pick<CallOpOptions, "passkey" | "intent">;
export type RedeployOutput = ComposeOpOutput<"deploy.redeploy">;

export type AppKind = "compose" | "worker";
/**
 * The app card kinds: `COMPOSE_APP_KIND` and `CF_APP_KIND` of packages/edge/src/v3/shared/kinds.ts. That file imports the
 * machine code, so the map keeps its own copy, as face.ts does.
 */
const APP_KINDS: Readonly<Record<string, AppKind>> = { "compose-app": "compose", "cf-app": "worker" };

/** The app of a card kind, or null for a kind that runs no app. */
export const appKindOf = (kind: string): AppKind | null =>
  Object.hasOwn(APP_KINDS, kind) ? APP_KINDS[kind]! : null;

/** The rows that failed or wait for a retry: the Problems of a card. */
export const problemsOf = (rows: readonly CfObject[]) =>
  rows.filter((row) => row.state === "error" || row.retryAt !== null);

/** Checks the outer shape only. The Worker owns the output schema (`Diagnostics` of core/reads.ts). */
export function cardDiagnostics(data: unknown): CardDiagnostics {
  if (
    !isRecord(data) ||
    data.scope !== "card" ||
    !Array.isArray(data.cloudflare) ||
    !Array.isArray(data.jobs)
  )
    throw new Error("diagnostics.read sent an answer that the map cannot read.");
  return data as unknown as CardDiagnostics;
}

export const httpAppOps: AppOpsSource = {
  diagnostics: async (cardId) =>
    cardDiagnostics(pluginData(await callPluginOp("diagnostics.read", { cardId }))),
  remove: (cardId, volumes) => callPluginOp("compose.remove", { cardId, volumes }),
  teardown: (cardId) => callPluginOp("cf-app.teardown", { cardId }),
  restart: (cardId, opts) => callPluginOp("compose.restart", { cardId }, null, opts),
  rollback: (cardId, releaseTag, opts) =>
    callPluginOp("compose.rollback", { cardId, releaseTag }, null, opts),
  redeploy: (cardId, opts) => callPluginOp("deploy.redeploy", { cardId }, null, opts),
};
