// The executors of the drop choices: each checks its input, makes its card with `card.create`, then calls the ops of
// its plugin. A refused drop tries to remove its cards. Pending and unconfirmed shares and repo links keep theirs.
import {
  approvalDecision,
  SITE_DROP_LIMIT,
  type SiteDrop,
  ASK_RECOVERY_LIMIT,
  externalCapability,
  type CardId,
  type JsonObject,
  type RoomId,
} from "@kitshn/core/client";
import { prepareSite, sendSite, PendingSite, resumeSite, inspect } from "./static-site.ts";
import { SECRET_STORE, VALUE_STORE } from "../../viewers/stores.ts";
import { isRelativePath } from "@kitshn/core/paths";
import { isPublished } from "@kitshn/core/publish";
import { contentType } from "@kitshn/core/media";
import type { PluginOpName, PluginOpResult } from "../../lib/op.ts";
import { callPluginOp, pluginData, PluginOpRefused, publishData } from "../../lib/plugin-op.ts";
import { grantOf } from "../../lib/stream.ts";
import { openSession, sessionKey } from "../../lib/session.ts";
import { tarGzip, type TarEntry } from "./tar.ts";
import type { DropInput, DropOps, DropResult, DroppedFile } from "./types.ts";

/** A site drop publishes at most this many files, one object per path; a bigger site needs `kitshn deploy`. */
export const MAX_SITE_FILES = SITE_DROP_LIMIT;

/** The text for people of a refusal or an Ask of a kernel op. */
const refusalOf = (result: { readonly askId: string } | { readonly error: { readonly message: string } }) =>
  "askId" in result
    ? "This waits for an approval. It runs once someone approves the request; drop again after that."
    : result.error.message;

/** A drop that failed after it made cards or a Folder, and could not take them back. */
export class DropFailed extends Error {
  readonly leftCardIds: readonly CardId[];
  readonly leftFolderId?: RoomId;
  constructor(message: string, leftCardIds: readonly CardId[], leftFolderId?: RoomId, cause?: unknown) {
    super(message, { cause });
    this.leftCardIds = [...leftCardIds];
    if (leftFolderId !== undefined) this.leftFolderId = leftFolderId;
  }
}

/** What one drop made so far, for `undoOnFailure`. */
interface Made {
  readonly cards: CardId[];
  folder: RoomId | null;
}

/** A DropFailed already accounts for its cards. Roll back other failures once, naming any leftovers. */
async function undoOnFailure(
  ops: DropOps,
  work: (made: Made) => Promise<DropResult>,
  made: Made = { cards: [], folder: null },
): Promise<DropResult> {
  try {
    return await work(made);
  } catch (error) {
    if (error instanceof DropFailed) throw error;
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
      `${message} Cleanup is unconfirmed for ${items.join(", ")}. Check Activity and the map before deleting anything or dropping again.`,
      left,
      leftFolder,
      error,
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
  (name === "files.publish" ? publishData : pluginData)(await ops.plugin(name, input, bytes));

const needs = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`Pick ${what} first.`);
  return value;
};

/** The type of a file by its extension, so text gets `charset=utf-8`; the browser's guess only for one it lacks. */
const typeOf = (file: DroppedFile) => contentType(file.path, file.file.type);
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
        workload: { driver: "site", hostname: input.hostname, file: objectName(file.path) },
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

