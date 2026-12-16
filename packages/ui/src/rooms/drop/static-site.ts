import {
  approvalDecision,
  AUTOMATIC_SITE_HOST,
  SITE_DROP_LIMIT,
  dropManifest,
  type CardId,
  type ReleaseProgress,
  type SiteDrop,
  type SiteRelease,
} from "@kitshn/core/client";
import { contentType } from "@kitshn/core/media";
import { isHiddenName } from "@kitshn/core/paths";
import { PluginOpRefused } from "../../lib/plugin-op.ts";
import type { PluginOpResult } from "../../lib/op.ts";
import type { SitePage } from "./deploy.ts";
import type { DropOps, DropResult } from "./types.ts";
import { SKIPPED_NAMES } from "./normalize.ts";
import { markdownPage } from "./text.ts";

type SiteOps = Omit<DropOps, "deployBundle">;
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
async function digest(data: Blob) {
  const hash = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function prepareSite(
  pages: readonly SitePage[],
  source: SiteDrop["source"],
  hostname: string | null,
  addressReview?: SiteDrop["addressReview"],
) {
  const files: SiteDrop["files"][number][] = [];
  for (const page of pages.toSorted((a, b) => (a.path < b.path ? -1 : 1))) {
    if (files.at(-1)?.path === page.path) throw new Error("The Site has duplicate paths.");
    files.push({ path: page.path, contentType: page.type, sha256: await digest(page.data) });
  }
  return {
    files,
    hostname,
    source,
    ...(addressReview ? { addressReview } : {}),
    requestId: crypto.randomUUID(),
  };
}

export function dataOf<T>(reply: PluginOpResult): T {
  if (reply.ok) return reply.data as T;
  if ("askId" in reply) throw new PendingSite("Waiting for approval.", [], reply.askId);
  throw new Error(reply.error.message);
}
export const inspect = async (ops: Pick<DropOps, "plugin">, query: { requestId?: string; cardId?: CardId }) =>
  dataOf<ReleaseProgress[]>(await ops.plugin("release.inspect", query));
export type Missing = { count: number; files: SiteDrop["files"] };
type SiteResult = DropResult & { missing?: Missing };
const missing = async (ops: Pick<DropOps, "plugin">, cardId: CardId, revision: string) =>
  dataOf<Missing>(await ops.plugin("release.missing", { cardId, revision }));

export async function selectedPages(draft: Draft, files: readonly File[]) {
  const { source, files: expected } = draft.siteDrop;
  const pages = new Map<string, Blob>();
  for (const file of files) {
    let path = "index.html";
    let data: Blob = file;
    if (source === "folder" || source === "dist") {
      path = file.webkitRelativePath.split("/").slice(1).join("/");
      if (source === "dist" && !file.webkitRelativePath.startsWith("dist/")) {
        if (!path.startsWith("dist/")) continue;
        path = path.slice(5);
      }
      if (path.split("/").some((part) => isHiddenName(part) || SKIPPED_NAMES.has(part))) continue;
    } else if (source === "markdown") data = new Blob([markdownPage(draft.name, await file.text())]);
    if (pages.has(path)) throw new Error("The selection includes a duplicate path.");
    pages.set(path, data);
  }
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
    draft.siteDrop.addressReview,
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

/** Every continuation starts with the server row, even if an old Ask still says retryExact. */
export async function resumeSite(
  ops: SiteOps,
  previous: ReleaseProgress,
  pages?: Map<string, Blob>,
): Promise<SiteResult> {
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
      row.destination?.host && AUTOMATIC_SITE_HOST.test(row.destination.host) ? row.destination.host : null,
    );
  }
  if (!row.draft) throw new Error("Continue from the original deployment client.");
  if (!row.revision && row.askId) {
    const result = await ops.kernel("ask.read", { askId: row.askId });
    const decision = approvalDecision(
      result.ok ? result.data : null,
      row.askId,
      row.cardId ? "release.deploy" : "card.create",
    );
    if (decision !== "retryExact")
      throw new PendingSite(
        decision === "pending" ? "Waiting for approval." : "Review the Ask before continuing.",
        row.cardId ? [row.cardId] : [],
        row.askId,
      );
  }
  return sendSite(ops, row.draft, pages, row);
}

function finish(ops: SiteOps, cardId: CardId, release: SiteRelease, automatic?: string | null): DropResult {
  ops.progress?.("Checking routing");
  return {
    cardIds: [cardId],
    releaseState: release.state,
    ...(automatic
      ? { route: { cardId, revision: release.revision, automatic, confirmed: release.state === "confirmed" } }
      : {}),
    notice:
      release.state === "confirmed"
        ? "Release confirmed."
        : release.state === "cleanup"
          ? "Site activated. Finish cleanup in Activity."
          : "Site activated. Kitshn is checking the address. Follow progress in Activity.",
  };
}

export async function sendSite(
  ops: SiteOps,
  draft: Draft,
  pages?: Map<string, Blob>,
  row?: ReleaseProgress,
): Promise<SiteResult> {
  const { requestId } = draft.siteDrop;
  const manifest = dropManifest(draft.siteDrop);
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
    let revision = row?.revision;
    if (!revision) {
      const staged = dataOf<SiteRelease>(await ops.plugin("release.deploy", { cardId, requestId, manifest }));
      if (staged.state !== "staging") return finish(ops, cardId, staged, manifest.addressReview?.automatic);
      revision = staged.revision;
    }
    const ref = { cardId, revision };
    const upload = async () => {
      const { cardId, revision } = ref;
      // Only the first submission owns a pristine revision. A retry may find accepted bytes.
      let left =
        !row && pages
          ? { count: manifest.files.length, files: manifest.files }
          : await missing(ops, cardId, revision);
      while (left.count) {
        if (!pages)
          return { cardIds: [cardId], missing: left, notice: "Choose the original files to continue." };
        let sent = manifest.files.length - left.count;
        for (const file of left.files) {
          const data = pages.get(file.path);
          if (!data) throw new Error("Choose the original files to continue.");
          ops.progress?.("Uploading " + ++sent + " of " + manifest.files.length);
          dataOf(await ops.plugin("release.upload", { ...ref, path: file.path }, data));
        }
        // Activation lists storage again and refuses an incomplete manifest.
        if (left.files.length === left.count) break;
        const next = await missing(ops, cardId, revision);
        if (next.count >= left.count) throw new Error("Upload unconfirmed.");
        left = next;
      }
      ops.progress?.("Activating the verified Site");
      return finish(
        ops,
        cardId,
        dataOf<SiteRelease>(await ops.plugin("release.activate", { ...ref, manifest })),
        manifest.addressReview?.automatic,
      );
    };
    // Only one tab may act on a missing-file list. A new holder reads it again after interruption.
    if (!globalThis.navigator?.locks) return await upload();
    return await navigator.locks.request(
      "kitshn.site.upload." + revision,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) throw new Error("Another tab is uploading this Site.");
        return upload();
      },
    );
  } catch (error) {
    if (error instanceof CreationRefused || (!cardId && error instanceof PluginOpRefused)) throw error;
    throw new PendingSite(
      error instanceof Error ? error.message : "Deployment unconfirmed.",
      cardId ? [cardId] : [],
      error instanceof PendingSite ? error.askId : undefined,
    );
  }
}
