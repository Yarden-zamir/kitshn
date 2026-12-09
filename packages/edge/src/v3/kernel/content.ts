// Cutover: the R2 objects that answer a request on a host that is not the admin host. A `file` or `site` card owns its
// own hostname. The v2 pages and files of `pages.<zone>` and `files.<zone>` keep their addresses (K-1003), so no
// published link breaks at the cutover.
import {
  EVERYONE_MEMBER_ID,
  atLeast,
  cardTarget,
  compileAccess,
  effectiveAudience,
  everyoneViews,
  getLeaf,
  higherLevel,
  isFullGrant,
  principalOf,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type Verifier,
  workloadDriver,
  capabilityConfig,
} from "@kitshn/core";
import {
  LOGIN_PASSKEY_PATH,
  RESERVED_UPLOAD_PREFIX,
  UPLOADS_DIR,
  activeConfigOf,
  hasActiveFeatures,
  siteLogins,
  type ActiveConfig,
} from "@kitshn/core/active-site";
import { Option, Schema } from "effect";
import { isLibraryId, objectKey } from "./library.ts";
import * as store from "../db/store.ts";
import type { ContentAudiences, ContentLogin } from "../plugins/cf-access.ts";
import { FilesData, cardPrefix } from "../plugins/files.ts";
import { isRelativePath } from "@kitshn/core/paths";
import { machineMember } from "./connect.ts";
import { findLeaf, loadGraph } from "./graph.ts";
import { pauseModeOf } from "./op.ts";
import { appKey } from "../reconcile/plan.ts";
import { ACCESS_KIND } from "./kinds.ts";

export type ContentRequest =
  /** A hostname that a card can own, with the raw URL path. */
  | { readonly kind: "host"; readonly hostname: string; readonly pathname: string }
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
      readonly contentType: string | null;
      readonly fileName: string | null;
      readonly public: boolean;
    }
  /**
   * A card owns the address, but nobody may read it without a login. `passkeyLogin`: the caller's passkey login on the
   * Active Site's passkey path would open it (K-415).
   */
  | { readonly kind: "private"; readonly passkeyLogin?: boolean }
  /** No card owns the address. */
  | { readonly kind: "none" }
  /** The cards of the address are broken (two claim it, or a body does not decode); the reason goes to the log. */
  | { readonly kind: "broken"; readonly reason: string };

const NONE: ContentAnswer = { kind: "none" };

/**
 * K-110: the `meta` key of the last "Sign out everywhere", in milliseconds. The v2 Worker wrote the same key, so a v2
 * sign-out still holds after the import. A content login from before it counts as anonymous (K-1004).
 */
export const SIGNED_OUT_KEY = "signed_out_at";

/** K-110: the last "Sign out everywhere", in ms; 0 when there was none. */
export const signedOutAt = (sql: SqlStorage) => Number(store.getMeta(sql, SIGNED_OUT_KEY) ?? 0);

/** Who asks for content: the person that the Worker verified from an Access token, or null for an anonymous visitor. */
export interface ContentViewer {
  readonly login: ContentLogin | null;
  readonly now: number;
}

/**
 * A card that everyone views answers anyone, except in `lockdown`. A private card answers a person who holds it in full (no op list,
 * no Ask) while the Pause mode is off. A Wire that needs a passkey opens only to a login of the passkey app.
 */
function readable(sql: SqlStorage, cardId: string, viewer: ContentViewer): "public" | "private" | false {
  const graph = loadGraph(sql);
  const id = cardId as CardId;
  if (!graph.cards.has(id)) return false;
  const pauseMode = pauseModeOf(sql);
  const audience = effectiveAudience(graph, cardTarget(id), viewer.now);
  if (everyoneViews(audience) && pauseMode !== "lockdown") return "public";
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
  return holds ? "private" : false;
}

/**
 * Whether a signed-in caller without a passkey would read a private Active Site after a passkey login, through the
 * site's passkey login app (`siteLogins`).
 */
