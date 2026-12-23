import {
  approvalDecision,
  SITE_DROP_LIMIT,
  dropManifest,
  type AskId,
  type CardId,
  type ReleaseProgress,
  type SiteDrop,
  type SiteRelease,
} from "@kitshn/core/client";
import { contentType } from "@kitshn/core/media";
import {
  VERSION_REPLACED,
  filesPage,
  isPublished,
  markdownPage,
  sendRelease,
  type MissingFiles,
} from "@kitshn/core/publish";
import { PluginOpRefused } from "../../lib/plugin-op.ts";
import { OpTransportError, type PluginOpResult } from "../../lib/op.ts";
import type { SitePage } from "./deploy.ts";
import type { DropOps, DropResult } from "./types.ts";

export type SiteOps = Omit<DropOps, "deployBundle">;
type Draft = NonNullable<ReleaseProgress["draft"]>;
export const pendingKey = (viewer: string) => "kitshn.site." + encodeURIComponent(viewer) + "/";
class CreationRefused extends Error {}
export class PendingSite extends Error {
  readonly cards: CardId[];
  readonly askId: string | undefined;
  constructor(message: string, cards: CardId[], askId?: string) {
    super(message);
    this.cards = cards;
    this.askId = askId;
  }
}

/** What to tell about a call that got no usable answer, or null for any other error. `fetch` rejects with a TypeError. */
export function lostAnswer(error: unknown): string | null {
  if (error instanceof TypeError) return "The connection was lost.";
  return error instanceof OpTransportError ? error.message : null;
}

