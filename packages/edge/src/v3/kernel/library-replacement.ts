import { hex } from "./parity.ts";
import { PluginError } from "../plugins/contract.ts";
import type { libraryUpload } from "./library.ts";

interface ReplacementBucket {
  put(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: {
      sha256: string;
      httpMetadata: { contentType: string };
    },
  ): Promise<{ size: number; checksums?: Pick<R2Checksums, "sha256"> } | null>;
  delete(key: string): Promise<void>;
}

interface Replacement {
  readonly expectedRevision: number;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
}

/** Hold filesPlugin's per-card exclusion from preparation through this promise, including cleanup.
 * Recheck the original caller, destination and audience synchronously. Only an explicit true permits the switch.
 */
export async function replaceLibraryFile(
  upload: NonNullable<ReturnType<typeof libraryUpload>>,
  bucket: ReplacementBucket,
  body: ReadableStream<Uint8Array>,
  { expectedRevision, size, sha256, contentType }: Replacement,
  recheck: () => boolean,
) {
  if (upload.revision !== expectedRevision || !upload.isCurrent())
    throw new PluginError("refused", "The library file changed. Review its current revision.");
  if (!Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/.test(sha256))
    throw new PluginError("invalid", "Invalid replacement size or SHA-256.");

  // A rejected put can mean a checksum mismatch or a lost reply. We have no receipt to clean up.
  let written;
  try {
    written = await bucket.put(upload.key, body, { sha256, httpMetadata: { contentType } });
  } catch {
    throw new PluginError("refused", "R2 could not confirm the upload. Check the connection and SHA-256.");
  }
  if (!written) throw new PluginError("invalid", "R2 did not store the replacement.");
  try {
    const digest = written.checksums?.sha256;
    if (written.size !== size || !digest || hex(new Uint8Array(digest)) !== sha256)
      throw new PluginError("invalid", "R2 did not confirm the replacement size and SHA-256.");
    if (recheck() !== true || !upload.activate(size, contentType))
      throw new PluginError("refused", "The file or its access changed during upload.");
  } catch (error) {
    // Never enqueue a delete by slot name. The next upload may immediately reuse this key.
    if (upload.isCurrent()) {
      try {
        await bucket.delete(upload.key);
      } catch {
        throw new PluginError(
          "refused",
          "Replacement failed. Inactive bytes may remain until the next upload.",
        );
      }
    }
    throw error;
  }
  return {
    key: upload.key,
    revision: expectedRevision + 1,
    ...(upload.address ? { address: upload.address } : {}),
  };
}