function passkeyLoginOpens(sql: SqlStorage, card: store.Card, viewer: ContentViewer): boolean {
  const { login } = viewer;
  if (login === null || login.passkey || workloadDriver(card) !== "site") return false;
  if (readable(sql, card.id, { ...viewer, login: { ...login, passkey: true } }) === false) return false;
  const graph = loadGraph(sql);
  const cardId = card.id as CardId;
  return (
    siteLogins(graph, cardId, compileAccess(graph, cardId, viewer.now, pauseModeOf(sql)), viewer.now)
      .passkey !== null
  );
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
  if (path.startsWith(UPLOADS_DIR) || path.startsWith(RESERVED_UPLOAD_PREFIX)) return [];
  const last = path.slice(path.lastIndexOf("/") + 1);
  return last.includes(".") ? [`${prefix}${path}`] : [`${prefix}${path}`, `${prefix}${path}/index.html`];
}

/** The `file` or `site` card that owns a hostname, null for none, or `broken` when several claim it. */
function cardOfHost(sql: SqlStorage, hostname: string): store.Card | null | { readonly broken: string } {
  const rows = sql
    .exec<{ id: string }>(
      `SELECT card_id AS id FROM card_capabilities WHERE capability = 'workload'
       AND json_extract(config, '$.driver') IN ('file', 'site') AND lower(json_extract(config, '$.hostname')) = ?`,
      hostname.toLowerCase(),
    )
    .toArray();
  if (rows.length > 1) return { broken: `several cards claim ${hostname}` };
  const [row] = rows;
  return row === undefined ? null : store.getCard(sql, row.id);
}

function hostContent(
  sql: SqlStorage,
  hostname: string,
  pathname: string,
  viewer: ContentViewer,
): ContentAnswer {
  const card = cardOfHost(sql, hostname);
  if (card === null) return NONE;
  if ("broken" in card) return { kind: "broken", reason: card.broken };
  const access = readable(sql, card.id, viewer);
  if (access === false) return { kind: "private", passkeyLogin: passkeyLoginOpens(sql, card, viewer) };
  const data = Option.getOrNull(Schema.decodeUnknownOption(FilesData)(capabilityConfig(card, "workload")));
  if (data === null)
    return { kind: "broken", reason: `the card ${card.id} has a workload that is no file data` };
  const prefix = cardPrefix(card.id as CardId);
  const objects = { contentType: null, public: access === "public" } as const;
  if (workloadDriver(card) === "site")
    return { kind: "objects", keys: siteKeys(prefix, pathname), fileName: null, ...objects };
  // A file card with no upload yet has nothing to serve.
  if (data.name === undefined) return { kind: "objects", keys: [], fileName: null, ...objects };
  return { kind: "objects", keys: [`${prefix}${data.name}`], fileName: data.name, ...objects };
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
  const hasLibrary =
    sql
      .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('library', 'library_addresses')")
      .toArray().length === 2;
  if (!hasLibrary) return NONE;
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
  const access = readable(sql, row.id, viewer);
  if (access === false) return { kind: "private" };
  const key = objectKey({ id: row.id, kind, fileName: row.file_name, slot: row.current_slot === 1 ? 1 : 0 });
  return {
    kind: "objects",
    keys: [key],
    contentType: kind === "page" ? "text/html; charset=utf-8" : row.content_type,
    fileName: kind === "file" ? row.file_name : null,
    public: access === "public",
  };
}

export function resolveContent(
  sql: SqlStorage,
  request: ContentRequest,
  viewer: ContentViewer,
): ContentAnswer {
  return request.kind === "host"
    ? hostContent(sql, request.hostname, request.pathname, viewer)
    : libraryContent(sql, request.kind, request.segment, viewer);
}

/**
 * The host of the domain of an Access app row of `cf_objects`, from its key: `<cardId>:<domain>` of the reconciler
 * (`appKey`), or `app:<cardId>:<domain>` of a v2 app that the importer adopted. A domain is a hostname with an optional
 * path. Null for a row of no card, such as `:sessions`. A card id holds no `:`.
 */
