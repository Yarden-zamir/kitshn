// The executors of the drop choices: each checks its input, makes its card with `card.create`, then calls the ops of
// its plugin. A refused drop tries to remove its cards. Pending and unconfirmed shares and repo links keep theirs.
import {
  approvalDecision,
  SITE_DROP_LIMIT,
  VERSION_REQUEST,
  type SiteDrop,
  ASK_RECOVERY_LIMIT,
  externalCapability,
  type CardId,
  type JsonObject,
  type RoomId,
} from "@kitshn/core/client";
import {
  inspect,
  lostAnswer,
  PendingSite,
  prepareSite,
  resumeSite,
  sendPage,
  sendSite,
  sha256,
  type SendFrom,
  type SiteOps,
} from "./static-site.ts";
import { SECRET_STORE, VALUE_STORE } from "../../viewers/stores.ts";
import { isRelativePath } from "@kitshn/core/paths";
import { filesPage, isPublished, markdownPage, RELEASE_CHANGED } from "@kitshn/core/publish";
import { contentType } from "@kitshn/core/media";
import { type PluginOpName, type PluginOpResult } from "../../lib/op.ts";
import { callPluginOp, pluginData, PluginOpRefused } from "../../lib/plugin-op.ts";
import { grantOf } from "../../lib/stream.ts";
import { openSession, sessionKey } from "../../lib/session.ts";
import { MAX_DROP_FILES } from "./normalize.ts";
import { tarGzip, type TarEntry } from "./tar.ts";
import type { DropInput, DropOps, DropResult, DroppedFile, DroppedPayload } from "./types.ts";

/** A page takes at most this many files; a bigger site needs `kitshn deploy`. */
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

/** Preserve the review link even when continuation is no longer available. */
class DropReview extends DropFailed {
  readonly askId: string;
  constructor(message: string, cards: readonly CardId[], askId: string) {
    super(message, cards);
    this.askId = askId;
  }
}

/** A drop that can go on: after its request `askId` is approved, or after a lost answer. */
export class DropPaused extends DropFailed {
  readonly check: () => Promise<DropResult>;
  readonly askId: string | undefined;
  constructor(message: string, cards: readonly CardId[], check: () => Promise<DropResult>, askId?: string) {
    super(message, cards);
    this.check = check;
    this.askId = askId;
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
  pluginData(await ops.plugin(name, input, bytes));

const needs = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`Pick ${what} first.`);
  return value;
};

/** The type of a file by its extension, so text gets `charset=utf-8`; the browser's guess only for one it lacks. */
const typeOf = (file: DroppedFile) => contentType(file.path, file.file.type);
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** The `hostnames` of a `cf-app` body or deploy: none at all, never an empty list (`DeployInput` takes 1 to 5). */
const hostnamesOf = (input: DropInput) => (input.hostname === null ? {} : { hostnames: [input.hostname] });

// ── files ──────────────────────────────────────────────────────────────────

export interface SitePage {
  readonly path: string;
  readonly data: Blob;
  readonly type: string;
}

/** Runs `attempt`, and offers it again after a request or a lost answer. Every step of a release repeats safely. */
async function resumable(
  attempt: (from: SendFrom) => Promise<DropResult>,
  hint = "",
  from: SendFrom = {},
): Promise<DropResult> {
  try {
    return await attempt(from);
  } catch (error) {
    if (!(error instanceof PendingSite)) throw error;
    const { message, cards, askId: next } = error;
    throw new DropPaused(
      message + hint,
      cards,
      () => resumable(attempt, hint, { again: true, askId: next }),
      next,
    );
  }
}

