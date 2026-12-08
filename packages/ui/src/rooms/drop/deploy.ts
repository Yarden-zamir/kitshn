// The executors of the drop choices: each makes its card with `card.create`, then calls the ops of its plugin exactly
// as the CLI does (packages/kitshn/src/v3/cli.ts). `httpDropOps` talks to the Worker; tests pass fakes.
import type { CardId, OpInput, RoomId } from "@kitshn/core/client";
import {
  CF_APP_KIND,
  COMPOSE_APP_KIND,
  FILE_KIND,
  REPO_KIND,
  SECRET_STORE,
  SITE_KIND,
  VALUE_STORE,
} from "@kitshn/edge/kinds";
import { contentType } from "../../../../kitshn/src/media.ts";
import {
  fetchWithAuthRedirect,
  INPUT_HEADER,
  OpTransportError,
  pluginData,
  PluginOpRefused,
} from "../../lib/op.ts";
import { callPluginOpWithPasskey } from "../../lib/op-passkey.ts";
import { tarGzip, type TarEntry } from "./tar.ts";
import type { DropInput, DropOps, DropResult, DroppedFile } from "./types.ts";

/** The text for people of a refusal or an Ask of a kernel op. */
const refusalOf = (result: { readonly askId: string } | { readonly error: { readonly message: string } }) =>
  "askId" in result
    ? "This waits for an approval. It runs once someone approves the Ask; drop again after that."
    : result.error.message;

async function createCard(
  ops: DropOps,
  roomId: RoomId,
  kind: string,
  placeId: CardId | null,
  body: OpInput<"card.create">["body"],
): Promise<CardId> {
  const created = await ops.kernel("card.create", { kind, roomId, placeId, body });
  if (!created.ok) throw new PluginOpRefused(refusalOf(created));
  return created.data.cardId;
}

async function createFolder(ops: DropOps, parentRoomId: RoomId, name: string): Promise<RoomId> {
  const created = await ops.kernel("room.create", { name, parentRoomId });
  if (!created.ok) throw new PluginOpRefused(refusalOf(created));
  return created.data.roomId;
}

const call = async (ops: DropOps, name: `${string}.${string}`, input: unknown, bytes: Blob | null = null) =>
  pluginData(await ops.plugin(name, input, bytes));

const needs = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`Pick ${what} first.`);
  return value;
};

const typeOf = (file: DroppedFile) => (file.file.type === "" ? contentType(file.path) : file.file.type);
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** The `name` of a `file` card: one object name of up to 200 characters (`FilesData` of the `files` plugin). */
const objectName = (path: string) => baseName(path).slice(0, 200);

// ── files ──────────────────────────────────────────────────────────────────

/** One `file` card per file, each with its bytes (`files.publish` with no path). */
export async function deployFiles(
  files: readonly DroppedFile[],
  input: DropInput,
  ops: DropOps,
  folderName: string | null = null,
): Promise<DropResult> {
  const roomId = folderName === null ? input.roomId : await createFolder(ops, input.roomId, folderName);
  const cardIds: CardId[] = [];
  for (const [index, file] of files.entries()) {
    ops.progress?.(`Uploading ${index + 1} of ${files.length}: ${file.path}`);
    const title = files.length === 1 ? input.title : file.path;
    const cardId = await createCard(ops, roomId, FILE_KIND, null, {
      hostname: input.hostname,
      title,
      name: objectName(file.path),
    });
    cardIds.push(cardId);
    await call(ops, "files.publish", { cardId, path: null, contentType: typeOf(file) }, file.file);
  }
  return folderName === null ? { cardIds } : { cardIds, folderId: roomId };
}

/** The pages of a site, each at its path (`files.publish` of a `site` card). `index.html` is its front page. */
export async function deploySite(
  pages: readonly { readonly path: string; readonly data: Blob; readonly type: string }[],
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const cardId = await createCard(ops, input.roomId, SITE_KIND, null, {
    hostname: input.hostname,
    title: input.title,
    name: input.title.slice(0, 200),
  });
  for (const [index, page] of pages.entries()) {
    ops.progress?.(`Uploading ${index + 1} of ${pages.length}: ${page.path}`);
    await call(ops, "files.publish", { cardId, path: page.path, contentType: page.type }, page.data);
  }
  return { cardIds: [cardId] };
}

