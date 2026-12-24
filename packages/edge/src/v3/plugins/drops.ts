// `files.drop_offline`: one file for a machine that may be offline. The Worker streams it into R2 under
// `_drops/<placeId>/<dropId>`, never under `files/`, so a files card's publish or delete never reaches it. Only the
// daemon of that machine pulls it (`/connect/drops` of worker.ts) and acks it after the file is in its inbox. It is its
// own op beside the daemon's `beam.send`, so a Wire of `ops: ["beam.send"]` beams to a live machine and never writes R2.
import {
  EVERYONE_MEMBER_ID,
  TARGET,
  decides,
  details,
  isMachineCard,
  lost,
  sizeText,
  spanText,
  type CardId,
  type MemberId,
} from "@kitshn/core";
import { Schema } from "effect";
import {
  DROP_DEFAULT_TTL_SECONDS,
  DROP_MAX_TTL_SECONDS,
  DROP_MIN_TTL_SECONDS,
  MAX_DROP_BYTES,
  beamNameProblem,
  type DropResult,
} from "kitshn/beam";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  stillAllowed,
  type CardReader,
  type PluginOp,
} from "./contract.ts";
import type { Bucket } from "./files.ts";

/** The prefix of every drop in R2: outside `files/`, so no files card ever lists or deletes it. */
export const DROPS_PREFIX = "_drops/";
export const dropKey = (placeId: string, dropId: string) => `${DROPS_PREFIX}${placeId}/${dropId}`;

/** A drop as the queue keeps it. */
export interface QueuedDrop {
  readonly id: string;
  readonly placeId: CardId;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  readonly sender: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** The SQLite side of the drops (kernel/drops.ts `sqlDropQueue`). */
export interface DropQueue {
  /** Holds a quota slot for an upload, or throws `refused` when the machine has too many drops pending. */
  reserve(drop: QueuedDrop, now: number): void;
  /** Makes the drop visible to the daemon. False when it went meanwhile, such as by the alarm. */
  commit(dropId: string): boolean;
  forget(dropId: string): void;
  senderOf(memberId: MemberId): string;
  /** Tells the daemon of the machine to pull now, if it is connected. */
  wake(placeId: CardId): void;
}

const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * Streams `body` into R2 at `key` and checks on the way that it holds exactly `size` bytes with the SHA-256 `sha256`.
 * R2 takes a stream only with a known length, which `FixedLengthStream` gives. The caller deletes the object on a throw.
 */
async function putVerified(
  bucket: Pick<Bucket, "put">,
  key: string,
  body: ReadableStream<Uint8Array>,
  size: number,
  sha256: string,
): Promise<void> {
  const digest = new crypto.DigestStream("SHA-256");
  const hash = digest.getWriter();
  let bytes = 0;
  let problem: string | null = null;
  const check = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > size)
        throw new Error((problem = `The body has more than the ${size} bytes that it named.`));
      await hash.write(chunk);
      controller.enqueue(chunk);
    },
    async flush() {
      if (bytes !== size)
        throw new Error((problem = `The body has ${bytes} of the ${size} bytes that it named.`));
      await hash.close();
    },
  });
  const fixed = new FixedLengthStream(size);
  const [putResult, pipeResult] = await Promise.allSettled([
    bucket.put(key, fixed.readable, { httpMetadata: { contentType: "application/octet-stream" } }),
    body.pipeThrough(check).pipeTo(fixed.writable),
  ]);
  if (putResult.status === "rejected" || pipeResult.status === "rejected") {
    if (problem !== null) throw new PluginError("invalid", problem);
    throw pipeResult.status === "rejected" ? pipeResult.reason : (putResult as PromiseRejectedResult).reason;
  }
  const actual = hex(await digest.digest);
  if (actual !== sha256)
    throw new PluginError(
      "invalid",
      `The SHA-256 of the body is ${actual}, not the ${sha256} that it named.`,
    );
}

export function dropOfflineOp(
  bucket: Pick<Bucket, "put" | "delete">,
  cards: CardReader,
  queue: DropQueue,
): PluginOp {
  const check = ({ cardId, filename }: { readonly cardId: CardId; readonly filename: string }) => {
    const card = cards.get(cardId);
    if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
    // place-edge is a place with no daemon, so it would never take the file.
    if (!isMachineCard(card))
      throw new PluginError("invalid", `Card ${cardId} is no machine: only a machine takes files.`);
    const problem = beamNameProblem(filename);
    if (problem !== null) throw new PluginError("invalid", `${problem}.`);
  };
  return callOp({
    description:
      "Queue one file, sent as the raw request body, for the inbox of a machine that may be offline (at most 100 MB, kept 1h to 14d, default 7d). Its daemon takes it when it connects. Only over HTTP.",
    input: Schema.Struct({
      cardId: CardIdSchema,
      filename: Schema.String,
      size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_DROP_BYTES })),
      sha256: Sha256,
      ttlSeconds: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: DROP_MIN_TTL_SECONDS, maximum: DROP_MAX_TTL_SECONDS })),
      ),
    }),
    output: Schema.Struct({
      ok: Schema.Literal(true),
      dropId: Schema.String,
      filename: Schema.String,
      size: Schema.Number,
      sha256: Schema.String,
      expiresAt: Schema.Number,
    }),
    ...onCard("use"),
    body: "bytes",
    ask: { text: "queue the offline file {filename} ({size} bytes) for {card}" },
    shows: {
      cardId: TARGET,
      filename: decides("File"),
      size: decides("Size", (bytes: number) => sizeText(bytes)),
      ttlSeconds: details("Waits for the machine at most", (seconds: number | undefined) =>
        spanText((seconds ?? DROP_DEFAULT_TTL_SECONDS) * 1000),
      ),
      sha256: details("SHA-256"),
    },
    after: lost("Undo in History does not take the file back."),
    beforeAsk: (input) => check(input),
    async run(context, input): Promise<DropResult> {
      const { caller, now } = context;
      if (caller.memberId === EVERYONE_MEMBER_ID)
        throw new PluginError("refused", "Sign in to queue a file for a machine.");
      if (caller.preview) throw new PluginError("refused", "A pull request run cannot queue files.");
      if (context.body === null)
        throw new PluginError("invalid", "An offline drop needs the file as its body.");
      check(input);
      const drop: QueuedDrop = {
        id: crypto.randomUUID(),
        placeId: input.cardId,
        filename: input.filename,
        size: input.size,
        sha256: input.sha256,
        sender: queue.senderOf(caller.memberId),
        createdAt: now,
        expiresAt: now + (input.ttlSeconds ?? DROP_DEFAULT_TTL_SECONDS) * 1000,
      };
      queue.reserve(drop, now);
      const key = dropKey(drop.placeId, drop.id);
      try {
        await putVerified(bucket, key, context.body, drop.size, drop.sha256);
        stillAllowed(context);
        if (!queue.commit(drop.id))
          throw new PluginError("invalid", "The drop expired before its upload ended; send it again.");
      } catch (error) {
        queue.forget(drop.id);
        // A failed delete leaves an object with no row: nothing serves it, and its size counts against no quota.
        await bucket.delete(key).catch((deleteError: unknown) => {
          console.error(`v3 refused drop ${key} not deleted`, deleteError);
        });
        throw error;
      }
      queue.wake(drop.placeId);
      const { id: dropId, filename, size, sha256, expiresAt } = drop;
      return { ok: true, dropId, filename, size, sha256, expiresAt };
    },
  });
}
