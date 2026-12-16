import {
  type AddressReview,
  askBinding,
  cardTarget,
  canUsePasskey,
  checkK105,
  effectiveAudience,
  everyoneViews,
  evaluateRule,
  roomTarget,
  PLACE_EDGE_ID,
  EVERYONE_MEMBER_ID,
  type RoomId,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type Card,
  AUTOMATIC_SITE_HOST as managedHost,
  workloadDriver,
  siteFile,
} from "@kitshn/core";
import { activeConfigOf, hasActiveFeatures } from "@kitshn/core/active-site";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { PluginError, callOp, CardIdSchema } from "../plugins/contract.ts";
import type { ReleaseAccount } from "../plugins/cf-app.ts";
import { siteDomain, retireAddress, type Assignment } from "./site-worker.ts";
import { audienceKey } from "./site-drop.ts";
import { loadGraph, toCard } from "./graph.ts";
import { cardContent, type ContentAnswer } from "./content.ts";
import { activeSiteRevision } from "./release-store.ts";

const KIND = "site-address";
const CLAIM = "site-origin";
const LIMIT = 20;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;
export function assignment(sql: SqlStorage, id: string): Assignment | null {
  const bytes = store.getPluginKv(sql, KIND, id);
  return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as Assignment) : null;
}
export function saveAddress(sql: SqlStorage, id: string, a: Assignment) {
  store.putPluginKv(sql, KIND, id, encode(a));
}
const remaining = (sql: SqlStorage) =>
  Math.max(
    0,
    LIMIT - sql.exec<{ n: number }>("SELECT count(*) AS n FROM plugin_kv WHERE plugin_kind=?", KIND).one().n,
  );
const allocation: Requirement = { ...cardTarget(PLACE_EDGE_ID), level: "use", op: "release.address" };
const publicGrant = (id: RoomId): Requirement => ({
  ...roomTarget(id),
  level: "control",
  op: "release.deploy.public",
});
const refuse = () =>
  new PluginError("refused", "The Room, address or audience changed. Review the Site again.");
type Key = Uint8Array<ArrayBuffer>;
type AddressConfig = { sql: SqlStorage; addressApi: () => ReleaseAccount | null; askKey: () => Promise<Key> };
const proposal = (key: Key, audience: string, host: string, account: string) =>
  askBinding(key, "site.address", { audience, host, account });
export const routeProof = (key: Key, a: Assignment) =>
  askBinding(key, "site.receiver", { host: a.host, tag: a.tag, account: a.account });

// A successful anonymous HEAD can be relayed by the browser when a same-zone
// fetch cannot reach the public Worker. It proves only this origin and revision.
export const routeReceipt = async (proof: string, revision: string, at: number) =>
  at + "." + (await askBinding(new TextEncoder().encode(proof), "site.observed", { revision, at }));

export const customProof = (key: Key, host: string) => askBinding(key, "site.custom", { host });

export async function checkReceipt(proof: string, revision: string, observed: string) {
  const at = Number(observed.split(".")[0]);
  const age = Date.now() - at;
  if (
    !Number.isSafeInteger(at) ||
    age < 0 ||
    age > 60_000 ||
    observed !== (await routeReceipt(proof, revision, at))
  )
    throw new PluginError("refused", "Check this Site address again.");
}