/** The files under `root` (such as `dist/`) as site pages, at their paths below it. */
export const sitePages = (files: readonly DroppedFile[], root = "") =>
  files
    .filter((file) => file.path.startsWith(root))
    .map((file) => ({ path: file.path.slice(root.length), data: file.file as Blob, type: typeOf(file) }));

// ── stores ─────────────────────────────────────────────────────────────────

export async function deployStore(
  entries: readonly (readonly [string, string])[],
  kind: typeof SECRET_STORE | typeof VALUE_STORE,
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const cardId = await createCard(ops, input.roomId, kind, null, { title: input.title });
  for (const [index, [key, value]] of entries.entries()) {
    ops.progress?.(`Setting ${index + 1} of ${entries.length}: ${key}`);
    await call(ops, "stores.set", { cardId, key, value, preview: false });
  }
  return { cardIds: [cardId] };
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
  const cardId = await createCard(ops, input.roomId, COMPOSE_APP_KIND, machineId, { title: input.title });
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
}

// ── cf-app ─────────────────────────────────────────────────────────────────

/** A Worker of one module (`cf-app.deploy` with `module`). */
export async function deployWorker(moduleCode: string, input: DropInput, ops: DropOps): Promise<DropResult> {
  const hostnames = input.hostname === null ? [] : [input.hostname];
  const cardId = await createCard(ops, input.roomId, CF_APP_KIND, null, { title: input.title, hostnames });
  ops.progress?.("Deploying the Worker");
  await call(ops, "cf-app.deploy", { cardId, module: moduleCode, hostnames });
  return { cardIds: [cardId] };
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let start = 0; start < bytes.length; start += 0x8000)
    text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(text);
}

const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** K-805: the hash that Workers static assets key a file by, as `uploadAssets` of the CLI makes it. */
async function assetHash(encoded: string, path: string): Promise<string> {
  const dot = path.lastIndexOf(".");
  const extension = dot > path.lastIndexOf("/") ? path.slice(dot + 1).toLowerCase() : "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encoded + extension));
  return hex(digest).slice(0, 32);
}

/**
 * A static site as Workers static assets: the manifest (`cf-app.assets_session`), each bucket through
 * `cf-app.assets_upload` (the browser cannot post to api.cloudflare.com), then `cf-app.deploy` with the token.
 * `_headers` and `_redirects` are config for Cloudflare, not files to serve.
 */
export async function deployAssets(
  pages: readonly { readonly path: string; readonly data: Blob; readonly type: string }[],
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const hostnames = input.hostname === null ? [] : [input.hostname];
  let headers: string | null = null;
  let redirects: string | null = null;
  const manifest: Record<string, { hash: string; size: number }> = {};
  const byHash = new Map<string, { encoded: string; type: string }>();
  ops.progress?.("Hashing the files");
  for (const page of pages) {
    if (page.path === "_headers") headers = await page.data.text();
    else if (page.path === "_redirects") redirects = await page.data.text();
    else if (!page.path.split("/").some((part) => part.startsWith("."))) {
      const encoded = base64(new Uint8Array(await page.data.arrayBuffer()));
      const hash = await assetHash(encoded, page.path);
      manifest[`/${page.path}`] = { hash, size: page.data.size };
      byHash.set(hash, { encoded, type: page.type });
    }
  }
  if (Object.keys(manifest).length === 0) throw new Error("The folder has no files to serve.");
  const cardId = await createCard(ops, input.roomId, CF_APP_KIND, null, { title: input.title, hostnames });
  const session = (await call(ops, "cf-app.assets_session", { cardId, manifest })) as {
    jwt: string;
    buckets: string[][];
  };
  let completion = session.jwt;
  for (const [index, bucket] of session.buckets.entries()) {
    ops.progress?.(`Uploading ${index + 1} of ${session.buckets.length} batches`);
    const form = new FormData();
    for (const hash of bucket) {
      const file = byHash.get(hash);
      if (file === undefined) throw new Error(`Cloudflare asked for an unknown file ${hash}.`);
      form.append(hash, new Blob([file.encoded], { type: file.type }), hash);
    }
    const body = new Response(form);
    const type = body.headers.get("content-type") ?? "";
    const answer = (await call(
      ops,
      "cf-app.assets_upload",
      { cardId, jwt: session.jwt, contentType: type },
      await body.blob(),
    )) as { jwt: string | null };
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
    hostnames,
  });
  return { cardIds: [cardId] };
}

