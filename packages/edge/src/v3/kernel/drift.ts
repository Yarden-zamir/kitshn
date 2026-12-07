// Config drift of app cards (#384). Each deploy, rollback or redeploy of a `compose-app` or `cf-app` card stores a
// fingerprint of the production env that kitshn's stores give it, with its env bindings. When a store value or the
// bindings change, kitshn computes it again for the apps that read that store: a different fingerprint sets
// `card.body.configDrift` ("Out of date"), the same one (an edit that was undone) clears it. The fingerprint is an
// HMAC under a key derived from KITSHN_STORES_KEY, so it tells nothing about a value; the card body names stores only.
import type { CardConfigDrift, CardDeployState, CardId, DeployMeta } from "@kitshn/core";
import type { EnvBindings } from "../../../../kitshn/src/v3/env.ts";
import { conventionStore } from "../../../../kitshn/src/v3/env-rules.ts";
import * as store from "../db/store.ts";
import { CF_APP_KIND, COMPOSE_APP_KIND } from "../shared/kinds.ts";
import { kernelProdEnv, type StoresConfig } from "../plugins/stores.ts";

export const ENV_FINGERPRINT_KIND = "deploy-env-fp";
/** The kinds of app card whose deploys kitshn fingerprints. */
const APP_KINDS: readonly string[] = [COMPOSE_APP_KIND, CF_APP_KIND];

const encoder = new TextEncoder();

