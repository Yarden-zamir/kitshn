// The executors of the drop choices: each checks its input, makes its card with `card.create`, then calls the ops of
// its plugin exactly as the CLI does (packages/kitshn/src/v3/cli.ts). A drop that fails after it made cards takes
// them back, so a retry makes no duplicate. `httpDropOps` talks to the Worker; tests pass fakes.
import { externalCapability, type CardId, type JsonObject, type RoomId } from "@kitshn/core/client";
import { SECRET_STORE, VALUE_STORE } from "../../viewers/stores.ts";
import { isRelativePath } from "@kitshn/core/paths";
import { contentType } from "../../../../kitshn/src/media.ts";
import { isHiddenName } from "../../../../kitshn/src/names.ts";
import {
  fetchWithAuthRedirect,
  headerJson,
  INPUT_HEADER,
  OpTransportError,
  opPath,
  pluginData,
  PluginOpRefused,
  type PluginOpName,
  type PluginOpResult,
} from "../../lib/op.ts";
import { callPluginOpWithPasskey } from "../../lib/op-passkey.ts";
import { tarGzip, type TarEntry } from "./tar.ts";
import type { DropInput, DropOps, DropResult, DroppedFile } from "./types.ts";

/** A site drop publishes at most this many files, one `files.publish` each; a bigger site needs `kitshn deploy`. */
export const MAX_SITE_FILES = 500;
/** The largest file that Workers static assets serve. */
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
/** The waits before each retry of an assets bucket that Cloudflare answered busy (`offline`). */
const ASSET_RETRY_MS = [500, 2000];

/** The text for people of a refusal or an Ask of a kernel op. */
const refusalOf = (result: { readonly askId: string } | { readonly error: { readonly message: string } }) =>
  "askId" in result
    ? "This waits for an approval. It runs once someone approves the Ask; drop again after that."
    : result.error.message;

/** A drop that failed after it made cards or a Folder, and could not take them back. */
export class DropFailed extends Error {
  readonly leftCardIds: readonly CardId[];
  readonly leftFolderId?: RoomId;
  constructor(message: string, leftCardIds: readonly CardId[], leftFolderId?: RoomId) {
    super(message);
    this.leftCardIds = leftCardIds;
    if (leftFolderId !== undefined) this.leftFolderId = leftFolderId;
  }
}

/** What one drop made so far, for `undoOnFailure`. */
interface Made {
  readonly cards: CardId[];
  folder: RoomId | null;
}

/**
 * Runs `work`. When it fails, the cards and the Folder that it made go again (best effort) and the error goes on; any
 * card or Folder that does not go is named in a `DropFailed`, so the dialog does not make it again.
 */
async function undoOnFailure(ops: DropOps, work: (made: Made) => Promise<DropResult>): Promise<DropResult> {
  const made: Made = { cards: [], folder: null };
  try {
    return await work(made);
  } catch (error) {
    const left: CardId[] = [];
    for (const cardId of made.cards.toReversed()) {
      const deleted = await ops.kernel("card.delete", { cardId }).catch(() => null);
      if (deleted?.ok !== true) left.push(cardId);
    }
    let leftFolder: RoomId | undefined;
    if (made.folder !== null && left.length === 0) {
      const deletedFolder = await ops.kernel("room.delete", { roomId: made.folder }).catch(() => null);
      if (deletedFolder?.ok !== true) leftFolder = made.folder;
    }
    if (left.length === 0 && leftFolder === undefined) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const items = leftFolder === undefined ? left : [...left, `folder ${leftFolder}`];
    throw new DropFailed(
      `${message} The drop could not take back ${items.join(", ")}: delete ${items.length === 1 ? "it" : "them"} on the map before you drop again.`,
      left,
      leftFolder,
    );
  }
}

