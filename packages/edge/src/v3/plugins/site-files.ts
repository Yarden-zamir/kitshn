// The files of an Active Site without a browser: `site.upload_add` stores one and `site.upload_read` gives its bytes.
// Both reach any upload under any name, so they need `control`, as `site.import` and `site.export` do.
import { COPY_OP } from "../kernel/operation-references.ts";
import {
  READS,
  TARGET,
  decides,
  details,
  leftOut,
  line,
  lost,
  said,
  sizeText,
  timeText,
  type CardId,
  type MemberId,
} from "@kitshn/core";
import {
  MAX_UPLOAD_BYTES,
  ROW_ID_PATTERN,
  safeContentType,
  shownFilename,
  uploadCard,
  uploadKey,
  uploadLimitsOf,
  type ActiveConfig,
  type SiteUpload,
} from "@kitshn/core/active-site";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import { MOVES_NOW, isSiteClosed, isSiteMoving } from "../shared/site-closed.ts";
import {
  exactBody,
  releaseAttempt,
  sweepUploads,
  uploadView,
  type UploadBucket,
} from "../shared/site-router.ts";
import type { EdgeSiteBackend } from "../site/submissions.ts";
import { CardIdSchema, PluginError, callOp, onCard } from "./contract.ts";
import { CHANGES_TIME } from "./site-time.ts";

/** One answer of `site.upload_read` holds at most this many bytes of the file, so no call holds a whole file. */
export const UPLOAD_PART_BYTES = 4 * 1024 * 1024;

export interface SiteFilesConfig {
  readonly bucket: UploadBucket | null;
  readonly principalOf: (memberId: MemberId) => string | null;
  readonly activeOf: (cardId: CardId) => ActiveConfig;
  /** Checks that the Site is on the edge and open. */
  readonly backendOf: (cardId: CardId, beforeMove?: boolean) => EdgeSiteBackend;
  /** The same storage without a check, to clean up in a Site that closed or went meanwhile. */
  readonly backend: (cardId: CardId) => EdgeSiteBackend;
}

const invalid = (message: string) => new PluginError("invalid", message);
const UploadId = Schema.String.check(Schema.isPattern(ROW_ID_PATTERN));
/** One upload in the list of `site.export`. `site.upload_add` takes the same fields, so one can feed the other. */
export const Upload = Schema.Struct({
  id: Schema.String,
  filename: Schema.String,
  contentType: Schema.String,
  sizeBytes: Schema.Number,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
});

/** Only reads take it, because nothing writes into the old copy. */
export const BeforeMove = {
  beforeMove: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Read what Cloudflare keeps for 7 days after the Site moved to a machine.",
  }),
};
export const BEFORE_MOVE_SHOWN = {
  beforeMove: decides.line((old: boolean | undefined) =>
    old ? said`Reads the copy from before the move.` : [],
  ),
};

/** Says that the app is closed when it closed during the call. */
const whileOpen = <T>(run: () => Promise<T>) =>
  run().catch((error: unknown) => {
    if (isSiteMoving(error)) throw new PluginError("offline", MOVES_NOW);
    throw isSiteClosed(error) ? new PluginError("offline", CHANGES_TIME) : error;
  });

