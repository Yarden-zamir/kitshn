// The `files` edge plugin: `site` cards on the edge in R2 with an `r2` exposure, the op `delete`, and `drop_offline`
// (drops.ts), which queues a file for a machine. A release (kernel/release.ts) puts files online. The objects below
// `files/<card>/` are from before that, and serve until the first release of their card.
import { siteFilePrefix } from "../kernel/site-file.ts";
import { revisionPrefix } from "../kernel/release-store.ts";
import { isRelativePath } from "@kitshn/core/paths";
import { UPLOADS_DIR } from "@kitshn/core/active-site";
import type { CardId } from "@kitshn/core";
import { HOSTNAME } from "../../../../daemon/src/v3/protocol.ts";
import { Schema } from "effect";
import { PLACE_EDGE_ID, capabilityConfig, siteFile, lost, TARGET, decides, said } from "@kitshn/core";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCardAlone,
  readWorkload,
  type PluginCard,
  type CardReader,
  type Plugin,
  stillAllowed,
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
  /** Runs before each batch. An error stops it there. */
  before?: () => void,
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
  for (let start = 0; start < keys.length; start += DELETE_BATCH) {
    before?.();
    await bucket.delete(keys.slice(start, start + DELETE_BATCH));
  }
}

export interface FilesConfig {
  readonly bucket: Bucket;
  readonly cards: CardReader;
  /** The live release of a site; `""`: no file arrived yet. */
  readonly revision?: (cardId: CardId) => string | null;
  /** Every file of this card is gone. */
  readonly deleted?: (cardId: CardId) => void;
  /** The queue of `drop_offline`; missing turns that op off. */
  readonly drops?: DropQueue;
}

export function filesPlugin(config: FilesConfig): Plugin {
  const { bucket } = config;

  /** A site card on the edge that no release has: a site on a machine keeps its files there (`MachineSiteBackend`). */
  function edgeSite(cardId: CardId) {
    const { card } = readWorkload(config.cards, cardId, FILES_DRIVERS, FilesData);
    if (card.placeId !== PLACE_EDGE_ID)
      throw new PluginError(
        "invalid",
        `The site ${cardId} runs on a machine: deploy it with release.deploy.`,
      );
    if (config.revision?.(cardId) && siteFile(card) === null)
      throw new PluginError("invalid", "This Site uses immutable releases. Use release.deploy.");
    return card;
  }

  /** The object key of a path on a card: a single-file site has one object and takes no path. */
  function objectOf(cardId: CardId, path: string): string {
    if (siteFile(edgeSite(cardId)) !== null)
      throw new PluginError("invalid", "A single-file site has one object; send no path.");
    if (!isRelativePath(path))
      throw new PluginError("invalid", `${JSON.stringify(path)} is not a relative path.`);
    // The uploads of an Active Site have their own records and retention.
    if (path.startsWith(UPLOADS_DIR))
      throw new PluginError("invalid", `A site path may not start with ${UPLOADS_DIR}: kitshn keeps it.`);
    return cardPrefix(cardId) + path;
  }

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
        const workload = capabilityConfig(card, "workload");
        // The address of an app opens with its first release. Any other Site says that no file arrived yet.
        if (revision === "" && workload?.["appKey"] !== undefined) return [];
        return siteHostnames(Schema.decodeUnknownSync(FilesData)(workload)).map((hostname) => ({
          hostname,
          target: {
            kind: "r2",
            prefix: revision ? revisionPrefix(card.id, revision) : cardPrefix(card.id),
          },
          offlineFallback: false,
        }));
      },
    },
    ops: {
      /** `path: null` deletes every object of the card. */
      delete: callOp({
        description: "Delete one file of a files card, or with path null every file of the card.",
        input: Schema.Struct({ cardId: CardIdSchema, path: Schema.NullOr(Schema.String) }),
        output: Schema.Struct({}),
        ...onCardAlone("control"),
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
        async run(context, input) {
          const allowed = () => stillAllowed(context);
          if (input.path === null) {
            edgeSite(input.cardId);
            const prefix = cardPrefix(input.cardId);
            // Active Site uploads live under `_uploads/` with their own DO metadata and 7-day retention.
            await deletePrefix(bucket, prefix, `${prefix}${UPLOADS_DIR}`, allowed);
            await deletePrefix(bucket, siteFilePrefix(input.cardId), undefined, allowed);
            allowed();
            config.deleted?.(input.cardId);
          } else await bucket.delete(objectOf(input.cardId, input.path));
          return {};
        },
      }),
      ...(config.drops === undefined
        ? {}
        : { drop_offline: dropOfflineOp(bucket, config.cards, config.drops) }),
    },
  };
}
