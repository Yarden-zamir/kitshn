import { PLACE_EDGE_ID, runtimeConfig, type JsonObject, isRecord } from "@kitshn/core/client";
import { capabilityCard } from "./capability-card.ts";
// The typed env of the `?demo=1` map: two apps of one repo (`notes`, `notes-api`), their stores, the stored compiled
// recipe with the one before it, and the env ops. The ops run the resolver of the Worker (`@kitshn/edge/store-env`)
// over the demo store rows, so every state of the Env panel is the state that the Worker would answer.
import type { Card, CardId, GraphInput, Room, RoomId, Wire, WireId, MemberId } from "@kitshn/core/client";
import {
  changeBindings,
  checkAppEnv,
  recipeNeedsOf,
  storeConsumers,
  type EnvBindings,
  type EnvSchema,
  type RecipeSnapshot,
  type StoredRecipe,
  type StoreView,
} from "@kitshn/edge/store-env";
import type { Call } from "./source.ts";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import { appOfCard, recipeApps, type RecipesSource } from "../viewers/recipes.ts";
import { allowsPreview, bindingsOf, storeData, type StoresSource } from "../viewers/stores.ts";
import { PRIVATE_ROOM_ID, EVERYONE_MEMBER_ID } from "./model.ts";

const ZONE = "example.com";
const BUILT_AT = "2026-12-06T09:14:02.118Z";
const BUILT_BEFORE = "2026-12-04T17:40:55.902Z";

export const DEMO_ENV_ROOMS: readonly Room[] = [
  { id: "web-apps" as RoomId, parentRoomId: null, name: "Web apps" },
  { id: "stores" as RoomId, parentRoomId: null, name: "Stores" },
];

/** `envBindings` of an app workload, as `stores.set_bindings` writes it. */
const NOTES_BINDINGS: EnvBindings = { stores: ["notes-secrets", "shared-smtp", "flags"] };
// notes-api names no vault: `notes-api-values` reaches it by name (the convention store).
const API_BINDINGS: EnvBindings = { stores: ["flags"] };

const vault = (id: string, roomId: string, config: JsonObject = {}): Card =>
  capabilityCard({ id, roomId, capabilities: { values_meta: config } });

export const DEMO_ENV_CARDS: readonly Card[] = [
  capabilityCard({
    id: "notes",
    roomId: "web-apps",
    placeId: "studio",
    capabilities: {
      workload: {
        driver: "compose",
        status: "online",
        address: `notes.${ZONE}`,
        envBindings: NOTES_BINDINGS as JsonObject,
      },
    },
  }),
  capabilityCard({
    id: "notes-api",
    roomId: "web-apps",
    placeId: PLACE_EDGE_ID,
    capabilities: {
      workload: {
        driver: "cf-worker",
        status: "online",
        address: `notes-api.${ZONE}`,
        envBindings: API_BINDINGS as JsonObject,
      },
    },
  }),
  vault("notes-secrets", "stores"),
  vault("shared-smtp", "stores", { allowInPreviews: false }),
  vault("flags", "stores"),
  vault("notes-api-values", "stores"),
  vault("unused-secrets", PRIVATE_ROOM_ID, { allowInPreviews: false }),
];

/** The cards whose demo keys are plain values; every other key is a secret. */
export const DEMO_PLAIN_CARDS: ReadonlySet<string> = new Set(["config", "flags", "notes-api-values"]);

export const DEMO_ENV_WIRES: readonly Wire[] = [
  {
    id: "w-web-apps-everyone" as WireId,
    targetKind: "room",
    targetId: "web-apps" as RoomId,
    who: EVERYONE_MEMBER_ID as MemberId,
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  },
];

/** The rows of the demo stores. `unused-secrets` has a MAIL_PASS that fixes notes, and a DB_PASSWORD that clashes. */
export const DEMO_ENV_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "notes-secrets": {
    DB_PASSWORD: "Xq7pLm2vR9tK4wZ8eN3s",
    SESSION_KEY: "sess-2024-rotate-me",
    OAUTH_KEY: "oa_live_51Hc9fQ2kd",
    API_TOKEN: "tok_notes_7f3a9c",
  },
  "shared-smtp": { SMTP_USER: "mailer@notes.app", SMTP_PASS: "smtp-Hn4pQ8xw", API_TOKEN: "tok_smtp_2b81" },
  flags: { MAX_UPLOAD: "25", UPSTREAM: "https://api.notes.internal/v2", THEME: "paper" },
  "notes-api-values": { CACHE_TTL: "86400" },
  // On the card of the app itself, with no mention of it in the recipe.
  "notes-api": { WEBHOOK_SECRET: "whsec_demo_5f1c", MAILER_TOKEN: "mail_demo_77b0" },
  "unused-secrets": { MAIL_PASS: "legacy-mail-pass-01", DB_PASSWORD: "old-db-pass-123456789" },
};
export const DEMO_ENV_PREVIEW_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  flags: { UPSTREAM: "https://staging.notes.internal/v2" },
};