function appHost(kind: string, key: string): string | null {
  const rest = kind === ACCESS_KIND ? (key.startsWith("app:") ? key.slice("app:".length) : null) : key;
  if (rest === null) return null;
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  const domain = rest.slice(colon + 1);
  const slash = domain.indexOf("/");
  return (slash < 0 ? domain : domain.slice(0, slash)).toLowerCase();
}

/**
 * H1: the AUD tags of the Access apps whose tokens prove a visitor of a card host: only the apps whose domain is on
 * this very host, so a token of another host's app (or of the admin app) never replays here. `readable` then decides by
 * the proven email, and a passkey Wire counts only for a token of a `passkey` app. That is the passkey login app of this
 * very host's Active Site (`siteLogins`, K-415), the one app that never holds a plain policy, and only by its exact
 * key. An AUD that any other row also holds stays plain.
 */
export function accessAudiences(sql: SqlStorage, hostname: string): ContentAudiences {
  const host = hostname.toLowerCase();
  const rows = sql
    .exec<{ kind: string; key: string; aud: string }>(
      `SELECT kind, key, json_extract(applied, '$.aud') AS aud FROM cf_objects
       WHERE kind IN ('access_app', ?) AND json_type(applied, '$.aud') = 'text' AND json_extract(applied, '$.aud') != ''
       ORDER BY aud`,
      ACCESS_KIND,
    )
    .toArray()
    .filter((row) => appHost(row.kind, row.key) === host);
  const card = cardOfHost(sql, hostname);
  const site =
    card !== null &&
    !("broken" in card) &&
    workloadDriver(card) === "site" &&
    hasActiveFeatures(activeConfigOf(card))
      ? card
      : null;
  const passkeyKey = site === null ? null : appKey(site.id as CardId, `${host}${LOGIN_PASSKEY_PATH}`);
  const isPasskey = (row: { kind: string; key: string }) =>
    row.kind === "access_app" && row.key === passkeyKey;
  const login = new Set(rows.filter((row) => !isPasskey(row)).map((row) => row.aud));
  const passkey = new Set(rows.filter(isPasskey).map((row) => row.aud));
  return { login: [...login], passkey: [...passkey].filter((aud) => !login.has(aud)) };
}

/** Who calls an Active Site route, as `/_kitshn/me` shows it. An anonymous visitor is the `everyone` leaf. */
export interface SiteCaller {
  readonly signedIn: boolean;
  /** The identity of the leaf, else the leaf itself; null for an anonymous visitor. */
  readonly principalId: MemberId | null;
  readonly leafId: MemberId;
  readonly name: string | null;
  /** `identity` for a leaf inside an identity, else the verifier of the leaf (`everyone` when anonymous). */
  readonly kind: "identity" | Verifier;
  /** The set Members that hold the leaf. */
  readonly sets: readonly MemberId[];
  /** The highest full level on the site card, or null with none. */
  readonly level: Level | null;
  /** The login proved a passkey (K-1723), so an op button runs under passkey Wires too. */
  readonly passkey: boolean;
  /** The level that a passkey login would give this caller; `level` for an anonymous visitor or a passkey login. */
  readonly passkeyLevel: Level | null;
}

export type ActiveSiteAnswer =
  /** No `site` card owns the host, or it turns on no Active Site feature: the host serves as before. */
  | { readonly kind: "none" }
  | { readonly kind: "broken"; readonly reason: string }
  | {
      readonly kind: "site";
      readonly cardId: CardId;
      readonly config: ActiveConfig;
      /** K-1504: any Pause refuses every runtime write; reads keep working. */
      readonly paused: boolean;
      /** `everyone` holds `use` (not in Lockdown): hooks with no rate limit of their own get the default one. */
      readonly everyoneUses: boolean;
      /** The level of `everyone` on the site now (null in Lockdown or with no grant), so a public answer may be cached. */
      readonly everyoneLevel: Level | null;
      /** Which login apps the site has (`siteLogins`), so a refusal names the one to open. */
      readonly logins: { readonly plain: boolean; readonly passkey: boolean };
      readonly caller: SiteCaller;
    };