/** `card.create` of a card named `name` with these capabilities, which the drop takes back when it fails later. */
async function createCard(
  ops: DropOps,
  made: Made,
  roomId: RoomId,
  name: string,
  placeId: CardId | null,
  capabilities: Readonly<Record<string, JsonObject>>,
): Promise<CardId> {
  const created = await ops.kernel("card.create", {
    name: name.slice(0, 120),
    roomId,
    placeId,
    capabilities,
  });
  if (!created.ok) throw new PluginOpRefused(refusalOf(created));
  made.cards.push(created.data.cardId);
  return created.data.cardId;
}

async function createFolder(ops: DropOps, made: Made, parentRoomId: RoomId, name: string): Promise<RoomId> {
  const created = await ops.kernel("room.create", { name, parentRoomId });
  if (!created.ok) throw new PluginOpRefused(refusalOf(created));
  made.folder = created.data.roomId;
  return created.data.roomId;
}

const call = async (ops: DropOps, name: PluginOpName, input: unknown, bytes: Blob | null = null) =>
  pluginData(await ops.plugin(name, input, bytes));

const needs = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`Pick ${what} first.`);
  return value;
};

/** The type of a file by its extension, so text gets `charset=utf-8`; the browser's guess only for one it lacks. */
const typeOf = (file: DroppedFile) => {
  const known = contentType(file.path);
  return known === "application/octet-stream" && file.file.type !== "" ? file.file.type : known;
};
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** The `name` of a `file` card: one object name of up to 200 characters (`FilesData` of the `files` plugin). */
const objectName = (path: string) => baseName(path).slice(0, 200);
/** The `hostnames` of a `cf-app` body or deploy: none at all, never an empty list (`DeployInput` takes 1 to 5). */
const hostnamesOf = (input: DropInput) => (input.hostname === null ? {} : { hostnames: [input.hostname] });

// ── files ──────────────────────────────────────────────────────────────────

/** One `file` card per file, each with its bytes (`files.publish` with no path). */
export async function deployFiles(
  files: readonly DroppedFile[],
  input: DropInput,
  ops: DropOps,
  folderName: string | null = null,
): Promise<DropResult> {
  if (files.length === 0) throw new Error("The drop has no files.");
  return undoOnFailure(ops, async (made) => {
    const roomId =
      folderName === null ? input.roomId : await createFolder(ops, made, input.roomId, folderName);
    for (const [index, file] of files.entries()) {
      ops.progress?.(`Uploading ${index + 1} of ${files.length}: ${file.path}`);
      const title = files.length === 1 ? input.title : file.path;
      const cardId = await createCard(ops, made, roomId, title, null, {
        workload: { driver: "file", hostname: input.hostname, name: objectName(file.path) },
      });
      await call(ops, "files.publish", { cardId, path: null, contentType: typeOf(file) }, file.file);
    }
    return folderName === null ? { cardIds: made.cards } : { cardIds: made.cards, folderId: roomId };
  });
}

export interface SitePage {
  readonly path: string;
  readonly data: Blob;
  readonly type: string;
}

/** The pages of a site, each at its path (`files.publish` of a `site` card). `index.html` is its front page. */
export async function deploySite(
  pages: readonly SitePage[],
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  if (pages.length === 0) throw new Error("The folder has no files to publish.");
  if (pages.length > MAX_SITE_FILES)
    throw new Error(`A site drop publishes at most ${MAX_SITE_FILES} files; run kitshn deploy for this one.`);
  const bad = pages.find((page) => !isRelativePath(page.path));
  if (bad !== undefined) throw new Error(`${JSON.stringify(bad.path)} cannot be a path of a site.`);
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, null, {
      workload: { driver: "site", hostname: input.hostname, name: input.title.slice(0, 200) },
    });
    for (const [index, page] of pages.entries()) {
      ops.progress?.(`Uploading ${index + 1} of ${pages.length}: ${page.path}`);
      await call(ops, "files.publish", { cardId, path: page.path, contentType: page.type }, page.data);
    }
    return { cardIds: [cardId] };
  });
}