const notesEnv = (before: boolean): EnvSchema => ({
  DB_PASSWORD: { kind: "secret", minLength: 16, description: "Postgres password" },
  SESSION_KEY: { kind: "secret", pattern: "^[0-9a-f]{64}$", description: "Cookie signing key" },
  ...(before ? {} : { STRIPE_KEY: { kind: "secret", optional: true, preview: "block" } }),
  OAUTH_KEY: { kind: "secret", preview: "override" },
  MAIL_PASS: { kind: "secret", minLength: 8, description: "SMTP password" },
  API_TOKEN: { kind: "secret" },
  LOG_LEVEL: {
    kind: "value",
    type: "oneOf",
    values: ["debug", "info", "warn", "error"],
    default: "info",
    preview: { value: "debug" },
  },
  MAX_UPLOAD: { kind: "value", type: "int", min: 1, max: before ? 50 : 100, default: "10" },
  FEATURE_AI: { kind: "value", type: "bool", default: "false" },
  UPSTREAM: { kind: "value", type: "url", description: "Upstream API base URL" },
  BUILT_AT: { kind: "literal", value: before ? BUILT_BEFORE : BUILT_AT },
});

const apiEnv = (before: boolean): EnvSchema => ({
  WEBHOOK_SECRET: { kind: "secret", minLength: 8, description: "Signs the calls of the payment service" },
  // The workflow gives it (`params`), so the key on the card is not used.
  MAILER_TOKEN: { kind: "secret" },
  UPSTREAM: { kind: "value", type: "url" },
  MAX_UPLOAD: { kind: "value", type: "int", min: 1, max: 50, default: "10" },
  CACHE_TTL: { kind: "value", type: "int", min: 1, max: 3600, default: "300" },
  BUILT_AT: { kind: "literal", value: before ? BUILT_BEFORE : BUILT_AT },
});

const snapshot = (before: boolean): RecipeSnapshot => ({
  source: before
    ? {
        commit: "7e1f0aa94c1b2d3e5f60718293a4b5c6d7e8f901",
        sha256: "41aa07c9b2e8f05d6a1c3e9b7f24d8a0c6e1b93f5d7a2c4e8b0f6d1a3c5e7b9d",
      }
    : {
        commit: "4c9e1a7d2b6f8e0112ab34cd56ef7890a1b2c3d4",
        sha256: "9f2c41d8e6a0b7c3d5e1f9a2b4c6d8e0f1a3b5c7d9e2f4a6b8c0d1e3f5a7e07b",
      },
  inputs: {
    zone: ZONE,
    zones: [ZONE, "kitshn.com"],
    repo: { owner: "example", name: "Notes", slug: "notes" },
  },
  apps: {
    web: {
      compose: { file: "compose.yaml", hostname: `notes.${ZONE}`, runsOn: ["docker"] },
      previews: { hostname: `notes-pr-{pr}.${ZONE}` },
      suggest: { room: "Web apps", wires: [{ who: { kind: "everyone" }, level: "view" }] },
      env: notesEnv(before),
      backup: { service: "app", dump: ["sqlite3", "/data/app.db", ".backup /data/dump.db"], paths: [] },
      actions: {
        restart: { title: "Restart", level: "use", service: "app", run: ["kill", "-HUP", "1"] },
        migrate: {
          title: "Migrate",
          level: "control",
          service: "app",
          params: { version: { type: "int", min: 1, max: 999 } },
          run: ["bin/migrate", "--to={version}"],
        },
      },
    },
    api: {
      "cf-app": { main: "src/worker.ts", compatibilityDate: "2026-11-01", hostname: `notes-api.${ZONE}` },
      needs: { apps: ["web"] },
      env: apiEnv(before),
    },
  },
  cards: { web: "notes", api: "notes-api" },
  params: ["MAILER_TOKEN"],
  at: Date.now() - (before ? 50 : 2) * 60 * 60 * 1000,
});

export const DEMO_RECIPE: StoredRecipe = {
  repoId: "4242",
  repo: "example/Notes",
  current: snapshot(false),
  previous: snapshot(true),
};

/** The `recipeNeeds` of `GET /api/state` for the demo graph: the Worker's own derivation over `DEMO_RECIPE`. */
export const demoRecipeNeeds = (graph: GraphInput): Record<string, CardId[]> =>
  recipeNeedsOf([DEMO_RECIPE.current], (cardId) => graph.cards.some((card) => card.id === cardId)) as Record<
    string,
    CardId[]
  >;

export function demoRecipes(wait: () => Promise<unknown>): RecipesSource {
  return {
    async read(ref) {
      await wait();
      const found =
        ("cardId" in ref && Object.values(DEMO_RECIPE.current.cards).includes(ref.cardId)) ||
        ("repoId" in ref && ref.repoId === DEMO_RECIPE.repoId) ||
        ("repo" in ref && ref.repo.toLowerCase() === DEMO_RECIPE.repo.toLowerCase());
      return found ? DEMO_RECIPE : null;
    },
    async list() {
      await wait();
      const { repoId, repo, current } = DEMO_RECIPE;
      return {
        recipes: [{ repoId, repo, cards: current.cards, ...current.source, at: current.at }],
      };
    },
  };
}