/** Static drops stage an immutable revision. Visitor choices keep the dedicated Active Site configuration flow. */
export async function deploySite(
  pages: readonly SitePage[],
  input: DropInput,
  ops: DropOps,
  visitorChoices = false,
  source: SiteDrop["source"] = "html",
): Promise<DropResult> {
  if (pages.length === 0) throw new Error("The folder has no files to publish.");
  if (pages.length > MAX_SITE_FILES)
    throw new Error(`A site drop publishes at most ${MAX_SITE_FILES} files; run kitshn deploy for this one.`);
  const bad = pages.find((page) => !isRelativePath(page.path));
  if (bad !== undefined) throw new Error(`${JSON.stringify(bad.path)} cannot be a path of a site.`);
  if (!visitorChoices) {
    ops.progress?.("Checking files");
    const name = input.title.slice(0, 120);
    const siteDrop = await prepareSite(pages, source, input.hostname);
    const draft = {
      name,
      roomId: input.roomId,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: null, name } },
      siteDrop,
    };
    const bytes = new Map(pages.map((page) => [page.path, page.data]));
    let saved: CardId[] = [];
    async function run(first: boolean): Promise<DropResult> {
      try {
        if (first) return await sendSite(ops, draft, bytes);
        const [row] = await inspect(ops, { requestId: siteDrop.requestId });
        if (!row) throw new DropFailed("Check Activity before trying again.", []);
        if (row.cardId) saved = [row.cardId];
        return await resumeSite(ops, row, bytes);
      } catch (error) {
        if (!(error instanceof PendingSite)) {
          if (!first)
            throw new DropFailed(
              error instanceof Error ? error.message : "Check the deployment in Activity.",
              saved,
            );
          throw error;
        }
        saved = error.cards;
        const message = error.message + " Continue in Activity → Problems.";
        if (error.askId) throw new DropApproval(message, error.cards, error.askId, () => run(false));
        throw new DropFailed(message, error.cards);
      }
    }
    return run(true);
  }
  const capabilities = {
    workload: { driver: "site", hostname: input.hostname, name: input.title.slice(0, 200) },
  };
  const publish = async (cardId: CardId) => {
    for (const [index, page] of pages.entries()) {
      ops.progress?.(`Uploading ${index + 1} of ${pages.length}: ${page.path}`);
      const result = await ops
        .plugin("files.publish", { cardId, path: page.path, contentType: page.type }, page.data)
        .catch((error: unknown) => {
          if (error instanceof PluginOpRefused) throw error;
          throw new DropFailed(
            "Upload unconfirmed. Check the Site before trying again.",
            [cardId],
            undefined,
            error,
          );
        });
      if (!result.ok && "error" in result && result.error.unconfirmed)
        throw new DropFailed(result.error.message, [cardId]);
      publishData(result);
    }
    return { cardIds: [cardId] };
  };
  return undoOnFailure(ops, async (made) => {
    return deployCard(ops, made, input, null, capabilities, (cardId) =>
      step(
        ops,
        made,
        "site.configure",
        () => ops.plugin("site.configure", { cardId, active: { visitorChoices: true } }),
        () => publish(cardId),
      ),
    );
  });
}

/** The files under `root` (such as `dist/`) as site pages, at their paths below it. K-805: never a dot file. */
export const sitePages = (files: readonly DroppedFile[], root = ""): SitePage[] =>
  files
    .filter((file) => file.path.startsWith(root))
    .map((file) => ({ file, path: file.path.slice(root.length) }))
    .filter(({ path }) => isPublished(path))
    .map(({ file, path }) => ({ path, data: file.file, type: typeOf(file) }));