/** JSON with sorted object keys, so two equal bindings give one text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

async function fingerprintKey(masterKey: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", encoder.encode(masterKey), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: encoder.encode("kitshn deploy env fingerprint"),
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

/** 16 hex digits of an HMAC-SHA256 over the sorted env and the canonical bindings of a card. */
export async function envFingerprint(
  masterKey: string,
  cardId: CardId,
  values: Readonly<Record<string, string>>,
  bindings: EnvBindings,
): Promise<string> {
  const env = Object.keys(values)
    .toSorted()
    .map((key) => [key, values[key]]);
  const signature = await crypto.subtle.sign(
    "HMAC",
    await fingerprintKey(masterKey),
    encoder.encode(canonical({ cardId, env, bindings })),
  );
  return Array.from(new Uint8Array(signature).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export function readFingerprint(sql: SqlStorage, cardId: CardId): string | null {
  const blob = store.getPluginKv(sql, ENV_FINGERPRINT_KIND, cardId);
  return blob === null ? null : new TextDecoder().decode(blob);
}

function writeFingerprint(sql: SqlStorage, cardId: CardId, fingerprint: string) {
  store.putPluginKv(sql, ENV_FINGERPRINT_KIND, cardId, encoder.encode(fingerprint).buffer as ArrayBuffer);
}

const bodyOf = (card: store.Card): Record<string, store.Json> =>
  typeof card.body === "object" && card.body !== null && !Array.isArray(card.body)
    ? (card.body as Record<string, store.Json>)
    : {};

/** A production app card of a kind that kitshn fingerprints. A preview reads preview values, so it is left out. */
function appCard(sql: SqlStorage, cardId: CardId): store.Card | null {
  const card = store.getCard(sql, cardId);
  if (card === null || !APP_KINDS.includes(card.kind)) return null;
  return typeof bodyOf(card)["previewOf"] === "string" ? null : card;
}

/** The fingerprint of the env that the stores give a card now, or null when kitshn cannot read it. */
async function currentFingerprint(config: StoresConfig, cardId: CardId): Promise<string | null> {
  const env = await kernelProdEnv(config, cardId);
  const bindings = env?.bindings ?? config.apps?.bindings(cardId) ?? null;
  if (bindings === null) return null;
  return envFingerprint(config.masterKey, cardId, env?.values ?? {}, bindings);
}

export interface DriftDeps {
  readonly sql: SqlStorage;
  /** Null when kitshn holds no stores (no KITSHN_STORES_KEY): no fingerprint and no drift. */
  readonly stores: StoresConfig | null;
  readonly now: () => number;
  /** Tells the open maps that a card changed. */
  readonly changed: () => void;
}

/**
 * A deploy, rollback or redeploy of `cardId` succeeded: store its fingerprint and clear its drift. With `deploy`, the
 * release that runs now goes to `card.body.deploy`.
 */
export async function deployed(deps: DriftDeps, cardId: CardId, deploy: DeployMeta | null): Promise<void> {
  const { sql } = deps;
  const card = appCard(sql, cardId);
  if (card === null) return;
  const fingerprint = deps.stores === null ? null : await currentFingerprint(deps.stores, cardId);
  if (fingerprint !== null) writeFingerprint(sql, cardId, fingerprint);
  const body = bodyOf(card);
  const next: Record<string, store.Json> = { ...body };
  delete next["configDrift"];
  if (deploy !== null)
    next["deploy"] = {
      activeRelease: deploy.releaseTag,
      retainedReleases: [...deploy.retainedReleases],
      strategy: deploy.strategy,
      commit: deploy.commit,
      at: deps.now(),
    } satisfies CardDeployState;
  if (JSON.stringify(next) === JSON.stringify(body)) return;
  store.putCard(sql, { ...card, body: next });
  deps.changed();
}

/**
 * A teardown of `cardId` succeeded: nothing runs, so its release state, its drift and its fingerprint go. A later deploy
 * starts with no fingerprint, as a first deploy does.
 */
export function removed(deps: DriftDeps, cardId: CardId): void {
  const { sql } = deps;
  store.deletePluginKv(sql, ENV_FINGERPRINT_KIND, cardId);
  const card = store.getCard(sql, cardId);
  if (card === null || !APP_KINDS.includes(card.kind)) return;
  const body = bodyOf(card);
  if (!("deploy" in body) && !("configDrift" in body)) return;
  const { deploy: _deploy, configDrift: _drift, ...rest } = body;
  store.putCard(sql, { ...card, body: rest });
  deps.changed();
}

/** Whether an app reads keys of `storeId`: its bags, its bindings, a `from` of its env, or its convention stores. */
function readsStore(deps: DriftDeps, cardId: CardId, storeId: CardId): boolean {
  const apps = deps.stores?.apps;
  const env = apps?.envOf(cardId) ?? null;
  const bindings = apps?.bindings(cardId) ?? null;
  if (env === null || bindings === null) return false;
  const named = new Set<string>([
    ...(env.stores ?? []),
    ...(bindings.stores ?? []),
    ...Object.values(bindings.pins ?? {}),
    ...Object.values(bindings.aliases ?? {}).map((alias) => alias.storeId),
    ...Object.values(env.env).flatMap((spec) => (spec.kind !== "literal" && spec.from ? [spec.from] : [])),
    ...(bindings.noConvention === true
      ? []
      : [conventionStore(cardId, "secret"), conventionStore(cardId, "value")]),
  ]);
  return named.has(storeId);
}

/** Checks the apps that a store change or a bindings change touches, and marks or clears their drift. */
export async function envChanged(
  deps: DriftDeps,
  change: { readonly storeId: CardId } | { readonly appCardId: CardId },
): Promise<void> {
  const { sql, stores } = deps;
  if (stores?.apps === undefined) return;
  const touched =
    "appCardId" in change
      ? [change.appCardId]
      : stores.apps.appCards().filter((cardId) => readsStore(deps, cardId, change.storeId));
  let changed = false;
  for (const cardId of touched) {
    const card = appCard(sql, cardId);
    const stored = readFingerprint(sql, cardId);
    // An app that kitshn never fingerprinted has no deploy to compare with.
    if (card === null || stored === null) continue;
    const now = await currentFingerprint(stores, cardId);
    if (now === null) continue;
    const body = bodyOf(card);
    const previous = body["configDrift"] as CardConfigDrift | null | undefined;
    const next: Record<string, store.Json> = { ...body };
    if (now === stored) delete next["configDrift"];
    else {
      const named = "storeId" in change ? [change.storeId] : [];
      next["configDrift"] = {
        since: previous?.since ?? deps.now(),
        stores: [...new Set([...(previous?.stores ?? []), ...named])],
      } satisfies CardConfigDrift;
    }
    if (JSON.stringify(next) === JSON.stringify(body)) continue;
    store.putCard(sql, { ...card, body: next });
    changed = true;
  }
  if (changed) deps.changed();
}
