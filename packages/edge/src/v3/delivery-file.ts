// The file of an event (`site.uploaded`): the machine that holds the attempt downloads it with its own service token,
// straight from the bucket. There is no link and no key: the object decides at each request, and once more right
// before the first byte, so a run or a right that ended meanwhile gets nothing.
import { DELIVERY_FILES_PATH } from "@kitshn/core";
import type { SiteUpload } from "@kitshn/core/active-site";
import type { Verify } from "./kernel/router.ts";
import { isSiteClosed } from "./shared/site-closed.ts";

export interface FileLease {
  readonly deliveryId: string;
  readonly attempt: number;
}

/** `later`: the same attempt or the next one can get the file. */
export type FileAnswer =
  | { readonly kind: "file"; readonly siteId: string; readonly uploadId: string }
  | { readonly kind: "fenced" }
  | { readonly kind: "refused" | "later"; readonly reason: string };

export interface FileKernel {
  deliveryFile(clientId: string, lease: FileLease): Promise<FileAnswer>;
  dropDeliveryFile(clientId: string, lease: FileLease): Promise<FileAnswer | { readonly kind: "dropped" }>;
}

export interface FileSources {
  /** The page answers itself. Null only when it has no such upload. */
  upload(siteId: string, uploadId: string): Promise<SiteUpload | null>;
  readonly bucket: Pick<R2Bucket, "get">;
}

const text = (message: string, status: number) =>
  new Response(message, { status, headers: { "cache-control": "no-store" } });

const LEASE = /^\/([A-Za-z0-9_-]{1,64})\/([1-9][0-9]{0,8})\/file$/;

/** The attempt that a path of `deliveryFilePath` names, or null for any other path. */
export function fileLease(pathname: string): FileLease | null {
  if (!pathname.startsWith(`${DELIVERY_FILES_PATH}/`)) return null;
  const match = LEASE.exec(pathname.slice(DELIVERY_FILES_PATH.length));
  return match === null ? null : { deliveryId: match[1]!, attempt: Number(match[2]) };
}

export async function serveDeliveryFile(
  request: Request,
  lease: FileLease,
  verify: Verify,
  kernel: FileKernel,
  sources: FileSources | null,
): Promise<Response> {
  const identity = await verify(request);
  if (identity === null) return text("Sign in with the machine's service token.", 401);
  if (identity.verifier !== "token")
    return text("Only a machine's service token gets the file of a run.", 403);
  if (request.method !== "GET") return text("Use GET.", 405);
  if (sources === null) return text("This kitshn stores no uploads.", 503);
  const clientId = identity.externalId;
  const refusal = (answer: Awaited<ReturnType<FileKernel["dropDeliveryFile"]>>) => {
    switch (answer.kind) {
      case "file":
        return null;
      case "fenced":
        return text("This machine does not hold this attempt.", 409);
      case "refused":
        return text(answer.reason, 403);
      case "later":
        return text(answer.reason, 503);
      case "dropped":
        return text("The upload was deleted, so the run ended.", 410);
    }
  };
  const first = await kernel.deliveryFile(clientId, lease);
  if (first.kind !== "file") return refusal(first)!;
  let object: R2ObjectBody | null;
  try {
    const upload = await sources.upload(first.siteId, first.uploadId);
    if (upload === null)
      return refusal(await kernel.dropDeliveryFile(clientId, lease)) ?? text("Ask again.", 503);
    object = await sources.bucket.get(upload.r2Key);
    // The page still has the upload, so this is a fault of the storage and never the end of the run.
    if (object !== null && object.size !== upload.sizeBytes) {
      await object.body.cancel();
      object = null;
    }
  } catch (error) {
    // The error can hold the key of the file, and with it its name.
    if (!isSiteClosed(error)) console.error(`v3 file of delivery ${lease.deliveryId} not read`);
    object = null;
  }
  if (object === null) return text("kitshn cannot read the file now.", 503);
  const second = refusal(await kernel.deliveryFile(clientId, lease));
  if (second !== null) {
    await object.body.cancel();
    return second;
  }
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}