/** One page: `card.create` with its files, then its release. A continuation starts with what kitshn has of it. */
export async function deploySite(
  pages: readonly SitePage[],
  input: DropInput,
  ops: DropOps,
  source: SiteDrop["source"] = "html",
): Promise<DropResult> {
  checkPages(pages);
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
  const bytes = bytesOf(pages);
  let started = false;
  let made: CardId[] = [];
  return resumable(async () => {
    if (!started) {
      started = true;
      return sendSite(ops, draft, bytes);
    }
    try {
      const [row] = await inspect(ops, { requestId: siteDrop.requestId });
      // No row: the first call never arrived, so the same request makes the page now.
      if (!row) return await sendSite(ops, draft, bytes);
      if (row.cardId) made = [row.cardId];
      return await resumeSite(ops, row, bytes);
    } catch (error) {
      if (error instanceof PendingSite) throw error;
      const lost = lostAnswer(error);
      if (lost !== null) throw new PendingSite(lost, made);
      const message = error instanceof Error ? error.message : "Check the deployment in Activity.";
      // This request cannot go on, so nothing here may start another one.
      throw new DropFailed(message, made);
    }
  }, " Continue here, or later in Activity → Problems.");
}

/** Visitor choices need the configuration of an Active Site first, so nobody opens the page without it. */
export async function deployActiveSite(
  pages: readonly SitePage[],
  input: DropInput,
  ops: DropOps,
): Promise<DropResult> {
  checkPages(pages);
  const { files, requestId } = await prepareSite(pages, "html", null);
  const capabilities = {
    workload: { driver: "site", hostname: input.hostname, name: input.title.slice(0, 200) },
  };
  return undoOnFailure(ops, (made) =>
    deployCard(ops, made, input, null, capabilities, (cardId) =>
      step(
        ops,
        made,
        "site.configure",
        () => ops.plugin("site.configure", { cardId, active: { visitorChoices: true } }),
        () => resumable((from) => sendPage(ops, { cardId, requestId, files }, bytesOf(pages), from)),
      ),
    ),
  );
}

/**
 * One page for each file. The pages that are online stay when a later one stops, and the same drop goes on with it.
 */
export async function deployFiles(
  files: readonly DroppedFile[],
  input: DropInput,
  ops: DropOps,
  folderName: string | null = null,
): Promise<DropResult> {
  if (files.length === 0) throw new Error("The drop has no files.");
  const cardIds: CardId[] = [];
  return undoOnFailure(ops, async (made) => {
    const roomId =
      folderName === null ? input.roomId : await createFolder(ops, made, input.roomId, folderName);
    const upload = (file: DroppedFile) => {
      const place = { ...input, roomId, title: files.length === 1 ? input.title : file.path };
      return deploySite([filePage(file)], place, ops, "folder");
    };
    let next: (() => Promise<DropResult>) | null = null;
    const run = async (first = false): Promise<DropResult> => {
      while (cardIds.length < files.length) {
        const file = files[cardIds.length]!;
        ops.progress?.(`Uploading ${cardIds.length + 1} of ${files.length}: ${file.path}`);
        try {
          const page: DropResult = await (next ?? (() => upload(file)))();
          next = null;
          cardIds.push(page.cardIds[0]!);
        } catch (error) {
          // Without a page, a drop that cannot go on takes its Folder back.
          if (first && !cardIds.length && !(error instanceof DropFailed)) throw error;
          const paused = error instanceof DropPaused ? error : null;
          next = paused && paused.check;
          const left = error instanceof DropFailed ? error.leftCardIds : [];
          const text = error instanceof Error ? error.message : String(error);
          const message = `${cardIds.length} of ${files.length} files are online. ${file.path}: ${text}`;
          // A page that exists and cannot go on: another try would make a second one.
          if (left.length && !paused) throw new DropFailed(message, [...cardIds, ...left], undefined, error);
          throw new DropPaused(message, [...cardIds, ...left], () => run(), paused?.askId);
        }
      }
      return folderName === null ? { cardIds } : { cardIds, folderId: roomId };
    };
    return run(true);
  });
}

