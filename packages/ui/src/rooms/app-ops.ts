import { builtinClient, workloadDriver, type Card } from "@kitshn/core/client";
// The operations of one app card: `diagnostics.read` for its Cloudflare problems and its jobs, and the lifecycle ops
// that stop the app but keep the card (`compose.remove` on its machine, `cf-app.teardown` on Cloudflare).
import type { CardId, BuiltinOutput } from "@kitshn/core/client";
import type { Diagnostics } from "@kitshn/edge/reads";
import { isRecord } from "../lib/kernel.ts";
import type { CallOpOptions, PluginOpResult } from "../lib/op.ts";
import { BACKGROUND, callPluginOp, pluginData, type ReadCall } from "../lib/plugin-op.ts";

export type CardDiagnostics = Extract<Diagnostics, { readonly scope: "card" }>;
export type CfObject = CardDiagnostics["cloudflare"][number];
export type JobRow = CardDiagnostics["jobs"][number];

export interface AppOpsSource {
  /** `diagnostics.read` of one card. A refusal throws `PluginOpRefused` with its text. */
  readonly diagnostics: (cardId: CardId, call?: ReadCall) => Promise<CardDiagnostics>;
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
export type RedeployOutput = BuiltinOutput<"deploy.redeploy">;

export type AppKind = "compose" | "worker";
/** The lifecycle controls match the running workload even on a Card with several capabilities. */
export function appKindOf(card: Card): AppKind | null {
  const driver = workloadDriver(card);
  return driver === "compose" ? "compose" : driver === "cf-worker" ? "worker" : null;
}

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

const appClient = (opts?: GateCall & ReadCall) =>
  builtinClient<Blob>((name, input, body) => callPluginOp(name, input, body, opts));
export const httpAppOps: AppOpsSource = {
  diagnostics: async (cardId, call = BACKGROUND) =>
    cardDiagnostics(pluginData(await appClient(call)("diagnostics.read", { cardId }))),
  remove: (cardId, volumes) => appClient()("compose.remove", { cardId, volumes }),
  teardown: (cardId) => appClient()("cf-app.teardown", { cardId }),
  restart: (cardId, opts) => appClient(opts)("compose.restart", { cardId }),
  rollback: (cardId, releaseTag, opts) => appClient(opts)("compose.rollback", { cardId, releaseTag }),
  redeploy: (cardId, opts) => appClient(opts)("deploy.redeploy", { cardId }),
};