export function siteFileOps(config: SiteFilesConfig) {
  const bucketOf = () => {
    if (config.bucket === null) throw invalid("This kitshn has no BUCKET binding for uploads.");
    return config.bucket;
  };

  /** The limit of all uploads together, once the Site takes one of this size. */
  const totalFor = (cardId: CardId, sizeBytes: number) => {
    const { uploads } = config.activeOf(cardId);
    if (uploads?.enabled !== true)
      throw invalid(`The site ${cardId} takes no uploads: turn them on with site.configure first.`);
    const limits = uploadLimitsOf(uploads);
    if (sizeBytes > limits.file) throw invalid(`An upload of ${cardId} holds at most ${limits.file} bytes.`);
    return limits.total;
  };

  async function add(
    file: SiteUpload,
    sha256: string,
    body: ReadableStream<Uint8Array>,
    authorized: () => boolean,
  ) {
    const bucket = bucketOf();
    const cardId = uploadCard(file.r2Key) as CardId;
    /** The Site can go, close or stop taking files while the body arrives, so this reads the card each time. */
    const open = () => ({ total: totalFor(cardId, file.sizeBytes), backend: config.backendOf(cardId) });
    /** The body can take minutes, so each write after it asks for everything again. */
    const stillOpen = () => {
      if (authorized()) return open();
      throw new PluginError(
        "refused",
        `kitshn paused, or the access to ${cardId} ended, while the file arrived.`,
      );
    };
    const end = (absent = false) => releaseAttempt(config.backend(cardId), bucket, file.r2Key, absent);
    /** The upload that holds the ID now, or why there is none. */
    const answer = (stored: SiteUpload | "busy" | "quota" | "ended") => {
      switch (stored) {
        case "busy":
          throw invalid(`Too many uploads to ${cardId} are under way. Try again in a few minutes.`);
        case "quota":
          throw invalid(`The site ${cardId} reached its upload storage quota.`);
        case "ended":
          throw invalid(`The site ${cardId} changed while the file arrived. Send the file again.`);
      }
      const other = (["filename", "contentType", "sizeBytes", "createdBy"] as const).filter(
        (field) => stored[field] !== file[field],
      );
      if (other.length > 0)
        throw invalid(
          `The site ${cardId} holds another upload ${file.id} (${other.join(", ")}). Nothing changed.`,
        );
      return uploadView(stored);
    };

    const { backend, total } = open();
    await sweepUploads(backend, bucket);
    const staged = await backend.stageFile(file, total).catch(async (error: unknown) => {
      // The answer got lost, and nothing is in the bucket. So its place is free again.
      await end(true);
      throw error;
    });
    if (staged !== "ready") return answer(staged);
    const hash = createHash("sha256");
    const { state, stream } = exactBody(body, file.sizeBytes, hash);
    try {
      await bucket.put(file.r2Key, stream, { contentType: file.contentType, length: file.sizeBytes });
    } catch (error) {
      await end(state.short);
      if (state.short || state.seen > file.sizeBytes)
        throw invalid(
          `The body has ${state.seen > file.sizeBytes ? "more than" : `${state.seen} of`} the ${file.sizeBytes} bytes that it named.`,
        );
      console.error(`v3 site upload of ${cardId} failed`, error);
      throw new PluginError("internal", "The file did not arrive or could not be stored. Send it again.");
    }
    const digest = hash.digest("hex");
    if (digest !== sha256) {
      await end();
      throw invalid(`The SHA-256 of the body is ${digest}, not the ${sha256} that it named.`);
    }
    let now: ReturnType<typeof open>;
    try {
      now = stillOpen();
    } catch (error) {
      await end();
      throw error;
    }
    const stored = await now.backend.finishFile(file, now.total).catch(async (error: unknown) => {
      if (isSiteClosed(error)) {
        await end();
        throw error;
      }
      // The answer got lost, so the upload can be there. The same call again tells. If this one fails too, nobody knows,
      // so the object stays. Without an upload it has the record of its attempt, which a later upload cleans up.
      const again = stillOpen();
      // Reads go on in an app that moves meanwhile, and it takes no second try.
      return (await again.backend.getUpload(file.id)) ?? again.backend.finishFile(file, again.total);
    });
    // Another call with this ID was first, or a limit filled up meanwhile.
    if (typeof stored === "string" || stored.r2Key !== file.r2Key) await end();
    return answer(stored);
  }

  return {
    upload_add: callOp({
      description:
        "Store one file, sent as the raw request body, as an upload of an Active Site, also for another author and time. The same id again changes nothing, so name an id to retry safely. No event and no handler starts. Only over HTTP.",
      input: Schema.Struct({
        cardId: CardIdSchema,
        id: Schema.optionalKey(UploadId),
        filename: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
        contentType: Schema.String.check(Schema.isMaxLength(200)),
        sizeBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_UPLOAD_BYTES })),
        sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
        createdBy: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
        createdAt: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8.64e15 }))),
      }),
      output: Schema.Struct({ ...Upload.fields, url: Schema.String }),
      ...onCard("control"),
      body: "bytes",
      ask: { text: "store a file in {card}" },
      shows: {
        cardId: TARGET,
        filename: decides("Name of the file", (name: string) => {
          const stored = shownFilename(name);
          return stored === name ? said`${name}` : said`${name}, which the app stores as ${stored}`;
        }),
        sizeBytes: decides("Size", sizeText),
        createdBy: decides.line((given: string | null | undefined, _input, names) => {
          const author = given === undefined ? names.author() : given;
          if (author === null) return said`The file has no author.`;
          // The ID stands beside the name, so a text that is only like the name of a person reads differently.
          const name = names.member(author);
          return name.text === said`${author}`.text
            ? said`Author: ${author}`
            : said`Author: ${name} (${author})`;
        }),
        id: details("ID", (id: string | undefined) => (id === undefined ? said`a new one` : said`${id}`)),
        contentType: details("Type", (type: string) => said`${safeContentType(type)}`),
        sha256: details("SHA-256"),
        createdAt: details("Time of the file", (at: number | undefined) =>
          at === undefined ? said`when it arrives` : timeText(at),
        ),
      },
      after: lost("Undo in History does not take the file back."),
      beforeAsk: ({ cardId, sizeBytes }) => void totalFor(cardId, sizeBytes),
      run: ({ caller, now, body, authorized }, input) =>
        whileOpen(async () => {
          const file: SiteUpload = {
            id: input.id ?? crypto.randomUUID(),
            // Two calls can send one ID at the same time. Each writes its own object, so the later one removes only that.
            r2Key: uploadKey(input.cardId, crypto.randomUUID(), input.filename),
            filename: shownFilename(input.filename),
            contentType: safeContentType(input.contentType),
            sizeBytes: input.sizeBytes,
            createdBy: input.createdBy === undefined ? config.principalOf(caller.memberId) : input.createdBy,
            createdAt: input.createdAt ?? now,
          };
          return add(file, input.sha256, body!, authorized ?? (() => true));
        }),
    }),
    upload_read: callOp({
      description:
        "Read one upload of an Active Site as base64, in parts of at most 4 MiB. Call again with next as the offset until next is null. site.export lists the uploads.",
      input: Schema.Struct({
        cardId: CardIdSchema,
        id: UploadId,
        offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        copy: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))).annotate({
          description:
            "The entry of this file in `files` of site.export. The approvals of that copy cover it for a day.",
        }),
        ...BeforeMove,
      }),
      output: Schema.Struct({ base64: Schema.String, next: Schema.NullOr(Schema.Int) }),
      ...onCard("control"),
      read: "rule",
      ask: { text: "read the uploaded file {id} of {card}" },
      shows: {
        cardId: TARGET,
        id: decides("File"),
        offset: details("Reads from byte", (offset: number | undefined) => said`${offset ?? 0}`),
        copy: leftOut("With it, the call runs on the approvals of the copy and asks nobody."),
        ...BEFORE_MOVE_SHOWN,
      },
      after: lost("Whoever asks keeps the file."),
      several: {
        together: ["offset", "copy"],
        async find({ cardId, id, beforeMove }) {
          const file = await config.backendOf(cardId, beforeMove).getUpload(id);
          if (file === null) throw new PluginError("not-found", `No upload ${id} in ${cardId}.`);
          return {
            says: [
              line.decides(said`Name of the file: ${file.filename}`.text),
              line.decides(said`Size: ${sizeText(file.sizeBytes)}`.text),
              line.decides(said`Whoever asks can read it again for a day.`.text),
            ],
            lost: "Whoever asks gets the file, and nobody can take it back.",
            version: file.r2Key,
          };
        },
        fromCopy: ({ cardId, id, copy, beforeMove }) =>
          copy === undefined
            ? null
            : {
                op: COPY_OP,
                ticket: copy,
                of: async () => (await config.backendOf(cardId, beforeMove).getUpload(id))?.r2Key ?? null,
              },
      },
      run: (_context, { cardId, id, offset = 0, beforeMove }) =>
        whileOpen(async () => {
          if (!beforeMove) config.activeOf(cardId);
          const file = await config.backendOf(cardId, beforeMove).getUpload(id);
          if (file === null) throw new PluginError("not-found", `No upload ${id} in ${cardId}.`);
          const { sizeBytes, r2Key } = file;
          if (offset >= sizeBytes)
            throw invalid(`The upload ${id} has ${sizeBytes} bytes, so no part begins at ${offset}.`);
          const next = Math.min(offset + UPLOAD_PART_BYTES, sizeBytes);
          const object = await bucketOf().get(r2Key, { offset, length: next - offset });
          if (object === null) throw new PluginError("not-found", `The file of the upload ${id} is gone.`);
          const bytes = await new Response(object.body).arrayBuffer();
          if (bytes.byteLength !== next - offset)
            throw new PluginError("internal", `The storage did not give all of the upload ${id}. Try again.`);
          return {
            base64: Buffer.from(bytes).toString("base64"),
            next: next < sizeBytes ? next : null,
          };
        }),
    }),
  };
}