export function addressOp(config: AddressConfig) {
  return callOp({
    description:
      "Review a static Site audience and available automatic address before release.deploy. This reserves nothing.",
    input: Schema.Struct({ roomId: Schema.String, cardId: Schema.optionalKey(CardIdSchema) }),
    output: Schema.Struct({
      audience: Schema.String,
      public: Schema.Boolean,
      canPublish: Schema.Boolean,
      automatic: Schema.NullOr(Schema.String),
      proposal: Schema.optionalKey(Schema.String),
      remaining: Schema.NullOr(Schema.Number),
      closed: Schema.optionalKey(Schema.Struct({ revision: Schema.String, automatic: Schema.String })),
      reason: Schema.NullOr(Schema.String),
    }),
    read: "caller",
    level: "control",
    requires: () => [],
    async run({ caller }, { roomId, cardId }) {
      const room = roomId as RoomId;
      const { sql } = config;
      const graph = loadGraph(sql);
      const target = cardId ? cardTarget(cardId) : roomTarget(room);
      const viewer = graph.members.get(caller.memberId);
      // Preview a possible approval without consuming it or starting a passkey flow.
      const allowed = (requirement: Requirement) =>
        evaluateRule(
          graph,
          {
            caller: caller.memberId,
            passkey: caller.passkey || (viewer?.kind === "leaf" && canUsePasskey(viewer.verifier)),
            requirements: [requirement],
          },
          Date.now(),
        ).verdict !== "refuse";
      if (
        caller.preview ||
        caller.memberId === EVERYONE_MEMBER_ID ||
        !graph.rooms.has(room) ||
        (cardId && graph.cards.get(cardId)?.roomId !== room) ||
        !allowed({ ...target, level: "control", op: "release.deploy" })
      )
        throw refuse();
      const effective = effectiveAudience(graph, target, Date.now());
      const key = await config.askKey();
      const audience = await audienceKey(key, caller.memberId, room, effective.grants);
      const isPublic = everyoneViews(effective);
      const canPublish = !isPublic || allowed(publicGrant(room));
      const base = { audience, public: isPublic, canPublish, automatic: null, remaining: null };
      const current = cardId ? assignment(sql, cardId) : null;
      const owners = current && !isPublic ? checkK105(loadGraph(sql), Date.now()) : null;
      if (!isPublic)
        return {
          ...base,
          ...(current && owners?.ok && owners.owners.includes(caller.memberId)
            ? { closed: { revision: current.desired, automatic: current.host } }
            : {}),
          reason: current
            ? "Retire the closed automatic address with release.retire_address before updating this private Site."
            : "Private sign-in is unavailable on automatic addresses. Save without a link or use a custom domain.",
        };
      if (!canPublish || (!current && !allowed(allocation)))
        return { ...base, reason: "Ask the owner for permission to publish at an automatic address." };
      const api = config.addressApi();
      if (!api) return { ...base, reason: "Automatic addresses need Cloudflare Workers and Site storage." };
      const left = remaining(sql);
      if (!current && !left)
        return {
          ...base,
          remaining: left,
          reason: "All automatic addresses are in use. Use a custom domain or save without a link.",
        };
      try {
        const domain = await siteDomain(api);
        const host =
          current?.host ?? "ks-" + crypto.randomUUID().replaceAll("-", "").slice(0, 20) + "." + domain;
        if (
          !managedHost.test(host) ||
          !host.endsWith("." + domain) ||
          (current && (current.account !== api.accountId || current.state === "retiring"))
        )
          throw refuse();
        return {
          ...base,
          automatic: host,
          remaining: left,
          proposal: await proposal(key, audience, host, api.accountId),
          reason: null,
        };
      } catch {
        return {
          ...base,
          reason: "Cloudflare could not verify the Workers address. Check again or save without a link.",
        };
      }
    },
  });
}

