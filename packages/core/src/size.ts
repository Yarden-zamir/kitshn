// How a person reads a size, and the limits on files that the browser and the Worker share.

function inUnits(bytes: number, step: number, units: readonly string[]): string {
  let value = bytes;
  let unit = 0;
  // Just below a step, one decimal would already read as a whole step of the smaller unit.
  while (value >= step - 0.05 && unit < units.length - 1) {
    value /= step;
    unit += 1;
  }
  return `${Number(value.toFixed(1))} ${units[unit]}`;
}

/** Files, traffic and storage: `512 B`, `1.4 KB`, `23 MB`. A step is 1,000, as Cloudflare counts. */
export const storageText = (bytes: number) => inUnits(bytes, 1000, ["B", "KB", "MB", "GB", "TB"]);

/** Memory: `256 MiB`, `9.5 GiB`. A step is 1,024, as Docker and Linux count, so a limit of `256m` reads the same. */
export const memoryText = (bytes: number) => inUnits(bytes, 1024, ["B", "KiB", "MiB", "GiB", "TiB"]);

/** The largest upload to an Active Site. Cloudflare refuses a request body that is not much larger. */
export const MAX_UPLOAD_BYTES = 100_000_000;

/** The largest gzipped source bundle of a deploy that a machine takes. */
export const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;

/**
 * The most characters of a Worker app's module. This limit is kitshn's own: the kitshn Worker holds the whole module in
 * memory while it uploads it. Cloudflare takes 64 MiB.
 */
export const MAX_MODULE_CHARS = 10 * 1024 * 1024;

/**
 * The largest JSON input of one call by somebody who signed in. It fits an import of a Site (16 MiB) and the module of a
 * Worker app with its list of files. A file goes as raw bytes and has limits of its own.
 */
export const MAX_CALL_BYTES = 32 * 1024 * 1024;
/** The same for a call without a login (`/public/op`). It fits a row or a key of a Site of the largest size. */
export const MAX_PUBLIC_CALL_BYTES = 1024 * 1024;
/** A code and the public key of the computer that joins with it. */
export const MAX_JOIN_BYTES = 8 * 1024;
/** What a page or a program sends to one of the small routes of the map, such as muting a warning. */
export const MAX_SMALL_BODY_BYTES = 64 * 1024;