/**
 * The highest full level (no op list, no Ask) that the leaf, or `everyone`, holds on the card. A passkey Wire counts
 * only for a passkey login. `lockdown` drops the grants of `everyone`, as it drops every Bypass.
 */
export function siteLevel(
  graph: Graph,
  cardId: CardId,
  leafId: MemberId | null,
  passkey: boolean,
  lockdown: boolean,
  now: number,
): Level | null {
  let best: Level | null = null;
  for (const grant of effectiveAudience(graph, cardTarget(cardId), now).grants) {
    if (!isFullGrant(grant) || (grant.needsPasskey && !passkey)) continue;
    const everyone = grant.leafId === EVERYONE_MEMBER_ID;
    if (everyone ? lockdown : grant.leafId !== leafId) continue;
    best = best === null ? grant.level : higherLevel(best, grant.level);
  }
  return best;
}

/**
 * The Active Site of a host and who calls it. A login whose email has no person leaf counts as anonymous: Access
 * proved an email, but no Member stands behind it.
 */
export function resolveActiveSite(
  sql: SqlStorage,
  hostname: string,
  viewer: ContentViewer,
  /** The client id of an Access service token, which only an inbound webhook route takes (a token leaf or a machine). */
  service: string | null = null,
): ActiveSiteAnswer {
  const card = cardOfHost(sql, hostname);
  if (card !== null && "broken" in card) return { kind: "broken", reason: card.broken };
  if (card === null || workloadDriver(card) !== "site") return { kind: "none" };
  const config = activeConfigOf(card);
  if (!hasActiveFeatures(config)) return { kind: "none" };
  const graph = loadGraph(sql);
  const cardId = card.id as CardId;
  if (!graph.cards.has(cardId)) return { kind: "none" };
  const pauseMode = pauseModeOf(sql);
  const lockdown = pauseMode === "lockdown";
  const publicLevel = siteLevel(graph, cardId, null, false, lockdown, viewer.now);
  // Mirror `readable`: a Pause closes private sites (and Lockdown drops public Bypass too).
  const readClosed = pauseMode !== "off" && publicLevel === null;
  const { login } = viewer;
  const leafId =
    login !== null
      ? findLeaf(graph, "person", login.email.toLowerCase())
      : service !== null
        ? (findLeaf(graph, "token", service) ?? machineMember(graph, service))
        : null;
  const caller: SiteCaller =
    leafId === null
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
          const principal = principalOf(graph, leafId);
          const leaf = getLeaf(graph, leafId);
          const sets = [...graph.members.values()]
            .filter((member) => member.kind === "set" && graph.leavesOf.get(member.id)?.has(leafId) === true)
            .map((member) => member.id)
            .sort();
          return {
            signedIn: true,
            principalId: principal.id,
            leafId,
            name: principal.name,
            kind: principal.kind === "identity" ? "identity" : leaf.verifier,
            sets,
            level: readClosed
              ? null
              : siteLevel(graph, cardId, leafId, login?.passkey === true, lockdown, viewer.now),
            passkey: login?.passkey === true,
            passkeyLevel: readClosed ? null : siteLevel(graph, cardId, leafId, true, lockdown, viewer.now),
          };
        })();
  const everyoneUses = publicLevel !== null && atLeast(publicLevel, "use");
  const logins = siteLogins(graph, cardId, compileAccess(graph, cardId, viewer.now, pauseMode), viewer.now);
  return {
    kind: "site",
    cardId,
    config,
    paused: pauseMode !== "off",
    everyoneUses,
    everyoneLevel: readClosed ? null : publicLevel,
    logins: { plain: logins.plain !== null, passkey: logins.passkey !== null },
    caller,
  };
}
