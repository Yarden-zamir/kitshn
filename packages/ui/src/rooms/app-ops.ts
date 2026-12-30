import {
  builtinClient,
  leftOnMachine,
  readinessResult,
  workloadDriver,
  type Card,
  isRecord,
} from "@kitshn/core/client";
// The operations of one app card: `diagnostics.read` for its Cloudflare problems and its jobs, and the lifecycle ops
// that remove the app but keep the card (`compose.remove`, `service.remove` and `site.remove` on its machine,
// `cf-app.teardown` on Cloudflare).
import type { CardId, BuiltinOutput, Graph, MemberId } from "@kitshn/core/client";
import { cardOpGate, kernelGate, type GateOptions } from "./impact.ts";
import type { Diagnostics } from "@kitshn/edge/reads";
import type { CallOpOptions, PluginOpResult } from "../lib/op.ts";
import { BACKGROUND, UNLOCK, callPluginOp, pluginData, type ReadCall } from "../lib/plugin-op.ts";

export type CardDiagnostics = Extract<Diagnostics, { readonly scope: "card" }>;
export type CfObject = CardDiagnostics["cloudflare"][number];
export type JobRow = CardDiagnostics["jobs"][number];

export interface AppOpsSource {
  /** `diagnostics.read` of one card. A refusal throws `PluginOpRefused` with its text. */
  readonly diagnostics: (cardId: CardId, call?: ReadCall) => Promise<CardDiagnostics>;
  /** `compose.remove`: `docker compose down` on the machine; `volumes` also deletes the volumes and data folder. */
  readonly remove: (cardId: CardId, volumes: boolean) => Promise<PluginOpResult>;
  /**
   * Why kitshn would not delete the card now, or null. `state.readiness` asks with the check of `card.delete` itself,
   * and nothing happens and nobody is asked.
   */
  readonly cardStays: (cardId: CardId) => Promise<string | null>;
  /** `service.remove`: stops the process; its data and logs stay. */
  readonly removeService: (cardId: CardId) => Promise<PluginOpResult>;
  /** `site.remove`: deletes the files, the versions and the data of a Site on a machine. */
  readonly removeSite: (cardId: CardId) => Promise<PluginOpResult>;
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

/** What the removal of the app of a card is about: an app on its machine, or a Worker. */
export type RemovalKind = AppKind | "service" | "site";
export const removalOf = (card: Card): RemovalKind | null => leftOnMachine(card)?.driver ?? appKindOf(card);

/**
 * Whether this person may remove the app on a machine and then delete its card. Both have to work, or the app would go
 * and the card would stay. On a part of the map the Worker still decides.
 */
export function mayRemoveWithCard(
  graph: Graph,
  viewer: MemberId,
  card: Card,
  now: number,
  gateOptions: GateOptions,
): boolean {
  const left = leftOnMachine(card);
  if (left === null) return false;
  const options = { ...gateOptions, requireVisibleWire: true };
  return ![
    cardOpGate(graph, viewer, card, "control", left.remove, now, options),
    kernelGate(graph, viewer, { op: "card.delete", input: { cardId: card.id } }, now, options),
  ].some(({ kind }) => kind === "deny");
}

/** `data`: also the volumes and the data folder of a Compose app. A Site always loses its data, a service never. */
export const removeApp = (source: AppOpsSource, cardId: CardId, kind: RemovalKind, data: boolean) =>
  kind === "compose"
    ? source.remove(cardId, data)
    : kind === "service"
      ? source.removeService(cardId)
      : kind === "site"
        ? source.removeSite(cardId)
        : source.teardown(cardId);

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
    cardDiagnostics(pluginData(await appClient(call)("diagnostics.read", { cardId, changes: false }))),
  remove: (cardId, volumes) => appClient()("compose.remove", { cardId, volumes }),
  cardStays: async (cardId) => {
    const input = { _passive: true, call: { op: "card.delete", input: { cardId } } } as const;
    const check = async (opts?: ReadCall) =>
      readinessResult(pluginData(await appClient(opts)("state.readiness", input)));
    let answer = await check();
    // Only a passkey shows what keeps the card, and its deletion needs the same one.
    if (answer.decision === "passkey") answer = await check(UNLOCK);
    return answer.decision === "ready" || answer.decision === "approval" ? null : answer.message;
  },
  removeService: (cardId) => appClient()("service.remove", { cardId }),
  removeSite: (cardId) => appClient()("site.remove", { cardId }),
  teardown: (cardId) => appClient()("cf-app.teardown", { cardId }),
  restart: (cardId, opts) => appClient(opts)("compose.restart", { cardId }),
  rollback: (cardId, releaseTag, opts) => appClient(opts)("compose.rollback", { cardId, releaseTag }),
  redeploy: (cardId, opts) => appClient(opts)("deploy.redeploy", { cardId }),
};