interface DemoEnvDeps {
  readonly wait: () => Promise<unknown>;
  readonly graph: () => GraphInput;
  readonly rows: (storeId: string) => {
    readonly rows: ReadonlyMap<string, string>;
    readonly overrides: ReadonlyMap<string, string>;
    /** The keys that are sealed secrets; the rest are plain values. */
    readonly secrets: ReadonlySet<string>;
  } | null;
  /** Runs a map change through the demo Worker (history, Undo, live event). */
  readonly run: (call: Call) => Promise<unknown>;
}

/** `stores.check`, `stores.set_bindings` and `stores.consumers` over the demo rows. The demo viewer may use every store. */
export function demoEnvOps({
  wait,
  graph,
  rows,
  run,
}: DemoEnvDeps): Pick<StoresSource, "checkMany" | "check" | "setBindings" | "consumers"> {
  const cardOf = (cardId: string) => graph().cards.find((each) => each.id === cardId) ?? null;
  // The demo viewer holds the top Room, so it sees every store and may use it.
  const view: StoreView = {
    visible: () => true,
    missing: (storeId) => cardOf(storeId) === null,
    exists: (storeId) => cardOf(storeId) !== null,
    keyKind(storeId, key) {
      const found = rows(storeId);
      if (!(found?.rows.has(key) ?? false)) return null;
      return found?.secrets.has(key) === true ? "secret" : "value";
    },
    has: (storeId, key) => rows(storeId)?.rows.has(key) ?? false,
    allowsPreview(storeId, key) {
      const found = cardOf(storeId);
      return found === null ? true : allowsPreview(storeData(found), key);
    },
    hasPreviewValue: (storeId, key) => rows(storeId)?.overrides.has(key) ?? false,
    readable: () => true,
    value: async (storeId, key, preview) =>
      (preview ? rows(storeId)?.overrides.get(key) : rows(storeId)?.rows.get(key)) ?? null,
  };
  /** What the recipe says of the previews of an app, for its production card. */
  const previewsOf = (appKey: string) => {
    const app = recipeApps(DEMO_RECIPE.current).find((each) => each.key === appKey);
    const previews = isRecord(app?.fields.previews) ? app.fields.previews : null;
    return {
      previewCard: false,
      given: { params: DEMO_RECIPE.current.params ?? [], bagged: [] },
      bags: [],
      previews: previews !== null,
      previewSwap: (isRecord(previews?.stores) ? previews.stores : {}) as Record<string, string | null>,
    };
  };
  const appCard = (cardId: string) => {
    const found = cardOf(cardId);
    if (found === null) throw new PluginOpRefused(`No card ${cardId}.`);
    return found;
  };
  const check: StoresSource["check"] = async (input) => {
    await wait();
    const found = appCard(input.cardId);
    const app = appOfCard(DEMO_RECIPE, input.cardId);
    const env = input.env ?? app?.env;
    if (env === undefined) throw new PluginOpRefused(`${input.cardId} has no stored recipe yet; pass env.`);
    return checkAppEnv(
      {
        cardId: input.cardId,
        appKey: app?.key ?? null,
        env,
        bindings: changeBindings(bindingsOf(found), input.bindings, input.remove),
        ...previewsOf(app?.key ?? ""),
        candidate: input.candidate ?? null,
      },
      view,
    );
  };
  return {
    check,
    checkMany: (cardIds) => Promise.all(cardIds.map((cardId) => check({ cardId }))),
    async setBindings(cardId, bindings, remove) {
      appCard(cardId);
      for (const storeId of new Set([
        ...(bindings.stores ?? []),
        ...Object.values(bindings.pins ?? {}),
        ...Object.values(bindings.aliases ?? {}).map((alias) => alias.storeId),
      ]))
        if (!view.exists(storeId)) throw new PluginOpRefused(`No card ${storeId} to bind.`);
      const found = cardOf(cardId);
      const config = found === null ? {} : (runtimeConfig(found) ?? {});
      await run({
        name: "card.set_capability",
        input: {
          cardId: cardId as CardId,
          capability: "workload",
          config: {
            ...config,
            envBindings: changeBindings(
              found === null ? {} : bindingsOf(found),
              bindings,
              remove,
            ) as JsonObject,
          },
        },
      });
    },
    async consumers(storeId, candidate) {
      await wait();
      if (!view.exists(storeId)) throw new PluginOpRefused(`No card ${storeId}.`);
      const apps = recipeApps(DEMO_RECIPE.current).flatMap((app) => {
        const found = app.cardId === null ? null : cardOf(app.cardId);
        return found === null
          ? []
          : [
              {
                cardId: found.id,
                appKey: app.key,
                env: app.env,
                bindings: bindingsOf(found),
                ...previewsOf(app.key),
              },
            ];
      });
      return storeConsumers(storeId, apps, view, candidate ?? null);
    },
  };
}
