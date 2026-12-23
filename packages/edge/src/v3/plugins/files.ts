// The `files` edge plugin: `site` cards on the edge in R2 with an `r2` exposure, the ops `publish` and `delete`, and
// `drop_offline` (drops.ts), which queues a file for a machine.
// Imported files retain two library slots. Ordinary files and mutable sites replace their object in place. A verified
// first publication of an ordinary file stays hidden until activation (kernel/site-file.ts).
import { replaceLibraryFile } from "../kernel/library-replacement.ts";
import { discardStaged, publishFirstFile, type SiteFileWrites } from "../kernel/site-file.ts";
import type { libraryUpload } from "../kernel/library.ts";
import { revisionPrefix } from "../kernel/release-store.ts";
import { isRelativePath } from "@kitshn/core/paths";
import { RESERVED_UPLOAD_PREFIX, UPLOADS_DIR } from "@kitshn/core/active-site";
import type { CardId } from "@kitshn/core";
import { HOSTNAME } from "../../../../daemon/src/v3/protocol.ts";
import { Schema } from "effect";
import {
  PLACE_EDGE_ID,
  capabilityConfig,
  siteFile,
  workloadDriver,
  BY_CALL,
  lost,
  TARGET,
  decides,
  deciding,
  detail,
  details,
  parts,
  said,
  sizeText,
} from "@kitshn/core";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  readWorkload,
  type PluginCard,
  type CardReader,
  type Plugin,
} from "./contract.ts";
import { dropOfflineOp, type DropQueue } from "./drops.ts";

/** The workload drivers whose bytes live in R2 below `files/<cardId>/` (a `site` on `place-edge`). */
const FILES_DRIVERS = ["site"] as const;

/** The R2 calls of the plugin. An `R2Bucket` is one (`r2Bucket` checks it); tests pass a fake. */
export interface Bucket {
  put(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: { readonly sha256?: string; readonly httpMetadata: { readonly contentType: string } },
  ): Promise<{ readonly size: number; readonly checksums?: Pick<R2Checksums, "sha256"> } | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { readonly prefix: string; readonly limit?: number; readonly cursor?: string }): Promise<{
    readonly objects: readonly { readonly key: string }[];
    readonly truncated: boolean;
    readonly cursor?: string;
  }>;
}

export const r2Bucket = (bucket: R2Bucket): Bucket => bucket;

/** A DNS name in any case: no path, port or scheme, so it never names a path app of Access (K-415). */
const Hostname = Schema.String.check(Schema.isPattern(new RegExp(HOSTNAME.source, "i")));
const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/** `file`: the one object name of a `site` in single-file mode (`siteFile`). */
export const FilesData = Schema.Struct({
  hostname: Schema.optionalKey(Schema.NullOr(Hostname)),
  /** Every address of the site; a first deploy (`deploy.ensure_card`) and a preview write this list. */
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMaxLength(5))),
  file: Schema.optionalKey(Name),
});

/** The addresses of a site: `hostnames`, else its one `hostname`. */
export const siteHostnames = (data: typeof FilesData.Type): readonly string[] =>
  data.hostnames ?? (data.hostname === null || data.hostname === undefined ? [] : [data.hostname]);

/** All objects of a card live under one prefix, which is also the target of its exposure. */
export const cardPrefix = (cardId: CardId) => `files/${cardId}/`;

function checkPath(path: string): string {
  if (!isRelativePath(path))
    throw new PluginError("invalid", `${JSON.stringify(path)} is not a relative path.`);
  return path;
}

/** R2 deletes at most this many keys in one call. */
const DELETE_BATCH = 1000;

/**
 * Deletes every object below `prefix`, optionally skipping keys under `excludePrefix`. Lists every key first, so a
 * delete never moves the list under its cursor.
 */