/** The files under `root` (such as `dist/`) as site pages, at their paths below it. K-805: never a dot file. */
export const sitePages = (files: readonly DroppedFile[], root = ""): SitePage[] =>
  files
    .filter((file) => file.path.startsWith(root))
    .map((file) => ({ file, path: file.path.slice(root.length) }))
    .filter(({ path }) => !path.split("/").some(isHiddenName))
    .map(({ file, path }) => ({ path, data: file.file, type: typeOf(file) }));

// ── stores ─────────────────────────────────────────────────────────────────

export async function deployStore(
  entries: readonly (readonly [string, string])[],
  kind: typeof SECRET_STORE | typeof VALUE_STORE,
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  if (entries.length === 0) throw new Error("The drop has no KEY=VALUE lines.");
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, null, { values_meta: {} });
    const op = kind === SECRET_STORE ? "secrets.set" : "values.set";
    for (const [index, [key, value]] of entries.entries()) {
      ops.progress?.(`Setting ${index + 1} of ${entries.length}: ${key}`);
      await call(ops, op, { cardId, key, value, preview: false });
    }
    return { cardIds: [cardId] };
  });
}

// ── compose ────────────────────────────────────────────────────────────────

/**
 * A Compose app from source: the card on the chosen machine, the source bundle (`POST /op/bundle`), then
 * `deploy.compose_start`. The machine builds and starts it; the card shows the Job.
 */
export async function deployCompose(
  entries: readonly TarEntry[],
  file: string,
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  const hostname = needs(input.hostname, "a hostname");
  ops.progress?.("Packing the source");
  const bundle = await tarGzip(entries);
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, machineId, {
      workload: { driver: "compose" },
    });
    ops.progress?.(`Uploading the source (${Math.ceil(bundle.size / 1024)} KB)`);
    const bundleId = await ops.uploadBundle(cardId, bundle);
    ops.progress?.("Starting the build");
    await call(ops, "deploy.compose_start", {
      cardId,
      bundleId,
      file,
      hostnames: [hostname],
      port: input.port,
      environment: "production",
      recipeKey: "app",
      env: {},
      dump: null,
    });
    return { cardIds: [cardId] };
  });
}

// ── cf-app ─────────────────────────────────────────────────────────────────

/** A Worker of one module (`cf-app.deploy` with `module`). */
export async function deployWorker(moduleCode: string, input: DropInput, ops: DropOps): Promise<DropResult> {
  if (moduleCode.trim() === "") throw new Error("The Worker script is empty.");
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, null, {
      workload: { driver: "cf-worker", ...hostnamesOf(input) },
    });
    ops.progress?.("Deploying the Worker");
    await call(ops, "cf-app.deploy", { cardId, module: moduleCode, ...hostnamesOf(input) });
    return { cardIds: [cardId] };
  });
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let start = 0; start < bytes.length; start += 0x8000)
    text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(text);
}

const encodeBlob = async (blob: Blob) => base64(new Uint8Array(await blob.arrayBuffer()));

