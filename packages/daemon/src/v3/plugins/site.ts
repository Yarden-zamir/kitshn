// The `site` machine plugin: a `site` workload on a machine (docs/v3/architecture.md section 1.2). `release.bundle`
// streams a tar.gz of the files over a Session (`site.deploy_bundle`), which becomes a release folder
// (`$DATA/sites/<cardId>/releases/<tag>`), and the `current` symlink swaps to it in one rename, so a reader never sees
// half a release. The site serves `current` on a Unix socket with Bun: an index page for a folder (`index.html`, else
// a listing with `autoindex`), `spa` answers `index.html` for an unknown path, and every answer carries safe headers.
// Kept releases make `site.rollback` a swap of the link. A site with the `data` capability also answers `/_kitshn/*`
// from its `site.db` (`site-active.ts`); a site without it opens no SQLite file.
import { createHash } from "node:crypto";
import { type CardId, storageText, jobSpecHash, RELEASE_TAG, canonicalJson } from "@kitshn/core/client";
import { Schema } from "effect";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  ACTIVE_PREFIX,
  SiteSpaSchema,
  RowShapeSchema,
  SLUG_PATTERN,
  MAX_COLLECTIONS,
  rowShapes,
  releaseHeaders,
  siteIndexes,
  INBOUND_ROUTE,
  visitorsReachKitshn,
  SITE_FILE_MD5,
  type ShapeChange,
} from "@kitshn/core/active-site";
import { MACHINE_CALLS } from "@kitshn/edge/site-machine";
import { OLD_ASSET_MS, isHashedAsset, siteFallback, siteNavigation, type SiteSpa } from "@kitshn/core/paths";
import type { BackupHook } from "../backup.ts";
import type { ExitStatus, MachinePlugin, SessionIo } from "../plugin.ts";
import type { DeployReport, Exposure } from "../protocol.ts";
import { errorText } from "../run.ts";
import { Hostname, cardOf, decode, readEach, readJson, writeJson } from "./common.ts";
import { SiteRollbackInput as RollbackInput } from "../driver-contracts.ts";
import { newReleaseTag } from "./compose-release.ts";
import { atKitshn, readerLoginRoute } from "@kitshn/edge/site-router";
import { unpackBundle } from "@kitshn/core/bundle";
import { forVisitor, pages } from "@kitshn/edge/visitor-page";
import { snapshotDigest, type MovingData } from "@kitshn/edge/site-data";
import { BEAM_CLOSE_WAIT_MS, BEAM_IDLE_TIMEOUT_MS, receive } from "./beam.ts";
import { receiveBundle } from "./compose.ts";
import { readFileSync } from "node:fs";
import type { JWTVerifyGetKey } from "jose";
import type { AccessTable, GrantTable } from "../grants.ts";
import {
  MachineSiteBackend,
  activeConfigOfGrants,
  hasDatabase,
  toDisk,
  serveActive,
  siteDataOf,
  uploadPath,
  upgradeOf,
  visitOf,
  visitorRequest,
  type SiteEvents,
  type SiteSocket,
} from "./site-active.ts";
import { siteAway, siteWaits, type SiteCalls } from "../site-calls.ts";
import { escapeHtml } from "@kitshn/core/publish";

/** How many releases a site keeps, the current one included, for `site.rollback`. */
export const SITE_KEEP_RELEASES = 3;

/** Headers of every answer of a machine site, unless its recipe sets them itself. */
const DEFAULT_HEADERS: Readonly<Record<string, string>> = {
  // Without it Cloudflare keeps a file for hours, past a release, the end of an old script and a lost access.
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "SAMEORIGIN",
};

/** Headers that a site config may not set: they change the transport or the cookies of the visitor. */
const REFUSED_HEADERS = new Set([
  "set-cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "host",
  "content-encoding",
]);

const HeaderName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/));

/** The input of `site.deploy_bundle` that `release.bundle` passes on (it adds `hostnames`). */
const ReleaseIdentity = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(RELEASE_TAG)),
  artifactDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  manifestDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
type StagedSite = typeof ReleaseIdentity.Type & {
  activated?: boolean;
  previous: string | null;
  record: SiteRecord;
};

async function artifactOf(folder: string) {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const absolute = join(entry.parentPath, entry.name);
      const path = absolute
        .slice(folder.length + 1)
        .split(sep)
        .join("/");
      if (path.split("/").some((part) => part.startsWith(".")))
        throw new Error("A Site release contains a hidden file.");
      return { path, sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex") };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return jobSpecHash(files);
}

/** Without `digest`: only the files, while the Site still works at Cloudflare. */
const TakeInput = Schema.Struct({
  revision: ReleaseIdentity.fields.revision,
  digest: Schema.optionalKey(ReleaseIdentity.fields.artifactDigest),
});
/** One call for the files answers after so long at most, and they go on coming. */
const TAKE_STEP_MS = 20_000;
/** An approval holds for a day, so an older copy belongs to a move that ended. */
const OLD_COPY_MS = 24 * 60 * 60 * 1000;

export const SiteBundleInput = Schema.Struct({
  hostnames: Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  /** The folder of the bundle that the site serves; the root by default. */
  root: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  /** Answer `index.html` of the root for a path that names no file (a single-page app). */
  spa: Schema.optionalKey(SiteSpaSchema),
  /** List a folder that has no `index.html`. */
  autoindex: Schema.optionalKey(Schema.Boolean),
  /** Headers of every answer, besides the safe ones; transport and cookie headers are refused. */
  headers: Schema.optionalKey(Schema.Record(HeaderName, Schema.String.check(Schema.isMaxLength(1024)))),
  commit: Schema.optionalKey(Schema.String),
  release: Schema.optionalKey(ReleaseIdentity),
  previous: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isPattern(RELEASE_TAG)))),
});
export type SiteBundleInput = typeof SiteBundleInput.Type;

