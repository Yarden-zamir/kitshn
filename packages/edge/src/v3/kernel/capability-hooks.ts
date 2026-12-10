// The lifecycle hooks of capabilities. Inside the transaction of a write, `onAdd`, `onChange` and `onRemove` check the
// config against its spec and the card against `requires` and `conflictsWith` (`capabilitySetProblem`), then the Writer
// bumps the version and marks what the reconcilers must apply (`capability_sync`). After the commit, the Durable Object
// runs the reconcilers and settles `capability_sync` (do.ts). Pure DB capabilities (values_meta, proxy, repo) apply on
// commit and have no sync row.
import {
  capabilityConfigProblem,
  capabilitySetProblem,
  capabilitySpec,
  defaultPlaceOf,
  PLACE_EDGE_ID,
  rulesOf,
  workloadDriver,
  workloadPlaceProblem,
  type CapabilityKey,
  type CapabilityRules,
  type CardId,
  type JsonObject,
} from "@kitshn/core";
import { machineDataProblem } from "@kitshn/core/active-site";
import * as store from "../db/store.ts";
import { sqlWorkerScriptOwners } from "../plugins/sql.ts";
import type { Writer } from "./changes.ts";

/** An expected refusal of a capability write; op.ts turns it into an `invalid` answer. */
export class CapabilityError extends Error {
  override readonly name = "CapabilityError";
}

/** The rules of each key: built-in, or what the plugin of an external capability declared (`PluginReport`). */
export type RulesFor = (key: CapabilityKey) => CapabilityRules;

function checkConfig(key: CapabilityKey, config: JsonObject, rulesFor: RulesFor): void {
  const rules = rulesFor(key);
  const problem = capabilityConfigProblem(
    capabilitySpec(key, { requires: rules.requires, conflictsWith: rules.conflictsWith }),
    config,
  );
  if (problem !== null) throw new CapabilityError(problem);
}

function checkSet(keys: readonly CapabilityKey[], placeId: string | null, rulesFor: RulesFor): void {
  const problem = capabilitySetProblem(keys, placeId, rulesFor);
  if (problem !== null) throw new CapabilityError(problem);
}

/** Checks the capabilities of a card that a write makes whole, such as `card.create`. */
export function checkNewCard(
  placeId: string | null,
  capabilities: Readonly<Record<string, JsonObject>>,
  rulesFor: RulesFor = rulesOf,
): void {
  const keys = Object.keys(capabilities) as CapabilityKey[];
  for (const key of keys) checkConfig(key, capabilities[key]!, rulesFor);
  checkSet(keys, placeId, rulesFor);
  checkWorkloadPlace(capabilities["workload"]?.["driver"], placeId);
  checkDataPlace(capabilities["data"], placeId);
}

/**
 * A `cf-worker` workload names no Worker script that another card claims, so `cf-app.teardown` or a move to a site can
 * never delete the Worker of another card. The name itself is the schema's check (`workerScriptProblem`).
 */
export function checkWorkerScriptClaim(
  sql: SqlStorage,
  cardId: CardId | null,
  config: JsonObject | undefined,
): void {
  const script = config?.["driver"] === "cf-worker" ? config["script"] : undefined;
  if (typeof script !== "string") return;
  const other = sqlWorkerScriptOwners(sql)(script).find((owner) => owner !== cardId);
  if (other !== undefined) throw new CapabilityError(`The Worker script ${script} belongs to card ${other}.`);
}

/** A workload runs only where its driver can run (`workloadPlaceProblem`). */
export function checkWorkloadPlace(driver: unknown, placeId: string | null): void {
  if (driver === undefined) return;
  const problem = workloadPlaceProblem(driver, placeId);
  if (problem !== null) throw new CapabilityError(problem);
}

/**
 * The `data` of a site on a machine lives in its `site.db`, which the daemon serves; the features that need the kernel
 * stay on place-edge (`machineDataProblem`).
 */