const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** K-805: the hash that Workers static assets key a file by, as `uploadAssets` of the CLI makes it. */
async function assetHash(encoded: string, path: string): Promise<string> {
  const dot = path.lastIndexOf(".");
  const extension = dot > path.lastIndexOf("/") ? path.slice(dot + 1).toLowerCase() : "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encoded + extension));
  return hex(digest).slice(0, 32);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isBusy = (result: PluginOpResult) => !result.ok && "error" in result && result.error.code === "offline";

/** One bucket through `cf-app.assets_upload`, again after a wait while Cloudflare answers busy. */
async function uploadBucket(ops: DropOps, input: unknown, body: Blob): Promise<PluginOpResult> {
  let result = await ops.plugin("cf-app.assets_upload", input, body);
  for (const wait of ASSET_RETRY_MS) {
    if (!isBusy(result)) break;
    await sleep(wait);
    result = await ops.plugin("cf-app.assets_upload", input, body);
  }
  return result;
}

/**
 * A static site as Workers static assets: the manifest (`cf-app.assets_session`), each bucket through
 * `cf-app.assets_upload` (the browser cannot post to api.cloudflare.com), then `cf-app.deploy` with the token.
 * `_headers` and `_redirects` are config for Cloudflare, not files to serve. Only one file is in memory as base64 at
 * a time while hashing, and one bucket while uploading.
 */
export async function deployAssets(
  pages: readonly SitePage[],
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const big = pages.find((page) => page.data.size > MAX_ASSET_BYTES);
  if (big !== undefined)
    throw new Error(
      `${big.path} is ${Math.ceil(big.data.size / 1024 / 1024)} MB; Cloudflare serves files of at most 25 MB.`,
    );
  let headers: string | null = null;
  let redirects: string | null = null;
  const manifest: Record<string, { hash: string; size: number }> = {};
  const byHash = new Map<string, SitePage>();
  ops.progress?.("Hashing the files");
  for (const page of pages) {
    if (page.path === "_headers") headers = await page.data.text();
    else if (page.path === "_redirects") redirects = await page.data.text();
    else if (!page.path.split("/").some(isHiddenName)) {
      const hash = await assetHash(await encodeBlob(page.data), page.path);
      manifest[`/${page.path}`] = { hash, size: page.data.size };
      byHash.set(hash, page);
    }
  }
  if (Object.keys(manifest).length === 0) throw new Error("The folder has no files to serve.");
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, null, {
      workload: { driver: "cf-worker", ...hostnamesOf(input) },
    });
    const session = (await call(ops, "cf-app.assets_session", { cardId, manifest })) as {
      jwt: string;
      buckets: string[][];
    };
    let completion = session.jwt;
    for (const [index, bucket] of session.buckets.entries()) {
      ops.progress?.(`Uploading ${index + 1} of ${session.buckets.length} batches`);
      const form = new FormData();
      for (const hash of bucket) {
        const page = byHash.get(hash);
        if (page === undefined) throw new Error(`Cloudflare asked for an unknown file ${hash}.`);
        form.append(hash, new Blob([await encodeBlob(page.data)], { type: page.type }), hash);
      }
      const body = new Response(form);
      const type = body.headers.get("content-type") ?? "";
      const answer = pluginData(
        await uploadBucket(ops, { cardId, jwt: session.jwt, contentType: type }, await body.blob()),
      ) as { jwt: string | null };
      if (answer.jwt !== null) completion = answer.jwt;
    }
    ops.progress?.("Deploying the site");
    await call(ops, "cf-app.deploy", {
      cardId,
      assets: {
        jwt: completion,
        ...(headers === null ? {} : { headers }),
        ...(redirects === null ? {} : { redirects }),
      },
      ...hostnamesOf(input),
    });
    return { cardIds: [cardId] };
  });
}

// ── machine shares ─────────────────────────────────────────────────────────

/** A local server of a machine at a hostname (`localhost.share`). */
export async function deployLocalhost(input: DropInput, ops: DropOps): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  const hostname = needs(input.hostname, "a hostname");
  const port = needs(input.port, "a port");
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, machineId, {
      workload: { driver: "local-port", hostname },
    });
    await call(ops, "localhost.share", { cardId, hostname, port });
    return { cardIds: [cardId] };
  });
}

/** A TCP or UDP port of a machine at a hostname (`ports.set`). `kitshn connect` reads `port` and `protocol`. */
export async function deployPort(
  protocol: "tcp" | "udp",
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  const hostname = needs(input.hostname, "a hostname");
  const port = needs(input.port, "a port");
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, machineId, {
      workload: { driver: "port", hostname, port, protocol },
    });
    await call(ops, "ports.set", { cardId, hostname, port, protocol, srv: null, backup: null });
    return { cardIds: [cardId] };
  });
}

// ── github ─────────────────────────────────────────────────────────────────

/** A `repo` card, named by the id that GitHub gives the repo (`github.resolve_repo`), so a rename cannot redirect it. */
export async function deployRepo(repo: string, input: DropInput, ops: DropOps): Promise<DropResult> {
  ops.progress?.(`Looking up ${repo}`);
  const found = (await call(ops, "github.resolve_repo", { repo })) as { repo: string; repoId: string };
  // The card is the last call, so nothing can fail after it.
  const made: Made = { cards: [], folder: null };
  const cardId = await createCard(ops, made, input.roomId, input.title, null, {
    repo: { repo: found.repo, repoId: found.repoId },
  });
  return { cardIds: [cardId] };
}