/** What a site keeps beside its releases: how it serves them. */
export interface SiteRecord {
  readonly cardId: CardId;
  readonly hostnames: readonly string[];
  readonly root: string;
  readonly spa: SiteSpa;
  readonly autoindex: boolean;
  readonly headers: Readonly<Record<string, string>>;
}

export const siteFolderOf = (data: string, cardId: CardId) => join(data, "sites", cardId);
const releasesOf = (data: string, cardId: CardId) => join(siteFolderOf(data, cardId), "releases");
const currentOf = (data: string, cardId: CardId) => join(siteFolderOf(data, cardId), "current");
const beforeOf = (data: string, cardId: CardId) => join(siteFolderOf(data, cardId), "before");
const recordOf = (data: string, cardId: CardId) => join(siteFolderOf(data, cardId), "site.json");
export const siteSocketOf = (data: string, cardId: CardId) => join(siteFolderOf(data, cardId), "site.sock");

/** Whether `path` is `base` or below it; both are real paths. */
const within = (base: string, path: string) => path === base || path.startsWith(base + sep);

/** The release that `current` points at, or null. */
export function currentRelease(data: string, cardId: CardId): string | null {
  try {
    return readlinkSync(currentOf(data, cardId)).split(sep).at(-1) ?? null;
  } catch {
    return null;
  }
}

/** The releases of a site, newest first (a tag starts with its UTC time). */
export function siteReleases(data: string, cardId: CardId): string[] {
  const folder = releasesOf(data, cardId);
  return existsSync(folder) ? readdirSync(folder).sort().reverse() : [];
}

/** The release that `current` replaced, and until when an open page still gets its scripts and styles; or null. */
export function releaseBefore(data: string, cardId: CardId) {
  try {
    const link = beforeOf(data, cardId);
    const release = readlinkSync(link).split(sep).at(-1);
    return release ? { release, until: lstatSync(link).mtimeMs + OLD_ASSET_MS } : null;
  } catch {
    return null;
  }
}

function point(link: string, release: string): void {
  const next = `${link}.next`;
  rmSync(next, { force: true });
  symlinkSync(join("releases", release), next);
  renameSync(next, link);
}

/**
 * Points `current` at `release` in one rename, so a reader sees the old release or the new one, never neither. The
 * link `before` keeps the release that this replaces, and its own time says when.
 */
export function swapCurrent(data: string, cardId: CardId, release: string): void {
  const current = currentRelease(data, cardId);
  if (current !== null && current !== release) point(beforeOf(data, cardId), current);
  point(currentOf(data, cardId), release);
}

/** The path of the file that answers `pathname`, or null. Nothing outside the release folder answers. */
export function resolveSitePath(
  root: string,
  pathname: string,
  options: Pick<SiteRecord, "spa" | "autoindex">,
): { readonly file: string } | { readonly listing: string } | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const base = realpathSync(root);
  const target = resolve(base, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  if (target !== base && !target.startsWith(base + sep)) return null;
  const inside = (path: string) => {
    try {
      const real = realpathSync(path);
      return real === base || real.startsWith(base + sep) ? real : null;
    } catch {
      return null;
    }
  };
  const found = inside(target);
  if (found !== null) {
    const stat = statSync(found);
    if (stat.isFile()) return { file: found };
    if (stat.isDirectory()) {
      const index = inside(join(found, "index.html"));
      if (index !== null && statSync(index).isFile()) return { file: index };
      if (options.autoindex) return { listing: found };
    }
  }
  const fallback = siteFallback(options.spa);
  if (fallback) {
    const index = inside(join(base, fallback));
    if (index !== null && statSync(index).isFile()) return { file: index };
  }
  return null;
}