// ── machine shares ─────────────────────────────────────────────────────────

/** A local server of a machine at a hostname (`localhost.share`). */
export async function deployLocalhost(input: DropInput, ops: DropOps): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  const hostname = needs(input.hostname, "a hostname");
  const port = needs(input.port, "a port");
  const cardId = await createCard(ops, input.roomId, "local-port", machineId, {
    title: input.title,
    hostname,
  });
  await call(ops, "localhost.share", { cardId, hostname, port });
  return { cardIds: [cardId] };
}

/** A TCP or UDP port of a machine at a hostname (`ports.set`). */
export async function deployPort(
  protocol: "tcp" | "udp",
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  const hostname = needs(input.hostname, "a hostname");
  const port = needs(input.port, "a port");
  const cardId = await createCard(ops, input.roomId, "port", machineId, { title: input.title, hostname });
  await call(ops, "ports.set", { cardId, hostname, port, protocol, srv: null, backup: null });
  return { cardIds: [cardId] };
}

// ── github ─────────────────────────────────────────────────────────────────

/** A `repo` card, named by the id that GitHub gives the repo (`github.resolve_repo`), so a rename cannot redirect it. */
export async function deployRepo(repo: string, input: DropInput, ops: DropOps): Promise<DropResult> {
  ops.progress?.(`Looking up ${repo}`);
  const found = (await call(ops, "github.resolve_repo", { repo })) as { repo: string; repoId: string };
  const cardId = await createCard(ops, input.roomId, REPO_KIND, null, {
    title: input.title,
    repo: found.repo,
    repoId: found.repoId,
  });
  return { cardIds: [cardId] };
}

// ── external plugins ───────────────────────────────────────────────────────

/** How much of each text file an external plugin gets inline. Its op is JSON over `/connect`, so no bytes. */
const EXTERNAL_TEXT_BYTES = 256 * 1024;

/** A card of the plugin on the chosen machine, then its accept `op` with `{ cardId, urls, text, files }`. */
export async function deployExternal(
  cardKind: string,
  op: `${string}.${string}`,
  payload: {
    readonly files: readonly DroppedFile[];
    readonly urls: readonly string[];
    readonly text: string | null;
  },
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  const cardId = await createCard(ops, input.roomId, cardKind, machineId, { title: input.title });
  const files = await Promise.all(
    payload.files.map(async (file) => ({
      path: file.path,
      size: file.file.size,
      type: typeOf(file),
      text:
        file.file.size <= EXTERNAL_TEXT_BYTES && typeOf(file).startsWith("text/")
          ? await file.file.text()
          : null,
    })),
  );
  await call(ops, op, { cardId, urls: payload.urls, text: payload.text, files });
  return { cardIds: [cardId] };
}

// ── transport ──────────────────────────────────────────────────────────────

/** `POST /op/bundle` (packages/edge/src/v3/worker.ts), as `uploadBundle` of the CLI client sends it. */
export async function uploadBundle(cardId: CardId, bundle: Blob): Promise<string> {
  const response = await fetchWithAuthRedirect("/op/bundle", {
    method: "POST",
    headers: { "content-type": "application/gzip", [INPUT_HEADER]: JSON.stringify({ cardId }) },
    body: bundle,
  });
  const answer = (await response.json().catch(() => null)) as
    { ok: true; data: { bundleId?: unknown } } | { ok: false; error: { message: string } } | null;
  if (answer === null) throw new OpTransportError(response.status, `bundle upload: HTTP ${response.status}`);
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