export async function addressPlan(
  config: AddressConfig,
  graph: Graph,
  card: Card,
  caller: MemberId,
  review: typeof AddressReview.Type | undefined,
  requirements: Requirement[],
) {
  const existing = assignment(config.sql, card.id);
  if (review) {
    const effective = effectiveAudience(graph, cardTarget(card.id), Date.now());
    const key = await config.askKey();
    if (
      review.confirmedPublic !== everyoneViews(effective) ||
      review.audience !== (await audienceKey(key, caller, card.roomId, effective.grants))
    )
      throw refuse();
    if (review.confirmedPublic) requirements.push(publicGrant(card.roomId));
    if (review.automatic) {
      const api = config.addressApi();
      if (
        !review.confirmedPublic ||
        !api ||
        review.proposal !== (await proposal(key, review.audience, review.automatic, api.accountId)) ||
        (existing && existing.host !== review.automatic)
      )
        throw refuse();
      if (!existing) {
        if (!remaining(config.sql) || store.getPluginKv(config.sql, CLAIM, review.automatic))
          throw new PluginError(
            "refused",
            "This automatic address or its slot is no longer available. Review the Site again.",
          );
        requirements.push(allocation);
      }
      return { host: review.automatic, account: api.accountId };
    }
  }
  // An alias is a destination too. Never silently keep serving after a review that omitted it.
  if (existing) throw refuse();
  return undefined;
}

// Shared read-only preflight. Activation repeats it in the head-switch transaction.
export function checkAddress(
  sql: SqlStorage,
  id: CardId,
  plan: { host: string; account: string } | undefined,
) {
  const current = assignment(sql, id);
  if (!plan) {
    if (current) throw refuse();
    return;
  }
  if (current) {
    if (current.host !== plan.host || current.account !== plan.account || current.state === "retiring")
      throw refuse();
    return current;
  }
  if (!remaining(sql) || store.getPluginKv(sql, CLAIM, plan.host))
    throw new PluginError(
      "refused",
      "Automatic address unavailable. Review capacity and choose another address.",
    );
}
export function reserveAddress(
  sql: SqlStorage,
  id: CardId,
  revision: string,
  plan: { host: string; account: string } | undefined,
) {
  const current = checkAddress(sql, id, plan);
  if (!plan) return;
  if (current) {
    saveAddress(sql, id, { ...current, desired: revision });
    return;
  }
  store.putPluginKv(sql, CLAIM, plan.host, encode(id));
  saveAddress(sql, id, {
    ...plan,
    tag: "kitshn-" + crypto.randomUUID(),
    state: "reserved",
    desired: revision,
  });
}

export async function managedContent(
  sql: SqlStorage,
  key: Key,
  account: string,
  host: string,
  path: string,
  proof: string,
): Promise<ContentAnswer> {
  const none = { kind: "none" } as const;
  if (!managedHost.test(host)) return none;
  const claim = store.getPluginKv(sql, CLAIM, host);
  if (!claim) return none;
  const id = JSON.parse(new TextDecoder().decode(claim)) as CardId;
  const a = assignment(sql, id);
  if (
    !a ||
    a.host !== host ||
    a.account !== account ||
    a.state !== "serving" ||
    proof !== (await routeProof(key, a))
  )
    return none;
  const row = store.getCard(sql, id);
  const card = row && toCard(row);
  const fresh = assignment(sql, id);
  if (
    !card ||
    !fresh ||
    fresh.tag !== a.tag ||
    fresh.state !== "serving" ||
    fresh.desired !== activeSiteRevision(sql, id) ||
    card.placeId !== PLACE_EDGE_ID ||
    workloadDriver(card) !== "site" ||
    siteFile(card) ||
    hasActiveFeatures(activeConfigOf(card))
  )
    return none;
  const result = cardContent(sql, card, path, { login: null, now: Date.now() });
  return result.kind === "objects" && result.public && result.revision === fresh.desired ? result : none;
}

export async function removeAddress(
  sql: SqlStorage,
  id: string,
  api: ReleaseAccount | null,
  askKey: AddressConfig["askKey"],
) {
  const a = assignment(sql, id);
  if (!a) return;
  if (!api) throw new Error("Site Worker cleanup needs the original account.");
  saveAddress(sql, id, { ...a, state: "retiring" });
  await retireAddress(api, a, async () => routeProof(await askKey(), a));
  if (assignment(sql, id)?.tag === a.tag) store.deletePluginKv(sql, KIND, id);
  // CLAIM survives purge. No later Card can take this browser origin.
}