function listingPage(folder: string, pathname: string): string {
  const entries = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
    .sort();
  const base = pathname.endsWith("/") ? pathname : `${pathname}/`;
  const items = entries
    .map((name) => `<li><a href="${escapeHtml(base + encodeURI(name))}">${escapeHtml(name)}</a></li>`)
    .join("");
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(base)}</title><h1>${escapeHtml(base)}</h1><ul>${items}</ul>`;
}

/** The file of a release that answers `pathname`. The root resolves inside the release, whatever links the disk holds. */
function releaseFile(record: SiteRecord, release: string, pathname: string, spa: SiteSpa) {
  const root = join(release, record.root);
  return existsSync(root) && within(realpathSync(release), realpathSync(root))
    ? resolveSitePath(root, pathname, { ...record, spa })
    : null;
}

/** The path names the release. Size and time also change when somebody edits the file on the machine. */
function etagOfFile(path: string): string {
  const { size, mtimeMs } = statSync(path);
  return `"${createHash("sha256").update(`${path}\n${size}\n${mtimeMs}`).digest("hex").slice(0, 32)}"`;
}

/** Cloudflare makes a tag weak when it compresses the file, so a weak tag counts too. */
const tagMatches = (condition: string | null, etag: string) =>
  condition?.split(",").some((tag) => [etag, "*"].includes(tag.trim().replace(/^W\//, ""))) ?? false;

/** Answers one request of a site from its current release, or a hashed script or style from the one `before` it. */
export function serveSite(
  record: SiteRecord,
  current: string,
  request: Request,
  before: () => { readonly record: SiteRecord; readonly folder: string } | null = () => null,
): Response {
  const headers = new Headers(DEFAULT_HEADERS);
  // One by one: a recipe can write a name in capital letters, and then two values would become one list.
  for (const [name, value] of Object.entries(record.headers)) headers.set(name, value);
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("A site answers GET and HEAD.", { status: 405, headers });
  const url = new URL(request.url);
  if (url.pathname.startsWith(ACTIVE_PREFIX))
    return new Response("This site turns on no Active Site features.", { status: 404, headers });
  let found = releaseFile(record, current, url.pathname, siteNavigation(request) ? record.spa : false);
  if (found === null && isHashedAsset(url.pathname)) {
    const old = before();
    const file = old && releaseFile(old.record, old.folder, url.pathname, false);
    // A folder with the name of a script answers with its page or its listing. That is no script.
    if (file && "file" in file && isHashedAsset(file.file)) found = file;
  }
  if (found === null)
    return forVisitor(
      request,
      new Response("Not found.", { status: 404, headers }),
      pages.missing(url.pathname !== "/"),
    );
  if ("listing" in found) {
    headers.set("content-type", "text/html; charset=utf-8");
    return new Response(request.method === "HEAD" ? null : listingPage(found.listing, url.pathname), {
      headers,
    });
  }
  const file = Bun.file(found.file);
  headers.set("content-type", file.type || "application/octet-stream");
  const etag = etagOfFile(found.file);
  headers.set("etag", etag);
  if (tagMatches(request.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : file, { headers });
}

export interface SitePluginOptions {
  readonly data: string;
  /** The grant table: who reaches each site, and the Active Site of a site with `data`. */
  readonly grants: GrantTable;
  readonly access: AccessTable;
  /** The signing keys of Access; tests pass their own. */
  readonly keys?: (teamDomain: string) => JWTVerifyGetKey;
  /** What kitshn answers for these Sites. Missing: only their own data answers. */
  readonly calls?: SiteCalls;
  /** The way of new rows and files to their handlers. */
  readonly events?: SiteEvents;
  readonly log?: (text: string) => void;
  /** A deploy or a rollback changed what a site serves, so the host reads its exposures again. */
  readonly onChanged?: () => void;
}

export interface SitePlugin extends MachinePlugin {
  /** Sends the events that wait. The daemon calls it every minute, so also after a restart or without kitshn. */
  drain(): void;
  /** Where the bytes of an upload of a Site on this machine are, or null when no Site here has it. */
  uploadFile(cardId: CardId, uploadId: string): string | null;
}

/** Refuses a header that changes the transport or the cookies of a visitor. */
function checkHeaders(headers: Readonly<Record<string, string>>): void {
  for (const name of Object.keys(headers))
    if (REFUSED_HEADERS.has(name.toLowerCase())) throw new Error(`a site may not set the header ${name}.`);
}

export function sitePlugin({
  data,
  grants,
  access,
  keys,
  calls,
  events,
  log = () => {},
  onChanged = () => {},
}: SitePluginOptions): SitePlugin {
  const servers = new Map<
    CardId,
    ReturnType<typeof Bun.serve<{ readonly viewer: SiteSocket["data"]["viewer"] }>>
  >();
  /** The open `site.db` of each site with `data`, opened at its first `/_kitshn/*` request. */
  const backends = new Map<CardId, MachineSiteBackend>();
  // A preflight of a new static Site must not create an empty database or backup.
  const pendingFile = (cardId: CardId) => join(siteFolderOf(data, cardId), "pending-shapes.json");
  const pendingEmpty = (cardId: CardId) => readJson<ShapeChange | null>(pendingFile(cardId), null);
  function settle(cardId: CardId, backend: MachineSiteBackend, refreshIndexes = true) {
    const pending = backend.data.pendingShapes;
    const latest = activeConfigOfGrants(grants, cardId);
    if (refreshIndexes && latest && !backend.data.syncIndexes(siteIndexes(latest)))
      log("Site compound indexes unavailable");
    if (!pending) return;
    if (latest && pending.policyRevision !== undefined && grants.policyRevision > pending.policyRevision)
      backend.data.settleShapes(pending, rowShapes(latest), grants.policyIssuedAt);
  }
  /** `<revision>` in it is the whole data that a move brought, exactly as it goes live. */
  const incomingOf = (cardId: CardId) => join(siteFolderOf(data, cardId), "incoming");
  /** The work of the moves: files that came already, and one folder for each try. Nothing of it goes live as it is. */
  const movingOf = (cardId: CardId) => join(siteFolderOf(data, cardId), "moving");
  const waits = (cardId: CardId, revision: string | null) =>
    existsSync(join(incomingOf(cardId), revision ?? "none", "site.db"));
  /** The data of a Site. What came with its move counts from the moment that kitshn says that the Site is here. */
  const dataOf = (cardId: CardId) => {
    const folder = siteDataOf(siteFolderOf(data, cardId));
    const incoming = incomingOf(cardId);
    if (grants.get(cardId) === null || !existsSync(incoming)) return folder;
    const current = currentRelease(data, cardId);
    // What other moves left goes first. So a crash at any point leaves nothing that could be taken for the data later.
    for (const each of readdirSync(incoming))
      if (each !== current) rmSync(join(incoming, each), { recursive: true, force: true });
    if (waits(cardId, current)) {
      rmSync(folder, { recursive: true, force: true });
      renameSync(join(incoming, current!), folder);
    }
    return folder;
  };
  /** Work on the disk that no call waits for. The next one tries it again. */
  const orLog = (cardId: CardId, work: () => unknown) => {
    try {
      work();
      return true;
    } catch (error) {
      log(`the data of the site ${cardId} is not in its place yet: ${errorText(error)}`);
      return false;
    }
  };
  const inPlace = (cardId: CardId) => orLog(cardId, () => dataOf(cardId));
  /**
   * Shows another release. The data that came with the one of now waits under its name (`dataOf`), so it comes first. A
   * `move` brings its own data, which replaces what a move before it left.
   */
  function show(cardId: CardId, release: string, move = false) {
    dataOf(cardId);
    if (waits(cardId, currentRelease(data, cardId)) && !(move && waits(cardId, release)))
      throw new Error("The data of this Site is not in its place yet. Try again in a moment.");
    swapCurrent(data, cardId, release);
  }
  /** The releases whose files come now, and how many are left. */
  const taking = new Map<string, { left: number; readonly done: Promise<unknown> }>();
  /** The last try to take the data of each release, while it runs. An earlier one can still wait for an answer of then. */
  const newest = new Map<string, string>();
  /** Runs one try with a folder of its own, which goes at the end. */
  async function inWork<T>(cardId: CardId, revision: string, run: (work: string) => Promise<T>): Promise<T> {
    const work = join(movingOf(cardId), revision, `try-${crypto.randomUUID()}`);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    try {
      return await run(work);
    } finally {
      // The result counts also when this fails. `dropFailedMoves` tries it again.
      orLog(cardId, () => rmSync(work, { recursive: true, force: true }));
    }
  }
  /** Gets each file that did not come yet and compares it with the checksum at kitshn. Answers the data of now. */
  async function takeFiles(cardId: CardId, revision: string, work: string, left = (_files: number) => {}) {
    const came = join(movingOf(cardId), revision, "files");
    const moving = (await (await calls!.moving(cardId, revision)).json()) as MovingData | null;
    if (moving === null) throw new Error("The Site has more rows and keys than a move takes.");
    const files: string[] = [];
    for (const [index, upload] of moving.uploads.entries()) {
      left(moving.uploads.length - index);
      // The path holds the key of the stored file, so another file with the same ID has another one.
      const path = uploadPath(came, cardId, upload.r2Key);
      files.push(path);
      if (existsSync(path)) continue;
      const { body, headers } = await calls!.moving(cardId, revision, upload);
      const part = join(work, "part");
      await receive(part, body!, upload.sizeBytes, BEAM_IDLE_TIMEOUT_MS, BEAM_CLOSE_WAIT_MS);
      const md5 = new Bun.CryptoHasher("md5");
      for await (const chunk of Bun.file(part).stream()) md5.update(chunk);
      if (md5.digest("hex") !== headers.get(SITE_FILE_MD5))
        throw new Error("A file of the Site did not arrive whole.");
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      renameSync(part, path);
    }
    return { ...moving, files };
  }
  /** Gets the last rows too, and puts the data in its place when it is the same as at Cloudflare. */
  async function takeAll(cardId: CardId, revision: string, digest: string, work: string) {
    newest.set(revision, work);
    const { kv, rows, uploads, files } = await takeFiles(cardId, revision, work);
    // Only this folder goes live: the checked database and the files of this list.
    const whole = join(work, "whole");
    mkdirSync(whole, { mode: 0o700 });
    const copy = new MachineSiteBackend(join(work, "check"), cardId);
    try {
      const problem = copy.data.importSite({ version: 1, kv, rows }, Infinity);
      if (problem) throw new Error(problem.problem);
      for (const upload of uploads) copy.data.recordUpload(upload);
      if (snapshotDigest(copy.data.exportMove()!) !== digest)
        throw new Error("The copy of the Site on this machine is not the same.");
      // `close` leaves the end of its files to the garbage collector, so this database itself stays behind.
      copy.saveTo(join(whole, "site.db"));
    } finally {
      copy.close();
    }
    for (const [index, { r2Key }] of uploads.entries()) {
      const path = uploadPath(join(whole, "uploads"), cardId, r2Key);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      linkSync(files[index]!, path);
    }
    // Nothing waits from here on, so no other try comes between.
    if (newest.get(revision) !== work || grants.get(cardId) !== null)
      throw new Error("A newer try took the data of this Site.");
    const incoming = incomingOf(cardId);
    mkdirSync(incoming, { recursive: true, mode: 0o700 });
    rmSync(join(incoming, revision), { recursive: true, force: true });
    renameSync(whole, join(incoming, revision));
    // kitshn switches after this answer, so a power cut must not take the folder back.
    toDisk(incoming);
    return { digest };
  }
  const backendOf = (cardId: CardId) => {
    let backend = backends.get(cardId);
    if (backend === undefined) {
      backend = new MachineSiteBackend(dataOf(cardId), cardId, events);
      try {
        const pending = pendingEmpty(cardId);
        if (pending) {
          // Persist the guard before unlinking. Repeating the transfer on restart is safe.
          const problem = backend.data.prepareShapes(pending);
          if (problem) throw new Error(problem);
          rmSync(pendingFile(cardId), { force: true });
        }
        settle(cardId, backend);
      } catch (error) {
        backend.close();
        throw error;
      }
      backends.set(cardId, backend);
      viewersOf.set(cardId, viewers(cardId));
    }
    return backend;
  };
  /** What decides who sees the site and at which level. A new address or port of the card is none of it. */
  const viewers = (cardId: CardId) => {
    const { public: open, rows, activeSite } = grants.get(cardId) ?? {};
    return JSON.stringify([open, rows, activeSite]);
  };
  const viewersOf = new Map<CardId, string>();
  const closeBackend = (cardId: CardId) => {
    backends.get(cardId)?.close();
    backends.delete(cardId);
  };
  access.onChange((changed) => {
    for (const cardId of changed) backends.get(cardId)?.closeSockets();
  });
  // A grant change can revoke a viewer of a live socket, so its sockets close and the pages connect again, as the
  // Worker does on every change of the map. A site that lost its data closes its database; the file stays.
  grants.onChange((changed) => {
    for (const cardId of changed) {
      inPlace(cardId);
      const backend = backends.get(cardId);
      if (backend === undefined) continue;
      if (activeConfigOfGrants(grants, cardId) === null) closeBackend(cardId);
      else {
        settle(cardId, backend);
        if (viewersOf.get(cardId) !== viewers(cardId)) backend.closeSockets();
        viewersOf.set(cardId, viewers(cardId));
      }
    }
  });

  /** `/_kitshn/*` of a site with `data`, or null when the site has none. */
  async function active(
    cardId: CardId,
    request: Request,
    server: { upgrade(request: Request, options: { data: SiteSocket["data"] }): boolean },
  ): Promise<Response | undefined | null> {
    // Without a word from kitshn for two minutes this machine cannot know who still has access.
    if (!grants.authority()) return siteAway();
    const config = activeConfigOfGrants(grants, cardId);
    const visible = visitorRequest(request);
    if (config === null)
      // Whoever reaches a private Site here passed its login at the gate already.
      return grants.get(cardId)?.public
        ? null
        : readerLoginRoute(visible, new URL(visible.url), { reads: true, passkeyLogin: false }, null);
    // kitshn reads who calls. This machine neither checks the login nor its level for these.
    if (calls && visitorsReachKitshn(config) && (await atKitshn(visible)))
      return calls.answer(cardId, visible);
    const found = await visitOf(grants, access, cardId, config, visible, keys);
    if (found === null) return null;
    let backend: MachineSiteBackend | undefined;
    orLog(cardId, () => (backend = backendOf(cardId)));
    if (!backend) return siteWaits();
    if (backend.data.pendingShapes) settle(cardId, backend, false);
    const response = await serveActive(visible, found.visit, backend, found.login, calls).catch(
      (error: unknown) => {
        // Only a webhook asks kitshn in the middle of its call, and it wrote nothing yet.
        if (!new URL(visible.url).pathname.startsWith(ACTIVE_PREFIX + INBOUND_ROUTE)) throw error;
        log(`a webhook of ${cardId} did not reach kitshn: ${errorText(error)}`);
        return siteAway();
      },
    );
    const viewer = upgradeOf(response);
    if (viewer === undefined) return response;
    return server.upgrade(request, { data: { viewer } })
      ? undefined
      : new Response("Expected a WebSocket.", { status: 426 });
  }
  const metadata = (cardId: CardId, revision: string) =>
    join(siteFolderOf(data, cardId), "metadata", revision + ".json");
  const bundleRecord = (cardId: CardId, revision: string) =>
    join(siteFolderOf(data, cardId), "metadata", revision + ".bundle.json");
  const record = (cardId: CardId, current = currentRelease(data, cardId)) => {
    if (current !== null) {
      const receipt = readJson<StagedSite | null>(metadata(cardId, current), null);
      if (receipt !== null) return receipt.record;
      const bundle = readJson<SiteRecord | null>(bundleRecord(cardId, current), null);
      if (bundle) return bundle;
    }
    return readJson<SiteRecord | null>(recordOf(data, cardId), null);
  };
  const records = (onError?: (cardId: string, error: unknown) => void) =>
    readEach(join(data, "sites"), (cardId) => record(cardId as CardId), onError);

  /** Serves the site on its socket; a running server keeps going and reads the record on each request. */
  function serve(cardId: CardId): void {
    if (servers.has(cardId)) return;
    const socket = siteSocketOf(data, cardId);
    rmSync(socket, { force: true });
    servers.set(
      cardId,
      Bun.serve<{ readonly viewer: SiteSocket["data"]["viewer"] }>({
        unix: socket,
        async fetch(request, server) {
          if (new URL(request.url).pathname.startsWith(ACTIVE_PREFIX)) {
            const answer = await active(cardId, request, server);
            if (answer !== null) return answer;
          }
          const revision = currentRelease(data, cardId);
          const current = record(cardId, revision);
          if (current === null || revision === null)
            return forVisitor(
              request,
              new Response("This site has no release yet.", { status: 503 }),
              pages.empty(null),
            );
          const response = serveSite(current, join(releasesOf(data, cardId), revision), request, () => {
            const before = releaseBefore(data, cardId);
            const old = before && Date.now() < before.until ? record(cardId, before.release) : null;
            return old && { record: old, folder: join(releasesOf(data, cardId), before!.release) };
          });
          releaseHeaders(response.headers, revision);
          if (current.spa) response.headers.append("vary", "Accept, Sec-Fetch-Mode, Sec-Fetch-Dest");
          return response;
        },
        websocket: {
          maxPayloadLength: 4096,
          open: (ws) => {
            const backend = backends.get(cardId);
            if (backend) backend.opened(ws);
            else ws.close(1008, "access changed");
          },
          message: (ws, message) => backends.get(cardId)?.message(ws, message),
          close: (ws) => backends.get(cardId)?.closed(ws),
        },
      }),
    );
  }
  // Every site that has a release serves again after a daemon restart.
  const broken = (cardId: string, error: unknown) =>
    log(`cannot read the record of the site ${cardId}, so it does not start: ${errorText(error)}`);
  for (const each of records(broken)) if (currentRelease(data, each.cardId) !== null) serve(each.cardId);

  /** Keeps `SITE_KEEP_RELEASES` releases: the current one, the one before it and then the newest. */
  function prune(cardId: CardId): string[] {
    const current = currentRelease(data, cardId);
    const all = siteReleases(data, cardId);
    const first = [current, releaseBefore(data, cardId)?.release].filter((each) => all.includes(each!));
    const keep = [...new Set([...first, ...all])].slice(0, SITE_KEEP_RELEASES);
    const kept = all.filter((release) => keep.includes(release));
    for (const release of all)
      if (!kept.includes(release)) {
        rmSync(join(releasesOf(data, cardId), release), { recursive: true, force: true });
        rmSync(metadata(cardId, release), { force: true });
        rmSync(bundleRecord(cardId, release), { force: true });
      }
    return kept;
  }

  async function deploy(cardId: CardId, input: SiteBundleInput, io: SessionIo): Promise<ExitStatus> {
    const encoder = new TextEncoder();
    const say = (text: string) => io.write(encoder.encode(text), "stdout");
    const release = input.release?.revision ?? newReleaseTag(new Date(), input.commit ?? null);
    const folder = input.release
      ? join(siteFolderOf(data, cardId), "staging", crypto.randomUUID())
      : join(releasesOf(data, cardId), release);
    mkdirSync(folder, { recursive: true, mode: 0o755 });
    try {
      checkHeaders(input.headers ?? {});
      const archive = folder + ".tar.gz";
      try {
        const { bytes } = await receiveBundle(io.stdin, archive);
        await say(`kitshn: received the site of ${cardId} (${storageText(bytes)}).\n`);
        // A site is files only: no symlink, so no link in a release can point at another folder of the machine.
        await unpackBundle(archive, folder, undefined, { symlinks: false });
      } finally {
        rmSync(archive, { force: true });
      }
      const root = input.root ?? "";
      const rootPath = resolve(folder, root);
      if (rootPath !== folder && !rootPath.startsWith(folder + sep))
        throw new Error(`${root} leaves the bundle.`);
      if (!existsSync(rootPath) || !lstatSync(rootPath).isDirectory())
        throw new Error(`the bundle has no folder ${root || "."}.`);
      if (!within(realpathSync(folder), realpathSync(rootPath)))
        throw new Error(`${root} leaves the bundle.`);
      const previous = currentRelease(data, cardId);
      if (input.release && input.previous !== undefined && previous !== input.previous)
        throw new Error("The current Site changed before staging.");
      const prior = input.release ? record(cardId) : null;
      const settings = {
        cardId,
        hostnames: [...input.hostnames],
        root,
        spa: input.spa ?? prior?.spa ?? false,
        autoindex: input.autoindex ?? prior?.autoindex ?? false,
        headers: input.headers ?? prior?.headers ?? {},
      } satisfies SiteRecord;
      const fallback = siteFallback(settings.spa);
      if (fallback && !statSync(join(rootPath, fallback), { throwIfNoEntry: false })?.isFile())
        throw new Error("Missing navigation fallback " + fallback + ".");
      if (input.release) {
        if (input.root !== undefined || (await artifactOf(folder)) !== input.release.artifactDigest)
          throw new Error("Site files do not match the approved artifact.");
        const path = join(siteFolderOf(data, cardId), "staging", release);
        if (existsSync(path) || existsSync(join(releasesOf(data, cardId), release)))
          rmSync(folder, { recursive: true, force: true });
        else {
          writeJson(metadata(cardId, release), {
            ...input.release,
            previous,
            record: settings,
          } satisfies StagedSite);
          renameSync(folder, path);
        }
        await say("Site files verified. Activation is pending.\n");
        return { code: 0, signal: null };
      }
      writeJson(bundleRecord(cardId, release), settings);
      writeJson(recordOf(data, cardId), settings);
      show(cardId, release);
      serve(cardId);
      const kept = prune(cardId);
      onChanged();
      await say(`kitshn: ${cardId} serves release ${release}.\n`);
      const report: DeployReport = {
        releaseTag: release,
        previousReleaseTag: previous,
        commit: input.commit ?? null,
        imageDigest: null,
        strategy: "recreate",
        slot: null,
        retainedReleases: kept,
      };
      return { code: 0, signal: null, deploy: report };
    } catch (error) {
      if (input.release || currentRelease(data, cardId) !== release)
        rmSync(folder, { recursive: true, force: true });
      await say(`${errorText(error)}\n`);
      return { code: 1, signal: null };
    }
  }

  async function remove(cardId: CardId) {
    await servers.get(cardId)?.stop(true);
    servers.delete(cardId);
    closeBackend(cardId);
    rmSync(siteFolderOf(data, cardId), { recursive: true, force: true });
    onChanged();
  }
  /**
   * Removes what the moves left. A Site that is here took its data over (`dataOf`). What came for another one goes after a
   * day. Without a word from kitshn nobody knows where the Site is, so it stays.
   */
  function dropFailedMoves() {
    if (taking.size > 0 || !grants.authority()) return;
    const sites = join(data, "sites");
    for (const cardId of (existsSync(sites) ? readdirSync(sites) : []) as CardId[])
      orLog(cardId, () => {
        const folder = dataOf(cardId);
        const left = [incomingOf(cardId), movingOf(cardId)].filter((each) => existsSync(each));
        const times = left.flatMap((each) =>
          readdirSync(each).map((name) => statSync(join(each, name)).mtimeMs),
        );
        const here = grants.get(cardId) !== null;
        if (left.length === 0 || (!here && Math.max(0, ...times) > Date.now() - OLD_COPY_MS)) return;
        if (here || hasDatabase(folder))
          for (const each of left) rmSync(each, { recursive: true, force: true });
        else
          remove(cardId).catch((error: unknown) =>
            log(`the site ${cardId} was not removed: ${errorText(error)}`),
          );
      });
  }

  return {
    drain() {
      dropFailedMoves();
      for (const { cardId } of records())
        if (activeConfigOfGrants(grants, cardId) && inPlace(cardId) && hasDatabase(dataOf(cardId)))
          void backendOf(cardId).drain();
    },
    uploadFile(cardId, uploadId) {
      const folder = dataOf(cardId);
      const upload = hasDatabase(folder) ? backendOf(cardId).data.getUpload(uploadId) : null;
      return upload && uploadPath(join(folder, "uploads"), cardId, upload.r2Key);
    },
    name: "site",
    capability: { workload: ["site"] },
    version: "3.0.0",
    services: () =>
      records().flatMap((each) =>
        servers.has(each.cardId)
          ? [
              {
                cardId: each.cardId,
                service: { kind: "unix" as const, path: siteSocketOf(data, each.cardId) },
              },
            ]
          : [],
      ),
    exposures: (): Exposure[] =>
      records().flatMap((each) =>
        servers.has(each.cardId)
          ? each.hostnames.map((hostname) => ({
              kind: "tunnel" as const,
              cardId: each.cardId,
              hostname,
              service: { kind: "unix" as const, path: siteSocketOf(data, each.cardId) },
            }))
          : [],
      ),
    /**
     * The current release, and the `data` folder (`site.db` and `uploads/`) of a site that has one. Known limit: the
     * pass copies `site.db` after a WAL checkpoint while the site runs, so a write during the pass can be missing from
     * it, and a restore of the data takes effect when the daemon starts again (the open database keeps the old file).
     * Revisit when a restore must apply at once or a backup must hold the last write.
     */
    async backup(cardId): Promise<BackupHook | null> {
      const current = currentRelease(data, cardId);
      if (record(cardId) === null || current === null) return null;
      const dataFolder = dataOf(cardId);
      backends.get(cardId)?.checkpoint();
      return {
        paths: [
          { name: "site", folder: join(releasesOf(data, cardId), current) },
          ...(hasDatabase(dataFolder) ? [{ name: "data", folder: dataFolder }] : []),
        ],
      };
    },
    ops: {
      "site.deploy_bundle": {
        mode: "session",
        level: "control",
        async open(context, io) {
          const cardId = cardOf(context, "site.deploy_bundle");
          let input: SiteBundleInput;
          try {
            input = decode(SiteBundleInput, context.input);
          } catch (error) {
            await io.write(new TextEncoder().encode(`${errorText(error)}\n`), "stdout");
            return { code: 1, signal: null };
          }
          return deploy(cardId, input, io);
        },
      },
      "site.check_shapes": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "site.check_shapes");
          const shapes = Schema.Record(
            Schema.String.check(Schema.isPattern(SLUG_PATTERN)),
            RowShapeSchema,
          ).check(Schema.isMaxProperties(MAX_COLLECTIONS));
          const request = decode(
            Schema.Struct({
              siteId: Schema.String,
              before: shapes,
              after: shapes,
              policyRevision: Schema.Int,
              startedAt: Schema.Int,
              deadline: Schema.Int,
            }),
            context.input,
          );
          if (
            request.siteId !== cardId ||
            request.deadline <= request.startedAt ||
            request.policyRevision <= 0 ||
            grants.policyRevision > request.policyRevision
          )
            throw new Error("Invalid Site validation request.");
          const change = request;
          if (!hasDatabase(dataOf(cardId))) {
            const prior = pendingEmpty(cardId);
            if (
              prior &&
              prior.deadline > change.startedAt &&
              canonicalJson(prior.after) !== canonicalJson(change.before) &&
              canonicalJson(prior.after) !== canonicalJson(change.after)
            )
              return { problem: "Another row policy change is in progress." };
            writeJson(pendingFile(cardId), change);
            return { problem: null };
          }
          const existing = backends.has(cardId);
          try {
            return { problem: backendOf(cardId).data.prepareShapes(change) };
          } finally {
            if (!existing) closeBackend(cardId);
          }
        },
      },
      "site.data": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "site.data");
          if (activeConfigOfGrants(grants, cardId) === null) throw new Error("This Site keeps no data here.");
          const { call, args } = decode(
            Schema.Struct({ call: Schema.Literals(MACHINE_CALLS), args: Schema.Array(Schema.Unknown) }),
            context.input,
          );
          return (backendOf(cardId)[call] as (...args: readonly unknown[]) => Promise<unknown>)(...args);
        },
      },
      "site.take": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "site.take");
          const { revision, digest } = decode(TakeInput, context.input);
          if (digest === undefined) {
            let run = taking.get(revision);
            if (!run) {
              const files = inWork(cardId, revision, (work) =>
                takeFiles(cardId, revision, work, (left) => void (run!.left = left)),
              );
              run = { left: 1, done: files.finally(() => taking.delete(revision)) };
              taking.set(revision, run);
            }
            // Whoever deploys asks again until all files are here.
            const { done } = run;
            return {
              left: await Promise.race([done.then(() => 0), Bun.sleep(TAKE_STEP_MS).then(() => run.left)]),
            };
          }
          return inWork(cardId, revision, (work) =>
            takeAll(cardId, revision, digest, work).finally(() => {
              if (newest.get(revision) === work) newest.delete(revision);
            }),
          );
        },
      },
      "site.release_ready": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "site.release_ready");
          const identity = decode(ReleaseIdentity, context.input);
          const receipt = readJson<StagedSite | null>(metadata(cardId, identity.revision), null);
          if (
            !receipt ||
            receipt.artifactDigest !== identity.artifactDigest ||
            receipt.manifestDigest !== identity.manifestDigest ||
            receipt.previous !== currentRelease(data, cardId) ||
            !existsSync(join(siteFolderOf(data, cardId), "staging", identity.revision))
          )
            throw new Error("No matching staged Site release.");
          return { ready: identity.revision };
        },
      },
      "site.activate_release": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "site.activate_release");
          const identity = decode(ReleaseIdentity, context.input);
          const { revision } = identity;
          const receipt = readJson<StagedSite | null>(metadata(cardId, revision), null);
          if (
            !receipt ||
            receipt.artifactDigest !== identity.artifactDigest ||
            receipt.manifestDigest !== identity.manifestDigest
          )
            throw new Error("No matching Site release.");
          const current = currentRelease(data, cardId);
          if (current !== revision) {
            if (receipt.activated || current !== receipt.previous)
              throw new Error("The current Site changed before activation.");
            const path = join(siteFolderOf(data, cardId), "staging", revision);
            const target = join(releasesOf(data, cardId), revision);
            mkdirSync(releasesOf(data, cardId), { recursive: true });
            if (!existsSync(target)) renameSync(path, target);
            show(cardId, revision, true);
            serve(cardId);
          }
          if (!receipt.activated) writeJson(metadata(cardId, revision), { ...receipt, activated: true });
          serve(cardId);
          prune(cardId);
          onChanged();
          return { ...identity, socket: siteSocketOf(data, cardId) };
        },
      },
      "site.rollback": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "site.rollback");
          const { release } = decode(RollbackInput, context.input);
          const current = currentRelease(data, cardId);
          const others = siteReleases(data, cardId).filter((each) => each !== current);
          const target = release ?? others[0];
          if (target === undefined || !siteReleases(data, cardId).includes(target))
            throw new Error(`${cardId} keeps no release ${release ?? "before the current one"}.`);
          show(cardId, target);
          onChanged();
          log(`site ${cardId} rolled back to ${target}`);
          return { releaseTag: target, previousReleaseTag: current, releases: siteReleases(data, cardId) };
        },
      },
      "site.releases": {
        mode: "call",
        level: "view",
        async run(context) {
          const cardId = cardOf(context, "site.releases");
          // A release counts only with its data.
          try {
            dataOf(cardId);
          } catch (error) {
            throw new Error(`The data of this Site is not in its place yet. ${errorText(error)}`);
          }
          return {
            staging: true,
            current: currentRelease(data, cardId),
            releases: siteReleases(data, cardId),
            configDigest: await jobSpecHash(activeConfigOfGrants(grants, cardId)),
          };
        },
      },
      "site.remove": {
        mode: "call",
        level: "control",
        lowersAccess: true,
        async run(context) {
          const cardId = cardOf(context, "site.remove");
          await remove(cardId);
          return {};
        },
      },
    },
  };
}