export async function sha256(data: Blob) {
  const hash = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function prepareSite(
  pages: readonly SitePage[],
  source: SiteDrop["source"],
  hostname: string | null,
) {
  const files: SiteDrop["files"][number][] = [];
  for (const page of pages.toSorted((a, b) => (a.path < b.path ? -1 : 1))) {
    if (files.at(-1)?.path === page.path) throw new Error("The Site has duplicate paths.");
    files.push({ path: page.path, contentType: page.type, sha256: await sha256(page.data) });
  }
  return { files, hostname, source, requestId: crypto.randomUUID() };
}

export function dataOf<T>(reply: PluginOpResult): T {
  if (reply.ok) return reply.data as T;
  if ("askId" in reply) throw new PendingSite("Waiting for approval.", [], reply.askId);
  throw new Error(reply.error.message);
}
export const inspect = async (ops: Pick<DropOps, "plugin">, query: { requestId?: string; cardId?: CardId }) =>
  dataOf<ReleaseProgress[]>(await ops.plugin("release.inspect", query));
export type Missing = MissingFiles;

export async function selectedPages(draft: Draft, files: readonly File[]) {
  const { source, files: expected } = draft.siteDrop;
  // A page of one file continues with that file, under whatever name it has now.
  const lone = expected.length === 1;
  const pages = new Map<string, Blob>();
  for (const file of files) {
    let path = lone ? expected[0]!.path : "index.html";
    let data: Blob = file;
    if (!lone && (source === "folder" || source === "dist")) {
      path = file.webkitRelativePath.split("/").slice(1).join("/");
      if (source === "dist" && !file.webkitRelativePath.startsWith("dist/")) {
        if (!path.startsWith("dist/")) continue;
        path = path.slice(5);
      }
      if (!isPublished(path)) continue;
    } else if (source === "markdown") data = new Blob([markdownPage(draft.name, await file.text())]);
    if (pages.has(path)) throw new Error("The selection includes a duplicate path.");
    pages.set(path, data);
  }
  // The drop added this one itself (`withStartPage`).
  if (source === "folder" && pages.size > 1 && !pages.has("index.html"))
    pages.set("index.html", new Blob([filesPage(draft.name, [...pages.keys()])]));
  if (!pages.size || pages.size > SITE_DROP_LIMIT)
    throw new Error(`Choose the original Site with up to ${SITE_DROP_LIMIT} files.`);
  const updated = await prepareSite(
    Array.from(pages, ([path, data]) => ({
      path,
      data,
      type: expected.find((file) => file.path === path)?.contentType ?? contentType(path, data.type),
    })),
    source,
    draft.siteDrop.hostname,
  );
  const changed = updated.files
    .filter(
      (file) => !expected.some((previous) => previous.path === file.path && previous.sha256 === file.sha256),
    )
    .map((file) => file.path);
  const removed = expected.filter((file) => !pages.has(file.path)).map((file) => file.path);
  return { pages, updated, changed, removed };
}

export async function reviseSite(
  ops: SiteOps,
  row: ReleaseProgress,
  selection?: Awaited<ReturnType<typeof selectedPages>>,
) {
  const [current] = await inspect(ops, { requestId: row.requestId });
  if (!current?.draft || !current.cardId || current.revision !== row.revision)
    throw new Error("This deployment changed. Check again.");
  const siteDrop = selection?.updated ?? { ...current.draft.siteDrop, requestId: crypto.randomUUID() };
  dataOf(await ops.plugin("release.revise", { requestId: row.requestId, siteDrop }));
  return sendSite(ops, { ...current.draft, siteDrop }, selection?.pages, {
    ...current,
    requestId: siteDrop.requestId,
    revision: null,
    state: "deploy",
    askId: null,
  });
}

/** Never sends a step again before its request is approved, or a declined request would come back as a new one. */
async function requireApproval(ops: Pick<SiteOps, "kernel">, askId: AskId, cardId: CardId | null) {
  const result = await ops.kernel("ask.read", { askId });
  const decision = approvalDecision(
    result.ok ? result.data : null,
    askId,
    cardId ? "release.deploy" : "card.create",
  );
  if (decision !== "retryExact")
    throw new PendingSite(
      decision === "pending" ? "Waiting for approval." : "Review the request before continuing.",
      cardId ? [cardId] : [],
      askId,
    );
}

/** Every continuation starts with the server row, even if an old Ask still says retryExact. */
export async function resumeSite(ops: SiteOps, previous: ReleaseProgress, pages?: Map<string, Blob>) {
  const [row] = await inspect(ops, {
    requestId: previous.requestId,
    ...(previous.cardId ? { cardId: previous.cardId } : {}),
  });
  if (row?.state === "denied") throw new Error("Approval declined.");
  if (row?.state === "expired")
    throw new Error(
      row.cardId
        ? "Approval expired. Request fresh approval in Activity."
        : "Approval expired before Card creation. Review a new drop.",
    );
  if (!row || row.state === "locked" || row.state === "changed" || row.state === "superseded")
    throw new Error("This release can no longer continue. Check the current Site.");
  if (row.state === "confirmed")
    return {
      cardIds: row.cardId ? [row.cardId] : [],
      notice: "Release confirmed.",
      releaseState: "confirmed" as const,
    };
  if (row.state === "routing" || row.state === "cleanup") {
    if (!row.cardId || row.source === "workflow") throw new Error("Continue in the original workflow.");
    return finish(
      ops,
      row.cardId,
      dataOf<SiteRelease>(
        await ops.plugin("release.activate", { cardId: row.cardId, revision: row.revision }),
      ),
    );
  }
  if (!row.draft) throw new Error("Continue from the original deployment client.");
  if (!row.revision && row.askId) await requireApproval(ops, row.askId, row.cardId);
  return sendSite(ops, row.draft, pages, row);
}

function finish(ops: SiteOps, cardId: CardId, release: SiteRelease) {
  ops.progress?.("Checking routing");
  return {
    cardIds: [cardId],
    releaseState: release.state,
    notice:
      release.state === "confirmed"
        ? "Release confirmed."
        : release.state === "cleanup"
          ? "Site activated. Finish cleanup in Activity."
          : "Site activated. Kitshn is checking the address. Follow progress in Activity.",
  };
}

/** A lost connection or an overloaded server. Each path is written once, so an upload can repeat. */
const transient = (error: unknown) => {
  const lost = lostAnswer(error);
  if (lost === null || (error instanceof OpTransportError && error.status < 500 && error.status !== 429))
    throw error;
  return lost;
};

/** One release of a Site. Every step repeats safely with the same `requestId`. */
async function sendVersion(
  ops: SiteOps,
  page: Omit<Parameters<typeof sendRelease>[0], "manifest"> & {
    readonly cardId: CardId;
    readonly manifest: Omit<ReturnType<typeof dropManifest>, "hostnames">;
  },
  pages?: ReadonlyMap<string, Blob>,
): Promise<DropResult & { missing?: Missing }> {
  const { cardId } = page;
  const result = await sendRelease(page, {
    call: async (name, input) => {
      if (name === "release.activate") ops.progress?.("Activating the verified Site");
      return dataOf(await ops.plugin(name, input));
    },
    upload: pages
      ? async (input) => {
          const data = pages.get(input.path);
          if (!data) throw new Error("Choose the original files to continue.");
          const reply = await ops.plugin("release.upload", input, data).catch(transient);
          if (typeof reply === "string") return reply;
          if (!reply.ok && "error" in reply && reply.error.code === "internal") return reply.error.message;
          dataOf(reply);
          return null;
        }
      : null,
    ...(ops.sleep && { sleep: ops.sleep }),
    progress: (sent, total) => ops.progress?.("Uploading " + sent + " of " + total),
  });
  return "missing" in result
    ? { cardIds: [cardId], missing: result.missing, notice: "Choose the original files to continue." }
    : finish(ops, cardId, result.release);
}

/** Where a try starts. `again`: an earlier one sent the request. `askId`: the approval that it waits for, if known. */
export interface SendFrom {
  readonly again?: boolean;
  readonly askId?: string | undefined;
}

/**
 * A release of a page that exists. Without `hostnames` it keeps its addresses. `live`: the version that it replaces, or
 * null for the first one.
 */
export async function sendPage(
  ops: SiteOps,
  {
    cardId,
    requestId,
    files,
    live,
  }: { cardId: CardId; requestId: string; files: SiteDrop["files"]; live?: string | null },
  pages: ReadonlyMap<string, Blob>,
  { again, askId }: SendFrom = {},
): Promise<DropResult> {
  try {
    if (again && !askId) {
      // The lost answer can name a request that somebody declined since. Sending it again would ask once more.
      const [row] = await inspect(ops, { cardId, requestId });
      if (row && !row.revision) askId = row.askId ?? undefined;
    }
    if (askId)
      await requireApproval(ops, askId as AskId, cardId).catch((error: unknown) => {
        const lost = lostAnswer(error);
        // The next try has to look at the same request again.
        throw lost === null ? error : new PendingSite(lost, [cardId], askId);
      });
    return await sendVersion(
      ops,
      { cardId, requestId, live, manifest: { key: "site", move: false, files } },
      pages,
    );
  } catch (error) {
    // Another try would replace the version that the person did not see.
    if (error instanceof Error && error.message === VERSION_REPLACED) throw error;
    throw paused(error, cardId);
  }
}

export async function sendSite(
  ops: SiteOps,
  draft: Draft,
  pages?: Map<string, Blob>,
  row?: ReleaseProgress,
): Promise<DropResult & { missing?: Missing }> {
  const { requestId } = draft.siteDrop;
  let cardId = row?.cardId;
  const key = ops.viewer ? pendingKey(ops.viewer) + requestId : null;
  if (!row && key) {
    try {
      localStorage.setItem(key, String(Date.now()));
    } catch {
      throw new Error("Allow local storage to keep a recovery reference before deploying.");
    }
  }
  try {
    if (!cardId) {
      const result = await ops.kernel("card.create", draft);
      if (
        key &&
        (result.ok ||
          "askId" in result ||
          ("error" in result && !result.error.unconfirmed && result.error.code !== "internal"))
      )
        localStorage.removeItem(key);
      if (!result.ok && "error" in result && !result.error.unconfirmed && result.error.code !== "internal")
        throw new CreationRefused(result.error.message);
      cardId = dataOf<{ cardId: CardId }>(result).cardId;
      if (!cardId) throw new Error("Card creation is unconfirmed.");
    }
    return await sendVersion(
      ops,
      { cardId, revision: row?.revision, requestId, manifest: dropManifest(draft.siteDrop) },
      pages,
    );
  } catch (error) {
    if (error instanceof CreationRefused || (!cardId && error instanceof PluginOpRefused)) throw error;
    throw paused(error, cardId);
  }
}

const paused = (error: unknown, cardId?: CardId | null) =>
  new PendingSite(
    lostAnswer(error) ?? (error instanceof Error ? error.message : "Deployment unconfirmed."),
    cardId ? [cardId] : [],
    error instanceof PendingSite ? error.askId : undefined,
  );
