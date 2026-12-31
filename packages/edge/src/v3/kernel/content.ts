import type { AccessPolicy } from "@kitshn/core";
import { createHmac, randomBytes } from "node:crypto";
import { decodeJwt } from "jose";
import { currentProjection } from "./external-projection.ts";
import type { MachineAccess } from "./machine-access.ts";
// Cutover: the R2 objects that answer a request on a host that is not the admin host. A `file` or `site` card owns its
// own hostname. The v2 pages and files of `pages.<zone>` and `files.<zone>` keep their addresses (K-1003), so no
// published link breaks at the cutover.
import {
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  atLeast,
  cardTarget,
  compileAccess,
  covers,
  effectiveAudience,
  higherLevel,
  isFullGrant,
  siteName,
  sitePerson,
  signedInLevel,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  workloadDriver,
  capabilityConfig,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import {
  LOGIN_PASSKEY_PATH,
  LOGIN_PATH,
  activeConfigOf,
  hasActiveFeatures,
  siteLogins,
} from "@kitshn/core/active-site";
import { Option, Schema } from "effect";
import type { OwnFiles } from "./site-meta.ts";
import { hasLibrary, isLibraryId, objectKey, singleFileKey } from "./library.ts";
import { ACCESS_HOST, HAS_AUDIENCE } from "../db/schema.ts";
import * as store from "../db/store.ts";
import type { ContentAudiences, ContentLogin } from "../plugins/cf-access.ts";
import type { ActiveSiteVisit, SiteCaller } from "../shared/site-router.ts";
import { viewOf } from "../shared/view-page.ts";
import { isEmptySite, revisionPrefix } from "./release-store.ts";
import { movedCopy } from "./site-retention.ts";
import { howToPublish } from "@kitshn/core/publish";
import { FilesData, cardPrefix, siteHostnames } from "../plugins/files.ts";
import {
  OLD_ASSET_MS,
  RESERVED_UPLOAD_PREFIX,
  UPLOADS_DIR,
  isHashedAsset,
  isRelativePath,
  validFallback,
} from "@kitshn/core/paths";
import { machineMember } from "./connect.ts";
import { findLeaf, loadGraph, reviewGraph } from "./graph.ts";
import { pauseModeOf } from "./op.ts";
import { appKey } from "../reconcile/plan.ts";
import { ACCESS_KIND } from "./kinds.ts";
import { isBlocked } from "./visitors.ts";
import { endAllConnections } from "../oauth/connections.ts";

export type ContentRequest =
  /** A hostname that a card can own, with the raw URL path. */
  | {
      readonly kind: "host";
      readonly hostname: string;
      readonly pathname: string;
      readonly recheckAudience?: boolean;
    }
  /** A v2 page or file: the first path segment of `pages.<zone>` or `files.<zone>`, an address name or an item id. */
  | { readonly kind: "page" | "file"; readonly segment: string };

export type ContentAnswer =
  /**
   * The first key that R2 has answers. `contentType` null: use the type that the upload stored. `public`: anyone may
   * read it, so a shared cache may keep it; a private answer must stay out of every shared cache.
   */
  | {
      readonly kind: "objects";
      readonly keys: readonly string[];
      readonly revision?: string;
      readonly fallbackKey?: string;
      readonly headersFile?: string;
      readonly redirectsFile?: string;
      /** The same script or style in the version before. It answers until `until` when no key of the live version does. */
      readonly before?: { readonly key: string; readonly until: number };
      readonly contentType: string | null;
      readonly fileName: string | null;
      readonly public: boolean;
      /** The websites that the view of its card loads from, or missing for a card that brings none (`framedView`). */
      readonly view?: readonly string[];
    }
  /**
   * A card owns the address, but nobody may read it without a login. `passkeyLogin`: the caller's passkey login on the
   * Site's passkey path would open it (K-415). `unprovenLogin`: the caller has that login, but no observation
   * of its Access app covers it. Another redirect would return the same login. `moves`: the Site goes to a machine, so
   * its passkey login is gone here and not there yet. Only a caller whom a passkey lets in hears of it. `closed`: a
   * Pause or a Lockdown closes it for everybody.
   */
  | {
      readonly kind: "private";
      readonly passkeyLogin?: boolean;
      readonly unprovenLogin?: boolean;
      readonly moves?: boolean;
      readonly closed?: boolean;
    }
  /** A card owns the address, and no file arrived yet. `how`: for a viewer who may publish to it. */
  | { readonly kind: "empty"; readonly public: boolean; readonly how: string | null }
  /** No card owns the address. */
  | { readonly kind: "none" }
  /** The cards of the address are broken (two claim it, or a body does not decode); the reason goes to the log. */
  | { readonly kind: "broken"; readonly reason: string };

const NONE = { kind: "none" } as const;

type HostSource =
  | { readonly key: string; readonly fileName: string; readonly view?: readonly string[] }
  | {
      readonly prefix: string;
      readonly view?: readonly string[];
      readonly revision?: string;
      readonly fallbackKey?: string;
      readonly headersFile?: string;
      readonly redirectsFile?: string;
      /** The version before, for a page that was open when the live one replaced it (`OLD_ASSET_MS`). */
      readonly before?: { readonly prefix: string; readonly until: number };
    };

type HostAnswer =
  | Exclude<ContentAnswer, { kind: "objects" }>
  | {
      readonly kind: "objects";
      readonly source: HostSource;
      readonly public: boolean;
      readonly until: number;
    };

/**
 * K-110: the `meta` key of the last "Sign out everywhere", in milliseconds. The v2 Worker wrote the same key, so a v2
 * sign-out still holds after the import. A content login from before it counts as anonymous (K-1004).
 */
export const SIGNED_OUT_KEY = "signed_out_at";

/** K-110: the last "Sign out everywhere", in ms; 0 when there was none. */
export const signedOutAt = (sql: SqlStorage) => Number(store.getMeta(sql, SIGNED_OUT_KEY) ?? 0);
/** Whether somebody signed out everywhere since a person did this. In the same second counts too, because logins do. */
export const signedOutSince = (sql: SqlStorage, at: number) =>
  Math.floor(at / 1000) * 1000 <= signedOutAt(sql);
/** Ends every login from before `now`, in whole seconds, as a login says when it began. The tokens of apps end too. */
export function signOutEverybody(sql: SqlStorage, now: number): void {
  store.putMeta(sql, SIGNED_OUT_KEY, String(Math.floor(now / 1000) * 1000));
  endAllConnections(sql, "signed out everywhere", now);
}

/** Who asks for content: the person that the Worker verified from an Access token, or null for an anonymous visitor. */
export interface ContentViewer {
  readonly login: ContentLogin | null;
  /** Without a person: the client id of the Access service token that the Worker verified (`serviceMember`). */
  readonly service?: string | null;
  readonly proofs?: MachineAccess | undefined;
  readonly now: number;
}

/**
 * The Member behind an Access service token on the address of a card: a machine, as its own daemon sends it
 * (`reachOf`). A `token` leaf counts only for an inbound webhook, and its client id never stands for a machine.
 */
function serviceMember(graph: Graph, clientId: string, webhook: boolean): MemberId | null {
  const token = findLeaf(graph, "token", clientId);
  if (token !== null) return webhook ? token : null;
  return machineMember(graph, clientId);
}

/**
 * A card that everyone views answers anyone, except in `lockdown`. A private card answers a person or a machine that holds it in full (no op list,
 * no Ask) while the Pause mode is off. A Wire that needs a passkey opens only to a login of the passkey app.
 */
function readable(sql: SqlStorage, cardId: string, viewer: ContentViewer): number | "private" | false {
  const projection = currentProjection(sql);
  const graph = projection?.facts ?? loadGraph(sql);
  const id = cardId as CardId;
  if (!graph.cards.has(id)) return false;
  const pauseMode = pauseModeOf(sql);
  const machine =
    viewer.login === null && viewer.service && pauseMode === "off"
      ? serviceMember(graph, viewer.service, false)
      : null;
  if (projection) {
    const access = projection.access(id, viewer.now, pauseMode);
    if (access.bypass)
      return (
        projection.compileOffline((g) => publicUntil(effectiveAudience(g, cardTarget(id), viewer.now))) ||
        false
      );
    if (machine !== null)
      return access.allow.some((entry) => entry.leafId === machine && !entry.needsPasskey)
        ? "private"
        : false;
    const { login } = viewer;
    if (
      !login ||
      pauseMode !== "off" ||
      login.issuedAt * 1000 < signedOutAt(sql) ||
      login.expiresAt * 1000 <= viewer.now
    )
      return false;
    return access.allow.some(
      (entry) =>
        entry.verifier === "person" &&
        entry.externalId === login.email.toLowerCase() &&
        (!entry.needsPasskey || login.passkey),
    ) ||
      (access.anyLogin && !blockedLogin(sql, graph, id, login))
      ? "private"
      : false;
  }
  const audience = effectiveAudience(graph, cardTarget(id), viewer.now);
  const until = publicUntil(audience);
  if (until && pauseMode !== "lockdown") return until;
  if (machine !== null)
    return audience.grants.some(
      (grant) => grant.leafId === machine && isFullGrant(grant) && !grant.needsPasskey,
    )
      ? "private"
      : false;
  const { login } = viewer;
  if (login === null || pauseMode !== "off") return false;
  if (login.issuedAt * 1000 < signedOutAt(sql)) return false;
  const email = login.email.toLowerCase();
  const holds = audience.grants.some(
    (grant) =>
      grant.verifier === "person" &&
      grant.externalId === email &&
      grant.ops === null &&
      grant.asks === null &&
      (!grant.needsPasskey || login.passkey),
  );
  return holds || (signedInLevel(graph, id, viewer.now) !== null && !blockedLogin(sql, graph, id, login))
    ? "private"
    : false;
}

const passkeyReads = (sql: SqlStorage, card: Card, viewer: ContentViewer): boolean =>
  viewer.login !== null &&
  !viewer.login.passkey &&
  workloadDriver(card) === "site" &&
  readable(sql, card.id, { ...viewer, login: { ...viewer.login, passkey: true } }) !== false;

/**
 * Whether a signed-in caller without a passkey would read a private Site after a passkey login, through the
 * site's passkey login app (`siteLogins`).
 */
function passkeyLoginOpens(sql: SqlStorage, card: Card, viewer: ContentViewer): boolean {
  if (!passkeyReads(sql, card, viewer)) return false;
  const projection = currentProjection(sql);
  const graph = projection?.facts ?? loadGraph(sql);
  return siteLoginApps(graph, projection, card.id as CardId, viewer.now, pauseModeOf(sql)).passkey;
}

/** Which logins of its own a Site has now (`siteLogins`), for the Worker and for the machine that runs it. */
export function siteLoginApps(
  graph: Graph,
  projection: ReturnType<typeof currentProjection>,
  cardId: CardId,
  now: number,
  mode: ReturnType<typeof pauseModeOf>,
) {
  const { plain, passkey } =
    projection?.siteLogins(cardId, now, mode) ??
    siteLogins(graph, cardId, compileAccess(graph, cardId, now, mode), now);
  return { plain: plain !== null, passkey: passkey !== null };
}

/**
 * Whether some Active Site asks this person to sign in. kitshn does not hear of such a login, so nobody knows whether a
 * device of theirs has one. Only combined approvals ask this.
 */
export function signsInToSites(sql: SqlStorage, member: MemberId, now: number): boolean {
  const projection = currentProjection(sql);
  if (!projection) return false;
  const mode = pauseModeOf(sql);
  const admits = (policy: AccessPolicy | null) =>
    policy !== null && (policy.anyLogin === true || policy.allow.some(({ leafId }) => leafId === member));
  return [...projection.facts.cards.values()].some((card) => {
    if (workloadDriver(card) !== "site" || !hasActiveFeatures(activeConfigOf(card))) return false;
    const access = projection.access(card.id, now, mode);
    const { plain, passkey } = projection.siteLogins(card.id, now, mode);
    return (!access.bypass && admits(access)) || admits(plain) || admits(passkey);
  });
}

/** The keys of a site path: the object itself, and `index.html` for a folder or a path without an extension. */
function siteKeys(prefix: string, pathname: string): string[] {
  let path: string;
  try {
    path = decodeURIComponent(pathname.slice(1));
  } catch {
    return [];
  }
  if (path === "" || path.endsWith("/")) path += "index.html";
  if (!isRelativePath(path)) return [];
  // Uploads have their own route with its rules and headers (`/_kitshn/uploads/<id>`); no static path reaches them.
  if (
    path === "_headers" ||
    path === "_redirects" ||
    path.startsWith(UPLOADS_DIR) ||
    path.startsWith(RESERVED_UPLOAD_PREFIX)
  )
    return [];
  const last = path.slice(path.lastIndexOf("/") + 1);
  return last.includes(".") ? [`${prefix}${path}`] : [`${prefix}${path}`, `${prefix}${path}/index.html`];
}

/**
 * The version that Cloudflare still shows of a Site that went to a machine, until its address goes there too, or null
 * for any other Site. Its data is there for reading, and the object of the Site takes no change.
 */
function leftVersion(sql: SqlStorage, card: Card): string | null {
  if (card.placeId === null || card.placeId === PLACE_EDGE_ID) return null;
  const copy = movedCopy(sql, card.id);
  const waits = `SELECT 1 FROM site_releases WHERE card_id=? AND state='routing' AND json_extract(plan,'$.retire.kind')='site'`;
  // A later release on the machine does not end the wait of the move for its address.
  return copy && sql.exec(waits, card.id).toArray().length > 0 ? (copy.shows ?? "") : null;
}

/**
 * The edge `file` or `site` card that owns a hostname, null for none, or `broken` when several claim it. Matches
 * `siteHostnames` of `files.ts` (`hostnames` wins when set, else `hostname`) and skips sites placed on a machine,
 * whose daemon serves them over the tunnel instead of R2 / SiteDO.
 */
function cardOfHost(sql: SqlStorage, hostname: string): Card | null | { readonly broken: string } {
  const host = hostname.toLowerCase();
  let match: Card | null = null;
  for (const card of (currentProjection(sql)?.facts ?? loadGraph(sql)).cards.values()) {
    const data = capabilityConfig(card, "workload");
    if (!data || (data.driver !== "site" && data.driver !== "file")) continue;
    const hosts = Array.isArray(data.hostnames)
      ? data.hostnames
      : data.hostnames == null
        ? [data.hostname]
        : [];
    if (!hosts.some((name) => typeof name === "string" && name.toLowerCase() === host)) continue;
    if (card.placeId !== null && card.placeId !== PLACE_EDGE_ID && leftVersion(sql, card) === null) continue;
    if (match) return { broken: "several cards claim " + hostname };
    match = card;
  }
  return match;
}

// K-417: the Worker already verified the signature. Confirm that the app still owns this AUD
// at the same instant as the Wire check. Normal host and login apps have indexed keys. Adopted
// apps and passkey proofs need the full classification, including ambiguous AUDs (K-415).
function currentAudience(sql: SqlStorage, card: Card, hostname: string, login: ContentLogin): boolean {
  const { aud } = decodeJwt(login.token);
  const tags = typeof aud === "string" ? [aud] : (aud ?? []);
  if (!login.passkey) {
    const apps = sql.exec<{ aud: string }>(
      "SELECT json_extract(applied, '$.aud') AS aud FROM cf_objects WHERE kind='access_app' AND key IN (?, ?)",
      appKey(card.id, hostname),
      appKey(card.id, hostname + LOGIN_PATH),
    );
    for (const app of apps) if (app.aud && tags.includes(app.aud)) return true;
  }
  const audiences = accessAudiences(sql, hostname);
  return (login.passkey ? audiences.passkey : audiences.login).some((tag) => tags.includes(tag));
}

/** Who may publish reads how. Anybody else only learns that no file is there. */
function howFor(sql: SqlStorage, card: Card, hostname: string, { login, now }: ContentViewer) {
  if (!login || login.issuedAt * 1000 < signedOutAt(sql) || login.expiresAt * 1000 <= now) return null;
  const graph = loadGraph(sql);
  const member = findLeaf(graph, "person", login.email.toLowerCase());
  // Also whoever needs several approvals, as on the card (`cardView`).
  return member && mayPublish(reviewGraph(graph), member, card.id, now)
    ? howToPublish(hostname, capabilityConfig(card, "workload"))
    : null;
}

/** Where R2 keeps the live files of a Site or file of the edge, or null while none arrived. It asks for no right. */
function sourceOf(sql: SqlStorage, card: Card): HostSource | { readonly broken: string } | null {
  const data = Option.getOrNull(Schema.decodeUnknownOption(FilesData)(capabilityConfig(card, "workload")));
  if (data === null) return { broken: `the card ${card.id} has a workload that is no file data` };
  const head =
    data.file === undefined
      ? sql
          .exec<{
            revision: string;
            headers: string | null;
            redirects: string | null;
            fallback: string | null;
            only: string | null;
            live_at: number | null;
            previous: string | null;
          }>(
            `SELECT h.revision, json_extract(r.plan,'$.only') AS only, json_extract(r.plan,'$.fallback') AS fallback, json_extract(r.plan,'$._headers') AS headers, json_extract(r.plan,'$._redirects') AS redirects, json_extract(r.plan,'$.liveAt') AS live_at, json_extract(r.plan,'$.previous') AS previous
  FROM (SELECT card_id, coalesce(?2, revision) AS revision FROM site_heads WHERE card_id=?1) h
  LEFT JOIN site_releases r ON h.revision=r.revision AND h.card_id=r.card_id`,
            card.id,
            leftVersion(sql, card),
          )
          .toArray()[0]
      : undefined;
  const revision = head?.revision || null;
  if (isEmptySite(sql, card.id)) return null;
  const prefix = revision === null ? cardPrefix(card.id as CardId) : revisionPrefix(card.id, revision);
  const view = viewOf(card);
  return head?.only
    ? { key: prefix + head.only, fileName: head.only, ...view }
    : data.file === undefined
      ? {
          prefix,
          ...view,
          ...(revision ? { revision } : {}),
          ...(head?.fallback && validFallback(head.fallback) ? { fallbackKey: prefix + head.fallback } : {}),
          ...(head?.headers ? { headersFile: head.headers } : {}),
          ...(head?.redirects ? { redirectsFile: head.redirects } : {}),
          // Also after its end, which the Worker checks. The public copy of the page would change once more otherwise.
          ...(head?.previous && head.live_at
            ? {
                before: {
                  prefix: revisionPrefix(card.id, head.previous),
                  until: head.live_at + OLD_ASSET_MS,
                },
              }
            : {}),
        }
      : { key: singleFileKey(sql, card.id, data.file), fileName: data.file, ...view };
}

function hostContent(
  sql: SqlStorage,
  hostname: string,
  viewer: ContentViewer,
  recheckAudience = false,
): HostAnswer {
  const card = cardOfHost(sql, hostname);
  if (card === null) return NONE;
  if ("broken" in card) return { kind: "broken", reason: card.broken };
  if (recheckAudience && viewer.login && !currentAudience(sql, card, hostname, viewer.login))
    viewer = { ...viewer, login: null };
  const signedIn = viewer.login?.passkey === true;
  viewer = observedViewer(sql, card, hostname, viewer);
  const access = readable(sql, card.id, viewer);
  if (access === false) {
    if (pauseModeOf(sql) !== "off") return { kind: "private", closed: true };
    const opens = passkeyLoginOpens(sql, card, viewer);
    if (signedIn && opens) return { kind: "private", unprovenLogin: true };
    const moves = !opens && leftVersion(sql, card) !== null && passkeyReads(sql, card, viewer);
    return { kind: "private", passkeyLogin: opens, ...(moves ? { moves } : {}) };
  }
  const source = sourceOf(sql, card);
  if (source === null)
    return { kind: "empty", public: access !== "private", how: howFor(sql, card, hostname, viewer) };
  if ("broken" in source) return { kind: "broken", reason: source.broken };
  return {
    kind: "objects",
    source,
    until: access === "private" ? 0 : access,
    public: typeof access === "number",
  };
}

/** Resolve authority once for the host. Only an anonymous, public answer can supply a reusable R2 location. */
export function resolvePublicHost(sql: SqlStorage, hostname: string, now: number) {
  const host = hostContent(sql, hostname, { login: null, now });
  if (host.kind !== "objects") return host;
  if (!host.public) return { kind: "private" } as const;
  const lifetime = Number.isFinite(host.until) ? { endsAt: host.until } : {};
  return "prefix" in host.source
    ? { kind: "public-site" as const, ...host.source, ...lifetime }
    : { kind: "public-file" as const, ...host.source, ...lifetime };
}

/** The anonymous answer still decides access. Only unconditional grants can carry it offline. */
export function publicPages(sql: SqlStorage, graph: Graph, now: number) {
  const pages = new Map<
    string,
    { card: string; answer: import("../public-page.ts").PublicAnswer; until: number }
  >();
  for (const card of graph.cards.values()) {
    if (card.placeId !== null && card.placeId !== PLACE_EDGE_ID) continue;
    const config = capabilityConfig(card, "workload");
    if ((config?.driver !== "site" && config?.driver !== "file") || hasActiveFeatures(activeConfigOf(card)))
      continue;
    const data = Option.getOrNull(Schema.decodeUnknownOption(FilesData)(capabilityConfig(card, "workload")));
    if (!data) continue;

    for (const name of siteHostnames(data)) {
      const host = name.toLowerCase();
      const answer = resolvePublicHost(sql, host, now);
      if (answer.kind === "public-site" || answer.kind === "public-file")
        pages.set(host, { card: card.id, answer, until: answer.endsAt ?? Infinity });
    }
  }
  return pages;
}

function publicUntil(audience: ReturnType<typeof effectiveAudience>) {
  return Math.max(
    0,
    ...audience.grants
      .filter((g) => g.leafId === EVERYONE_MEMBER_ID && isFullGrant(g))
      .map((g) => g.endsAt ?? Infinity),
  );
}

/** Both the Worker and the kernel use the same path exclusions, directory indexes and single-file routing. */
export function hostObjects(
  source: HostSource,
  pathname: string,
  isPublic: boolean,
): Extract<ContentAnswer, { kind: "objects" }> {
  const common = { kind: "objects", contentType: null, public: isPublic } as const;
  if ("key" in source) {
    const { key, ...rules } = source;
    return { ...rules, ...common, keys: [key] };
  }
  const { prefix, before, ...rules } = source;
  const old = before && siteKeys(before.prefix, pathname).find(isHashedAsset);
  return {
    ...rules,
    ...common,
    keys: siteKeys(prefix, pathname),
    ...(old ? { before: { key: old, until: before.until } } : {}),
    fileName: null,
  };
}

type LibraryRow = {
  id: string;
  kind: string;
  file_name: string | null;
  content_type: string;
  current_slot: number;
};

/** A v2 page or file, read from the v2 tables that the importer keeps. A store without them never had one. */
function libraryContent(
  sql: SqlStorage,
  kind: "page" | "file",
  segment: string,
  viewer: ContentViewer,
): ContentAnswer {
  if (!hasLibrary(sql)) return NONE;
  const id = isLibraryId(segment)
    ? segment
    : sql
        .exec<{ item_id: string }>(
          "SELECT item_id FROM library_addresses WHERE kind = ? AND name = ?",
          kind,
          segment,
        )
        .toArray()[0]?.item_id;
  if (id === undefined) return NONE;
  const [row] = sql
    .exec<LibraryRow>("SELECT id, kind, file_name, content_type, current_slot FROM library WHERE id = ?", id)
    .toArray();
  if (row === undefined || row.kind !== kind) return NONE;
  const projection = currentProjection(sql);
  const login = viewer.login;
  if (
    projection &&
    login?.passkey &&
    !projection
      .legacyLibraryAccess(row.id as CardId, viewer.now)
      .allow.some(
        (entry) =>
          entry.verifier === "person" && entry.externalId === login.email.toLowerCase() && entry.needsPasskey,
      )
  )
    viewer = { ...viewer, login: { ...login, passkey: false } };
  const access = readable(sql, row.id, viewer);
  if (access === false) return { kind: "private", ...(pauseModeOf(sql) === "off" ? {} : { closed: true }) };
  const { key, released } = libraryObject(sql, row);
  return {
    kind: "objects",
    keys: [key],
    contentType: released ? null : kind === "page" ? "text/html; charset=utf-8" : row.content_type,
    fileName: kind === "file" ? row.file_name : null,
    public: typeof access === "number",
  };
}

/** The object of an imported page or file. It keeps its address after its first version on the release path. */
function libraryObject(sql: SqlStorage, row: LibraryRow) {
  const [live] = sql
    .exec<{ revision: string; only: string | null }>(
      "SELECT revision, json_extract(plan,'$.only') AS only FROM site_releases WHERE card_id=? AND current=1",
      row.id,
    )
    .toArray();
  if (live?.only) return { key: revisionPrefix(row.id, live.revision) + live.only, released: true };
  const slot = row.current_slot === 1 ? 1 : 0;
  const kind = row.kind === "page" ? "page" : "file";
  return { key: objectKey({ id: row.id, kind, fileName: row.file_name, slot }), released: false };
}

/**
 * The files of a card that this kitshn hosts itself, or null. For its icon only, and only once the caller may see the card:
 * nothing here asks who may read the page.
 */
export function ownFiles(sql: SqlStorage, card: Card, pathname: string): OwnFiles | null {
  const none = () => [];
  if (hasLibrary(sql)) {
    const [row] = sql
      .exec<LibraryRow>(
        "SELECT id, kind, file_name, content_type, current_slot FROM library WHERE id = ?",
        card.id,
      )
      .toArray();
    if (row) return { page: [libraryObject(sql, row).key], at: none };
  }
  const driver = workloadDriver(card);
  if (driver !== "site") return null;
  if (card.placeId !== null && card.placeId !== PLACE_EDGE_ID) return null;
  const source = sourceOf(sql, card);
  if (source === null || "broken" in source) return null;
  if ("key" in source) return { page: [source.key], at: none };
  const { prefix, fallbackKey } = source;
  return {
    page: [...siteKeys(prefix, pathname), ...(fallbackKey ? [fallbackKey] : [])],
    at: (path) => siteKeys(prefix, path),
  };
}

export function resolveContent(
  sql: SqlStorage,
  request: ContentRequest,
  viewer: ContentViewer,
): ContentAnswer {
  if (request.kind !== "host") return libraryContent(sql, request.kind, request.segment, viewer);
  const host = hostContent(sql, request.hostname, viewer, request.recheckAudience);
  return host.kind === "objects" ? hostObjects(host.source, request.pathname, host.public) : host;
}

/**
 * H1: the AUD tags of the Access apps whose tokens prove a visitor of a card host: only the apps whose domain is on
 * this very host, so a token of another host's app (or of the admin app) never replays here. `readable` then decides by
 * the proven email, and a passkey Wire counts only for a token of a `passkey` app. That is the passkey login app of this
 * very host's Site (`siteLogins`, K-415), the one app that never holds a plain policy, and only by its exact
 * key. An AUD that any other row also holds stays plain.
 */
export function accessAudiences(sql: SqlStorage, hostname: string): ContentAudiences {
  const host = hostname.toLowerCase();
  const rows = sql
    .exec<{ kind: string; key: string; aud: string }>(
      `SELECT kind, key, json_extract(applied, '$.aud') AS aud FROM cf_objects
       WHERE ${HAS_AUDIENCE} AND (${ACCESS_HOST})=? ORDER BY aud`,
      host,
    )
    .toArray();
  if (!rows.length) return { login: [], passkey: [] };
  const card = cardOfHost(sql, hostname);
  const site = card !== null && !("broken" in card) && workloadDriver(card) === "site" ? card : null;
  const passkeyKey = site === null ? null : appKey(site.id as CardId, `${host}${LOGIN_PASSKEY_PATH}`);
  const isPasskey = (row: { kind: string; key: string }) =>
    row.kind === "access_app" && row.key === passkeyKey;
  const login = new Set(rows.filter((row) => !isPasskey(row)).map((row) => row.aud));
  const passkey = new Set(rows.filter(isPasskey).map((row) => row.aud));
  return { login: [...login], passkey: [...passkey].filter((aud) => !login.has(aud)) };
}

// The Worker verifies the JWT. On every use (including an open socket), bind that
// same token to a unique, reconciled app and an observed interval of independent MFA.
function observedViewer(sql: SqlStorage, card: Card, hostname: string, viewer: ContentViewer): ContentViewer {
  const { login, now, proofs } = viewer;
  if (!login || !store.identityEnabled(sql)) return viewer;
  if (login.issuedAt * 1000 < signedOutAt(sql) || login.expiresAt * 1000 <= now)
    return { ...viewer, login: null };
  if (!login.passkey) return viewer;
  const plain = { ...viewer, login: { ...login, passkey: false } };
  if (!proofs || workloadDriver(card) !== "site") return plain;
  const domain = hostname.toLowerCase() + LOGIN_PASSKEY_PATH;
  const [app] = sql
    .exec<{ id: string; aud: string; policies: string; keys: string }>(
      `SELECT
    json_extract(applied,'$.id') id,json_extract(applied,'$.aud') aud,
    json_extract(applied,'$.body.policies') policies,json_extract(desired,'$.policyKeys') keys
    FROM cf_objects a WHERE kind='access_app' AND key=? AND error IS NULL AND retry_at IS NULL
    AND json_extract(applied,'$.revoke')=0 AND json_extract(desired,'$.domain')=?
    AND json_extract(applied,'$.body.domain')=?
    AND NOT EXISTS (SELECT 1 FROM cf_objects b WHERE b.kind IN ('access_app',?) AND (b.kind!=a.kind OR b.key!=a.key)
      AND json_extract(b.applied,'$.aud')=json_extract(a.applied,'$.aud'))`,
      appKey(card.id, domain),
      domain,
      domain,
      ACCESS_KIND,
    )
    .toArray();
  if (!app?.aud || !app.id || !app.policies || !app.keys) return plain;
  try {
    const { aud } = decodeJwt(login.token);
    if (aud !== app.aud && !(Array.isArray(aud) && aud.length === 1 && aud[0] === app.aud)) return plain;
  } catch {
    return plain;
  }
  const interval = proofs.interval({ ...app, cardId: card.id, domain }, now, true);
  return interval && login.issuedAt > interval.after && login.issuedAt < interval.before ? viewer : plain;
}

export type ActiveSiteAnswer =
  /** No `site` card owns the host, or it turns on no Active Site feature: the host serves as before. */
  | { readonly kind: "none" }
  | { readonly kind: "broken"; readonly reason: string }
  /** The app goes back to an earlier time, so its data answers nobody for a moment. */
  | { readonly kind: "closed" }
  | ActiveSiteVisit;

/**
 * The highest level that the leaf, or `everyone`, holds on the card without an Ask. A passkey Wire counts only for a
 * passkey login. `lockdown` drops the grants of `everyone`, as it drops every Bypass.
 */
export function siteLevel(
  graph: Graph,
  cardId: CardId,
  leafId: MemberId | null,
  passkey: boolean,
  lockdown: boolean,
  now: number,
  /** A Wire with an op list counts only where it names this op. */
  op: string | null = null,
): Level | null {
  let best: Level | null = null;
  const target = cardTarget(cardId);
  for (const grant of effectiveAudience(graph, target, now).grants) {
    if (grant.asks !== null || !covers(grant, { ...target, level: grant.level, op }, passkey)) continue;
    const everyone = grant.leafId === EVERYONE_MEMBER_ID;
    if (everyone ? lockdown : grant.leafId !== leafId) continue;
    best = best === null ? grant.level : higherLevel(best, grant.level);
  }
  return best;
}

const VISITOR_KEY = "site_visitor_key";

/**
 * The principal of a login that no Member stands behind, on a site with a Wire to `Anyone who signs in`. Pages see it as the author of a
 * row, so it is a keyed hash: it names no email, nobody can test a guess, and it differs per site.
 */
function visitorPrincipal(sql: SqlStorage, cardId: CardId, email: string): MemberId {
  const key =
    store.getMeta(sql, VISITOR_KEY) ??
    store.putMetaIfAbsent(sql, VISITOR_KEY, randomBytes(32).toString("base64url"));
  const hash = createHmac("sha256", key)
    .update(JSON.stringify([cardId, email]))
    .digest("hex");
  return `visitor-${hash.slice(0, 40)}` as MemberId;
}

/** Whether this login is a visitor whom the owner blocked here. A Member never is: their Wires decide. */
const blockedLogin = (sql: SqlStorage, graph: Graph, cardId: CardId, { email }: ContentLogin): boolean =>
  findLeaf(graph, "person", email.toLowerCase()) === null &&
  isBlocked(sql, cardId, visitorPrincipal(sql, cardId, email.toLowerCase()));

/**
 * The Active Site of a host and who calls it. A login whose email has no person leaf counts as anonymous: Access
 * proved an email, but no Member stands behind it. A Wire to `Anyone who signs in` makes such a
 * login a visitor with the level of that Wire on this site only, and a Member who signs in holds at least that level.
 */
export function resolveActiveSite(
  sql: SqlStorage,
  hostname: string,
  viewer: ContentViewer,
  /** The request is for an inbound webhook, which a `token` leaf may call too (`serviceMember`). */
  webhook = false,
): ActiveSiteAnswer {
  const card = cardOfHost(sql, hostname);
  if (card !== null && "broken" in card) return { kind: "broken", reason: card.broken };
  if (card === null || workloadDriver(card) !== "site") return { kind: "none" };
  return siteVisit(sql, card, hostname, viewer, webhook);
}

/** What people hold on a Site now. Its page asks this, and so does kitshn when it presses a button again (`pressRun`). */
export function siteHolds(sql: SqlStorage, cardId: CardId, now: number) {
  const projection = currentProjection(sql);
  const graph = projection?.facts ?? loadGraph(sql);
  const pauseMode = pauseModeOf(sql);
  const lockdown = pauseMode === "lockdown";
  const level = (leaf: MemberId | null, passkey: boolean) =>
    projection
      ? projection.siteLevel(cardId, leaf, passkey, now, pauseMode)
      : siteLevel(graph, cardId, leaf, passkey, lockdown, now);
  const publicLevel = level(null, false);
  // Mirror `readable`: a Pause closes private sites (and Lockdown drops public Bypass too).
  const readClosed = pauseMode !== "off" && publicLevel === null;
  const open = (index: Graph) => signedInLevel(index, cardId, now);
  /** What each verified login holds here. A service token proves no person, so it gains nothing. */
  const signedIn = lockdown ? null : projection ? projection.compileOffline(open) : open(graph);
  const held = (leaf: MemberId, { login, passkey }: { login: boolean; passkey: boolean }) => {
    const own = level(leaf, passkey);
    if (readClosed) return null;
    if (signedIn === null || !login) return own;
    return own === null ? signedIn : higherLevel(own, signedIn);
  };
  return { projection, graph, pauseMode, publicLevel, readClosed, signedIn, held };
}

/** Who calls the Active Site of a card, wherever it runs. The caller proved the login for this host of the card. */
export function siteVisit(
  sql: SqlStorage,
  card: Card,
  hostname: string,
  viewer: ContentViewer,
  webhook = false,
): ActiveSiteAnswer {
  viewer = observedViewer(sql, card, hostname, viewer);
  const config = activeConfigOf(card);
  if (!hasActiveFeatures(config)) return { kind: "none" };
  const cardId = card.id as CardId;
  if (!(currentProjection(sql)?.facts ?? loadGraph(sql)).cards.has(cardId)) return { kind: "none" };
  const { projection, graph, pauseMode, publicLevel, readClosed, signedIn, held } = siteHolds(
    sql,
    cardId,
    viewer.now,
  );
  // Sign-out can race the Worker's shared auth lookup and token verification. Recheck at use as in readable().
  const login = viewer.login && viewer.login.issuedAt * 1000 < signedOutAt(sql) ? null : viewer.login;
  const leafId =
    login !== null
      ? findLeaf(graph, "person", login.email.toLowerCase())
      : viewer.login === null && viewer.service
        ? serviceMember(graph, viewer.service, webhook)
        : null;
  const visitor =
    signedIn !== null && login !== null && leafId === null
      ? visitorPrincipal(sql, cardId, login.email.toLowerCase())
      : null;
  // A blocked visitor keeps their ID and holds nothing, also not what everybody holds: every route asks for a level.
  const visitorLevel = readClosed || (visitor !== null && isBlocked(sql, cardId, visitor)) ? null : signedIn;
  const caller: SiteCaller =
    visitor !== null
      ? {
          signedIn: true,
          principalId: visitor,
          leafId: visitor,
          name: null,
          kind: "visitor",
          sets: [],
          level: visitorLevel,
          passkey: false,
          passkeyLevel: visitorLevel,
        }
      : leafId === null
        ? {
            signedIn: false,
            principalId: null,
            leafId: EVERYONE_MEMBER_ID,
            name: null,
            kind: "everyone",
            sets: [],
            level: readClosed ? null : publicLevel,
            passkey: false,
            passkeyLevel: readClosed ? null : publicLevel,
          }
        : (() => {
            return {
              ...sitePerson(
                graph,
                leafId,
                siteName(graph, projection?.everyWire ?? (() => graph), leafId, cardId, viewer.now),
              ),
              signedIn: true,
              leafId,
              level: held(leafId, { login: login !== null, passkey: login?.passkey === true }),
              passkey: login?.passkey === true,
              passkeyLevel: held(leafId, { login: login !== null, passkey: true }),
            };
          })();
  const everyoneUses = signedIn === "use" || (publicLevel !== null && atLeast(publicLevel, "use"));
  return {
    kind: "site",
    cardId,
    config,
    paused: pauseMode !== "off",
    everyoneUses,
    everyoneLevel: readClosed ? null : publicLevel,
    logins: siteLoginApps(graph, projection, cardId, viewer.now, pauseMode),
    caller,
  };
}

/** Whether a Member can publish to a card: outright, with a passkey, or after an approval. */
export const mayPublish = (graph: Graph, member: MemberId, cardId: CardId, now: number) =>
  evaluateRule(
    graph,
    {
      caller: member,
      passkey: true,
      requirements: [{ ...cardTarget(cardId), level: "control", op: "release.deploy" }],
    },
    now,
  ).verdict !== "refuse";