function checkDataPlace(config: JsonObject | undefined, placeId: string | null): void {
  if (config === undefined || placeId === PLACE_EDGE_ID) return;
  const problem = machineDataProblem(config);
  if (problem !== null) throw new CapabilityError(problem);
}

/** `onAdd` and `onChange`: sets one capability of an existing card, after the checks. */
export function setCapability(
  sql: SqlStorage,
  writer: Writer,
  cardId: CardId,
  key: CapabilityKey,
  next: { readonly config: JsonObject; readonly grantedBy: string | null },
  rulesFor: RulesFor = rulesOf,
): void {
  const card = store.getCard(sql, cardId);
  if (card === null) throw new CapabilityError(`No card ${cardId}.`);
  checkConfig(key, next.config, rulesFor);
  // The runtime of the old driver would stay behind with nothing to stop it: a new driver is a new workload.
  const driver = workloadDriver(card);
  if (key === "workload" && driver !== null && next.config["driver"] !== driver)
    throw new CapabilityError(
      `Card ${cardId} runs the ${driver} driver: remove its workload before you give it another driver.`,
    );
  // A workload on a card with no place takes the place that `card.create` would give it: place-edge for a site or
  // a Worker. Every other driver still needs a machine, which `card.set_place` or a deploy names.
  const placeId =
    key === "workload" && card.placeId === null
      ? (defaultPlaceOf({ workload: next.config }) as CardId | null)
      : card.placeId;
  const keys = [...new Set([...(Object.keys(card.capabilities) as CapabilityKey[]), key])];
  checkSet(keys, placeId, rulesFor);
  if (key === "workload") {
    checkWorkloadPlace(next.config["driver"], placeId);
    checkWorkerScriptClaim(sql, cardId, next.config);
  }
  if (key === "data") checkDataPlace(next.config, placeId);
  if (placeId !== card.placeId) writer.cardRow(cardId, { ...card, placeId });
  writer.capability(cardId, key, next);
}

/** `onRemove`: removes one capability, unless another capability of the card needs it. */
export function removeCapability(
  sql: SqlStorage,
  writer: Writer,
  cardId: CardId,
  key: CapabilityKey,
  rulesFor: RulesFor = rulesOf,
): void {
  const card = store.getCard(sql, cardId);
  if (card === null) throw new CapabilityError(`No card ${cardId}.`);
  if (card.capabilities[key] === undefined)
    throw new CapabilityError(`Card ${cardId} has no ${key} capability.`);
  const keys = (Object.keys(card.capabilities) as CapabilityKey[]).filter((each) => each !== key);
  checkSet(keys, card.placeId, rulesFor);
  writer.capability(cardId, key, null);
}

/**
 * Writes one capability outside History, at the next version, and marks what its reconciler must apply: for a write
 * that a deploy makes as part of its Job (the Actions of a recipe), which the deploy op itself authorized. A config of
 * null, or an empty one when `emptyRemoves`, removes the capability.
 */
export function writeDeployedCapability(
  sql: SqlStorage,
  cardId: CardId,
  key: CapabilityKey,
  next: { readonly config: JsonObject; readonly grantedBy: string | null } | null,
  emptyRemoves = false,
): boolean {
  const before = store.getCapability(sql, cardId, key);
  const value = next === null || (emptyRemoves && Object.keys(next.config).length === 0) ? null : next;
  if (value === null && before === null) return false;
  if (
    value !== null &&
    before !== null &&
    JSON.stringify(before.config) === JSON.stringify(value.config) &&
    before.grantedBy === value.grantedBy
  )
    return false;
  if (value !== null) checkConfig(key, value.config, rulesOf);
  const version = (before?.version ?? 0) + 1;
  store.putCapability(sql, cardId, key, value === null ? null : { ...value, version });
  if (rulesOf(key).externalSync)
    store.markCapabilityDesired(sql, cardId, key, value === null ? null : version);
  return true;
}