export async function deletePrefix(
  bucket: Pick<Bucket, "list" | "delete">,
  prefix: string,
  excludePrefix?: string,
): Promise<void> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
    for (const object of page.objects) {
      if (excludePrefix !== undefined && object.key.startsWith(excludePrefix)) continue;
      keys.push(object.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  for (let start = 0; start < keys.length; start += DELETE_BATCH)
    await bucket.delete(keys.slice(start, start + DELETE_BATCH));
}

/** A prefix listing is valid only if no mutable publication overlapped it. */
export class SitePublications {
  private readonly writing = new Map<CardId, number>();
  private readonly versions = new Map<CardId, number>();

  async publish<T>(id: CardId, write: () => Promise<T>) {
    const version = (this.versions.get(id) ?? 0) + 1;
    this.versions.set(id, version);
    this.writing.set(id, (this.writing.get(id) ?? 0) + 1);
    try {
      return await write();
    } finally {
      const remaining = this.writing.get(id)! - 1;
      if (remaining) this.writing.set(id, remaining);
      else this.writing.delete(id);
    }
  }

  async check(bucket: Pick<Bucket, "list"> | null, id: CardId) {
    const version = this.versions.get(id);
    if (!bucket || this.writing.has(id)) return () => false;
    try {
      const page = await bucket.list({ prefix: cardPrefix(id), limit: 1 });
      return () => !page.truncated && page.objects.length === 0 && version === this.versions.get(id);
    } catch {
      return () => false;
    }
  }
}

export interface FilesConfig {
  readonly publications?: SitePublications;
  /** A file of this card arrived. */
  readonly arrived?: (id: CardId) => void;
  readonly library?: (id: CardId) => ReturnType<typeof libraryUpload>;
  /** The write record of an ordinary single-file Site. Missing turns off verified first publication. */
  readonly siteFile?: (id: CardId) => SiteFileWrites;
  readonly bucket: Bucket;
  readonly cards: CardReader;
  readonly revision?: (cardId: CardId) => string | null;
  /** The queue of `drop_offline`; missing turns that op off. */
  readonly drops?: DropQueue;
}

export function siteDestinations(config: Pick<FilesConfig, "cards" | "revision">) {
  /** A site card on the edge: a site on a machine keeps its files on that machine (`MachineSiteBackend`). */
  function edgeSite(cardId: CardId) {
    // Only release.deploy may move a Worker or Compose card to a Site.
    const card = config.cards.get(cardId);
    const driver = card === null ? null : workloadDriver(card);
    if (driver === "cf-worker" || driver === "compose")
      throw new PluginError(
        "invalid",
        `${cardId} runs a ${driver} app, not a site. A recipe app with card set never moves its card: remove card from the app so that its deploy moves the card to a site, or name a site card.`,
      );
    const read = readWorkload(config.cards, cardId, FILES_DRIVERS, FilesData);
    if (read.card.placeId !== PLACE_EDGE_ID)
      throw new PluginError(
        "invalid",
        `The site ${cardId} runs on a machine: deploy it with release.deploy.`,
      );
    if (config.revision?.(cardId) != null && siteFile(read.card) === null)
      throw new PluginError("invalid", "This Site uses immutable releases. Use release.deploy.");
    return read;
  }

  /** The object key of a path on a card: a single-file site has one object and takes no path, a site needs one. */
  function destination(
    cardId: CardId,
    path: string | null,
  ): { key: string; file?: string; address?: string } {
    const { card, data } = edgeSite(cardId);
    const file = siteFile(card);
    if (file !== null) {
      if (path !== null) throw new PluginError("invalid", "A single-file site has one object; send no path.");
      const [hostname] = siteHostnames(data);
      return {
        key: `${cardPrefix(cardId)}${checkPath(file)}`,
        file,
        ...(hostname ? { address: `https://${hostname}/${encodeURIComponent(file)}` } : {}),
      };
    }
    if (path === null) throw new PluginError("invalid", "A site card needs the path of the object.");
    // The runtime routes of an Active Site live below `/_kitshn/` and its uploads below `_uploads/`, so no static
    // file may shadow or overwrite them.
    for (const reserved of [RESERVED_UPLOAD_PREFIX, UPLOADS_DIR])
      if (path.startsWith(reserved) || path.startsWith(`/${reserved}`))
        throw new PluginError("invalid", `A site path may not start with ${reserved}: kitshn keeps it.`);
    return { key: `${cardPrefix(cardId)}${checkPath(path)}` };
  }

  return { edgeSite, destination };
}
export const publishGate = onCard("control");
export const publishContentType = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export function filesPlugin(config: FilesConfig): Plugin {
  const { bucket } = config;
  // One owner per card through the R2 write or prefix deletion.
  const pending = new Set<CardId>();
  async function exclusive<T>(id: CardId, change: () => Promise<T>) {
    if (pending.has(id))
      throw new PluginError("refused", "A file change is in progress. Retry after it finishes.");
    pending.add(id);
    try {
      return await change();
    } finally {
      pending.delete(id);
    }
  }

  const { edgeSite, destination } = siteDestinations(config);
  const look = (cardLook: "file" | "site", title: string, icon: string) => ({
    look: cardLook,
    title,
    icon,
    summarize(card: PluginCard) {
      const [hostname] = siteHostnames(
        Schema.decodeUnknownSync(FilesData)(capabilityConfig(card, "workload")),
      );
      return {
        status: "unknown" as const,
        facts: hostname === undefined ? [] : [{ label: "Address", value: hostname }],
      };
    },
  });

  const contentType = publishContentType;
  const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
  return {
    kind: "files",
    // `file` is the look of a site in single-file mode (`cardLook`); both are the same `site` workload.
    cards: [look("file", "File", "file"), look("site", "Site", "globe")],
    exposures: {
      kinds: ["r2"],
      desired(card) {
        // A site on a machine serves from its daemon: its exposure is the machine's tunnel, not R2.
        if (card.placeId !== PLACE_EDGE_ID) return [];
        const revision = siteFile(card) === null ? config.revision?.(card.id) : null;
        if (revision === "") return [];
        return siteHostnames(Schema.decodeUnknownSync(FilesData)(capabilityConfig(card, "workload"))).map(
          (hostname) => ({
            hostname,
            target: {
              kind: "r2",
              prefix: revision ? revisionPrefix(card.id, revision) : cardPrefix(card.id),
            },
            offlineFallback: false,
          }),
        );
      },
    },
    ops: {
      /**
       * Streams the raw request body into R2. R2 needs the length of a stream: the kernel passes the body of an upload
       * request with a Content-Length.
       */
      publish: callOp({
        description: "Upload one file, sent as the raw request body, to a files card. Only over HTTP.",
        input: Schema.Union([
          Schema.Struct({ cardId: CardIdSchema, path: Schema.NullOr(Schema.String), contentType }),
          Schema.Struct({
            cardId: CardIdSchema,
            contentType,
            replacement: Schema.Struct({
              expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
              binding: digest,
              size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
              sha256: digest,
            }),
          }),
        ]),
        output: Schema.Struct({
          key: Schema.String,
          address: Schema.optionalKey(Schema.String),
          revision: Schema.optionalKey(Schema.Number),
        }),
        ...publishGate,
        body: "bytes",
        shows: {
          cardId: TARGET,
          path: decides("File", (path: string | null | undefined) =>
            path === undefined ? null : path === null ? said`the file that the page shows` : said`${path}`,
          ),
          replacement: parts(
            (
              file:
                | { readonly expectedRevision: number; readonly size: number; readonly sha256: string }
                | undefined,
            ) =>
              file === undefined
                ? []
                : [
                    deciding(
                      file.expectedRevision === 0
                        ? said`Adds the first version of the file.`
                        : said`Replaces the file.`,
                    ),
                    deciding(said`Size: ${sizeText(file.size)}`),
                    detail(said`SHA-256: ${file.sha256}`),
                  ],
          ),
          contentType: details("Type"),
        },
        after: (input) =>
          "replacement" in input && input.replacement.expectedRevision === 0
            ? BY_CALL
            : lost("Undo in History does not bring the replaced file back."),
        async run(context, input) {
          const written = await upload();
          config.arrived?.(input.cardId);
          return written;
          async function upload() {
            if (context.body === null)
              throw new PluginError("invalid", "A publish needs the file as its body.");
            if ("replacement" in input) {
              const body = context.body;
              const { cardId, replacement } = input;
              return exclusive(cardId, async () => {
                const upload = config.library?.(cardId);
                if (!upload) {
                  const target = destination(cardId, null);
                  const writes = config.siteFile?.(cardId);
                  if (!writes || target.file === undefined || !context.canActivate?.())
                    throw new PluginError(
                      "refused",
                      "The file or its access changed. Review the destination again.",
                    );
                  return publishFirstFile(
                    bucket,
                    writes,
                    body,
                    {
                      ...replacement,
                      key: target.key,
                      ...(target.address ? { address: target.address } : {}),
                      contentType: input.contentType,
                    },
                    context.canActivate,
                  );
                }
                if (!context.canActivate?.() || destination(cardId, null).file !== upload.fileName)
                  throw new PluginError(
                    "refused",
                    "The file or its access changed. Review the destination again.",
                  );
                return replaceLibraryFile(
                  upload,
                  bucket,
                  body,
                  { ...replacement, contentType: input.contentType },
                  context.canActivate,
                );
              });
            }
            const { key, file, address } = destination(input.cardId, input.path);
            const library = file === undefined ? null : config.library?.(input.cardId);
            const options = { httpMetadata: { contentType: input.contentType } };
            if (!library) {
              const body = context.body;
              const writes = file === undefined ? undefined : config.siteFile?.(input.cardId);
              if (writes)
                return exclusive(input.cardId, async () => {
                  await discardStaged(bucket, writes);
                  writes.bump();
                  await bucket.put(writes.key(key), body, options);
                  return address ? { key, address } : { key };
                });
              const write = () => bucket.put(key, body, options);
              if (file === undefined && config.publications)
                await config.publications.publish(input.cardId, write);
              else await write();
              return address ? { key, address } : { key };
            }
            if (file !== library.fileName)
              throw new PluginError("invalid", "The file name differs from the library item.");
            const body = context.body;
            return exclusive(input.cardId, async () => {
              const written = await bucket.put(library.key, body, options);
              if (
                !written ||
                destination(input.cardId, null).key !== key ||
                !library.activate(written.size, input.contentType)
              )
                throw new PluginError("invalid", "The library item changed during upload.");
              return library.address ? { key: library.key, address: library.address } : { key: library.key };
            });
          }
        },
      }),
      /** `path: null` deletes every object of the card. */
      delete: callOp({
        description: "Delete one file of a files card, or with path null every file of the card.",
        input: Schema.Struct({ cardId: CardIdSchema, path: Schema.NullOr(Schema.String) }),
        output: Schema.Struct({}),
        ...onCard("control"),
        lowersAccess: true,
        shows: {
          cardId: TARGET,
          path: decides.line((path: string | null) =>
            path === null
              ? said`Deletes every file of the app. The files that its visitors uploaded stay.`
              : said`Deletes the file: ${path}`,
          ),
        },
        after: lost("Undo in History does not bring a file back."),
        async run(_context, input) {
          if (input.path === null) {
            edgeSite(input.cardId);
            const prefix = cardPrefix(input.cardId);
            const writes = config.siteFile?.(input.cardId);
            // Active Site uploads live under `_uploads/` with their own DO metadata and 7-day retention.
            await exclusive(input.cardId, async () => {
              await deletePrefix(bucket, prefix, `${prefix}${UPLOADS_DIR}`);
              if (writes) {
                await deletePrefix(bucket, writes.prefix);
                writes.deleted();
              }
            });
          } else await bucket.delete(destination(input.cardId, input.path).key);
          return {};
        },
      }),
      ...(config.drops === undefined
        ? {}
        : { drop_offline: dropOfflineOp(bucket, config.cards, config.drops) }),
    },
  };
}