// ── external plugins ───────────────────────────────────────────────────────

/** How much of each text file an external plugin gets inline. Its op is JSON over `/connect`, so no bytes. */
const EXTERNAL_TEXT_BYTES = 256 * 1024;
/** Total inline text across all files in one external plugin drop, so a big folder stays inside one JSON request. */
const EXTERNAL_TOTAL_TEXT_BYTES = 2 * 1024 * 1024;

/**
 * A card with the capability of the plugin on the chosen machine (its config names `cardType` as `type`), then its
 * accept `op` with `{ cardId, urls, text, files }`.
 */
export async function deployExternal(
  plugin: string,
  cardType: string | undefined,
  op: PluginOpName,
  payload: {
    readonly files: readonly DroppedFile[];
    readonly urls: readonly string[];
    readonly text: string | null;
  },
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  let totalTextBytes = 0;
  const files: {
    readonly path: string;
    readonly size: number;
    readonly type: string;
    readonly text: string | null;
  }[] = [];
  for (const file of payload.files) {
    const type = typeOf(file);
    let text: string | null = null;
    if (
      file.file.size <= EXTERNAL_TEXT_BYTES &&
      totalTextBytes + file.file.size <= EXTERNAL_TOTAL_TEXT_BYTES &&
      type.startsWith("text/")
    ) {
      text = await file.file.text();
      totalTextBytes += file.file.size;
    }
    files.push({ path: file.path, size: file.file.size, type, text });
  }
  return undoOnFailure(ops, async (made) => {
    const cardId = await createCard(ops, made, input.roomId, input.title, machineId, {
      [externalCapability(plugin)]: cardType === undefined ? {} : { type: cardType },
    });
    await call(ops, op, { cardId, urls: payload.urls, text: payload.text, files });
    return { cardIds: [cardId] };
  });
}

// ── transport ──────────────────────────────────────────────────────────────

type BundleAnswer =
  | { readonly ok: true; readonly data: { readonly bundleId?: unknown } }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } };

async function postBundle(cardId: CardId, bundle: Blob, passkey: boolean): Promise<BundleAnswer> {
  const response = await fetchWithAuthRedirect(
    opPath("bundle", passkey),
    {
      method: "POST",
      headers: { "content-type": "application/gzip", [INPUT_HEADER]: headerJson({ cardId }) },
      body: bundle,
    },
    passkey,
  );
  const answer = (await response.json().catch(() => null)) as BundleAnswer | null;
  if (answer === null) throw new OpTransportError(response.status, `bundle upload: HTTP ${response.status}`);
  return answer;
}

/**
 * `POST /op/bundle` (packages/edge/src/v3/worker.ts), as `uploadBundle` of the CLI client sends it, once more on
 * `/op/passkey/bundle` when the Wire of the card needs a passkey (K-1723).
 */
export async function uploadBundle(cardId: CardId, bundle: Blob): Promise<string> {
  let answer = await postBundle(cardId, bundle, false);
  if (!answer.ok && answer.error.code === "passkey") answer = await postBundle(cardId, bundle, true);
  if (!answer.ok) throw new PluginOpRefused(answer.error.message);
  if (typeof answer.data.bundleId !== "string") throw new Error("The bundle upload answered no bundle id.");
  return answer.data.bundleId;
}

/** The calls of a drop over HTTP. `kernel` is the store's `run`, so a new card shows at once and joins Undo. */
export const httpDropOps = (kernel: DropOps["kernel"], progress?: (text: string) => void): DropOps => ({
  kernel,
  plugin: (name, input, bytes) => callPluginOpWithPasskey(name, input, bytes ?? null),
  uploadBundle,
  ...(progress === undefined ? {} : { progress }),
});