/** A single file as a page with one file. A path takes no `?`, `#`, `%` or `\`. */
export const filePage = (file: DroppedFile): SitePage => ({
  path: baseName(file.path).replace(/[?#%\\]/g, "-"),
  data: file.file,
  type: typeOf(file),
});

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
 * A Compose app from source: the card on the chosen machine, then `deploy.start`, whose Session takes the source
 * bundle. The machine builds and starts it; the card shows the Job.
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
    ops.progress?.(`Sending the source (${Math.ceil(bundle.size / 1024)} KB) and building it`);
    await ops.deployBundle(
      cardId,
      {
        hostnames: [hostname],
        bundle: { file, port: input.port, environment: "production", recipeKey: "app", dump: null },
      },
      bundle,
    );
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

// ── machine shares ─────────────────────────────────────────────────────────

/** Preserve the review link even when continuation is no longer available. */
export class DropReview extends DropFailed {
  readonly askId: string;
  constructor(message: string, cards: readonly CardId[], askId: string) {
    super(message, cards);
    this.askId = askId;
  }
}

/** Keep the original arguments in the dialog. Closing it discards the continuation. */
export class DropApproval extends DropReview {
  readonly check: () => Promise<DropResult>;
  constructor(message: string, cards: readonly CardId[], askId: string, check: () => Promise<DropResult>) {
    super(message, cards, askId);
    this.check = check;
  }
}

/** Only a definitive refusal allows rollback. A missing answer may follow a committed write. */
async function step<T>(
  ops: DropOps,
  made: Made,
  name: string,
  send: () => Promise<Exclude<PluginOpResult, { ok: true }> | { ok: true; data: T }>,
  next: (data: T) => Promise<DropResult>,
): Promise<DropResult> {
  const kept = made.cards.length ? ` Kept card ${made.cards.join(", ")}.` : "";
  const uncertain = (message: string) =>
    name === "github.resolve_repo"
      ? new PluginOpRefused(message)
      : new DropFailed(
          `${name} is unconfirmed.${kept} ${message} Check Activity and the map before trying again.`,
          made.cards,
        );
  let result;
  try {
    result = await send();
  } catch (error) {
    if (error instanceof PluginOpRefused) throw error;
    throw uncertain(error instanceof Error ? error.message : String(error));
  }
  if (result.ok) return next(result.data);
  if ("error" in result) {
    if (result.error.unconfirmed || result.error.code === "internal") throw uncertain(result.error.message);
    throw new PluginOpRefused(result.error.message);
  }
  const { askId } = result;
  const limit = result.requestRecovery === "unavailable" ? " " + ASK_RECOVERY_LIMIT : "";
  const pending = (message: string): DropApproval => {
    let checking = false;
    return new DropApproval(
      `${message}${kept}${limit} Keep this dialog open to continue.`,
      made.cards,
      askId,
      async () => {
        if (checking) throw new DropFailed("This approval was already checked.", made.cards);
        checking = true;
        const status = await ops.kernel("ask.read", { askId }).catch(() => null);
        if (!status?.ok) throw pending("Could not read the request.");
        const decision = approvalDecision(status.data, askId, name);
        if (decision === "pending") throw pending(`${name} still needs approval.`);
        if (decision === "verify")
          throw new DropReview(
            "Check the request and Activity. No change was retried." + kept + limit,
            made.cards,
            askId,
          );
        return undoOnFailure(
          ops,
          async () => {
            // After a change the same call makes a new request, and this dialog waits for that one.
            if (decision !== "retryExact" && decision !== "resubmit")
              throw new PluginOpRefused(`${name} approval ${decision}.`);
            return step(ops, made, name, send, next);
          },
          made,
        );
      },
    );
  };
  throw pending(`${name} needs approval.`);
}

function deployCard(
  ops: DropOps,
  made: Made,
  input: DropInput,
  placeId: CardId | null,
  capabilities: Readonly<Record<string, JsonObject>>,
  finish: (cardId: CardId) => Promise<DropResult>,
) {
  const request = { name: input.title.slice(0, 120), roomId: input.roomId, placeId, capabilities };
  return step(
    ops,
    made,
    "card.create",
    () => ops.kernel("card.create", request),
    async (data) => {
      if (!data?.cardId)
        throw new DropFailed("Card creation is unconfirmed. Check the map before trying again.", []);
      made.cards.push(data.cardId);
      return finish(data.cardId);
    },
  );
}

/** A local server of a machine at a hostname (`localhost.share`). */
export async function deployLocalhost(input: DropInput, ops: DropOps): Promise<DropResult> {
  const machineId = needs(input.machineId, "a machine");
  const hostname = needs(input.hostname, "a hostname");
  const port = needs(input.port, "a port");
  return undoOnFailure(ops, (made) =>
    deployCard(
      ops,
      made,
      input,
      machineId,
      {
        workload: { driver: "local-port", hostname },
      },
      (cardId) => {
        const request = { cardId, hostname, port };
        return step(
          ops,
          made,
          "localhost.share",
          () => ops.plugin("localhost.share", request, null),
          async (data) => ({
            cardIds: [cardId],
            notice:
              typeof data === "object" && data !== null && "online" in data && data.online === false
                ? `${hostname} is offline. Start the server on port ${port}. The card stays on the map.`
                : `Shared ${hostname}. The card stays on the map until you delete it.`,
          }),
        );
      },
    ),
  );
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

/**
 * Check the repo before making a card. Only github.link_repo writes its GitHub identity.
 */
export async function deployRepo(repo: string, input: DropInput, ops: DropOps): Promise<DropResult> {
  ops.progress?.(`Looking up ${repo}`);
  const lookup = { repo };
  return undoOnFailure(ops, (made) =>
    step(
      ops,
      made,
      "github.resolve_repo",
      () => ops.plugin("github.resolve_repo", lookup, null),
      (data) => {
        if (
          !data ||
          typeof data !== "object" ||
          !("repoId" in data) ||
          typeof data.repoId !== "string" ||
          !data.repoId
        )
          throw new PluginOpRefused("GitHub did not confirm the repository ID.");
        const expectedRepoId = data.repoId;
        return deployCard(ops, made, input, null, {}, (cardId) => {
          const request = { cardId, repo, expectedRepoId };
          return step(
            ops,
            made,
            "github.link_repo",
            () => ops.plugin("github.link_repo", request, null),
            async () => ({ cardIds: [cardId] }),
          );
        });
      },
    ),
  );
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

/**
 * `deploy.start` (once more through the passkey app when the Wire needs it, K-1723), then the bundle on the stdin of its
 * Session: one JSON line with the env (a drop sends none), then the tar.gz.
 */
export async function deployBundle(
  cardId: CardId,
  start: Readonly<Record<string, unknown>>,
  bundle: Blob,
  progress?: (text: string) => void,
): Promise<void> {
  const { thumbprint } = await sessionKey();
  const answer = await callPluginOp("deploy.start", { cardId, key: thumbprint, ...start }, null);
  if (!answer.ok)
    throw new PluginOpRefused("error" in answer ? answer.error.message : "deploy.start was refused.");
  const grant = grantOf(answer.data);
  if (grant === null) throw new Error("deploy.start answered no Pass.");
  const header = new TextEncoder().encode(`${JSON.stringify({ env: {} })}\n`);
  async function* stdin(): AsyncIterable<Uint8Array> {
    yield header;
    const reader = bundle.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  }
  await new Promise<void>((resolve, reject) => {
    let tail = "";
    openSession(
      grant,
      {
        onReady: () => {},
        onOutput: (_channel, text) => {
          tail = (tail + text).slice(-2000);
          const line = tail.trimEnd().split("\n").at(-1);
          if (line !== undefined && line !== "") progress?.(line.slice(0, 120));
        },
        onEnd: (end) =>
          end.kind === "exit" && end.code === 0
            ? resolve()
            : reject(new Error(end.kind === "exit" ? (end.error ?? tail.trim()) : end.text)),
      },
      { operation: "transfer", stdin: stdin() },
    );
  });
}

/** The calls of a drop over HTTP. `kernel` is the store's `run`, so a new card shows at once and joins Undo. */
export const httpDropOps = (
  kernel: DropOps["kernel"],
  progress?: (text: string) => void,
  viewer?: string,
): DropOps => ({
  ...(viewer ? { viewer } : {}),
  kernel,
  plugin: (name, input, bytes) => callPluginOp(name, input, bytes ?? null),
  deployBundle: (cardId, start, bundle) => deployBundle(cardId, start, bundle, progress),
  ...(progress === undefined ? {} : { progress }),
});