/** What the files that somebody chose for a page become. Markdown stays as it is on a card that is named like a file. */
export async function versionPages(payload: DroppedPayload, title: string): Promise<SitePage[]> {
  const [first] = payload.files;
  if (!payload.isFolder && payload.files.length === 1 && first) {
    const markdown = /\.(md|markdown)$/i;
    if (markdown.test(first.path) && !markdown.test(title)) {
      const page = markdownPage(title, await first.file.text());
      return [{ path: "index.html", data: new Blob([page]), type: "text/html; charset=utf-8" }];
    }
    return [filePage(first)];
  }
  const has = (path: string) => payload.isFolder && payload.files.some((file) => file.path === path);
  // The rest would replace the whole page.
  if (payload.truncated)
    throw new Error(
      `This folder has more than ${MAX_DROP_FILES.toLocaleString("en")} files, and kitshn did not read all of them. Choose the folder of the built page, for example dist.`,
    );
  const pages = sitePages(payload.files, !has("index.html") && has("dist/index.html") ? "dist/" : "");
  checkPages(pages);
  return withStartPage(title, pages);
}

/** How many requests for the same files on the same version may have ended before. */
const MAX_REQUESTS = 5;

/**
 * A new version of the page `cardId`: exactly these files, at the addresses that it has. `live` is the version that the
 * person saw when they chose the files, and kitshn refuses to replace another one. The request names the page, that
 * version and the files, so the same choice goes on after a lost answer, also in another tab.
 */
export async function deployVersion(
  cardId: CardId,
  live: string | null,
  pages: readonly SitePage[],
  ops: SiteOps,
): Promise<DropResult> {
  checkPages(pages);
  ops.progress?.("Checking files");
  const { files } = await prepareSite(pages, "folder", null);
  const id = (await sha256(new Blob([JSON.stringify([cardId, live, files])]))).slice(0, 40);
  let number = 1;
  return resumable(async (from) => {
    for (;;)
      try {
        const requestId = VERSION_REQUEST + id + "-" + number;
        return await sendPage(ops, { cardId, requestId, files, live }, bytesOf(pages), from);
      } catch (error) {
        // An earlier request for these files ended, or the page changed since. A new one shows the current state.
        if (!(error instanceof PendingSite) || error.message !== RELEASE_CHANGED || number >= MAX_REQUESTS)
          throw error;
        number += 1;
      }
  });
}

function checkPages(pages: readonly SitePage[]) {
  if (pages.length === 0) throw new Error("There are no files to publish.");
  if (pages.length > MAX_SITE_FILES)
    throw new Error(`A page takes at most ${MAX_SITE_FILES} files; run kitshn deploy for this one.`);
  const bad = pages.find((page) => !isRelativePath(page.path));
  if (bad !== undefined) throw new Error(`${JSON.stringify(bad.path)} cannot be a path of a site.`);
}
const bytesOf = (pages: readonly SitePage[]) => new Map(pages.map((page) => [page.path, page.data]));

/** The files under `root` (such as `dist/`) as site pages, at their paths below it. K-805: never a dot file. */
export const sitePages = (files: readonly DroppedFile[], root = ""): SitePage[] =>
  files
    .filter((file) => file.path.startsWith(root))
    .map((file) => ({ file, path: file.path.slice(root.length) }))
    .filter(({ path }) => isPublished(path))
    .map(({ file, path }) => ({ path, data: file.file, type: typeOf(file) }));

/** Several files without an `index.html` get one that links to them. A page of one file shows that file. */
export const withStartPage = (title: string, pages: readonly SitePage[]): SitePage[] =>
  pages.length < 2 || pages.some(({ path }) => path === "index.html")
    ? [...pages]
    : [
        {
          path: "index.html",
          data: new Blob([
            filesPage(
              title,
              pages.map(({ path }) => path),
            ),
          ]),
          type: "text/html; charset=utf-8",
        },
        ...pages,
      ];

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
  const pending = (message: string): DropPaused => {
    let checking = false;
    return new DropPaused(
      `${message}${kept}${limit} Keep this dialog open to continue.`,
      made.cards,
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
      askId,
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
