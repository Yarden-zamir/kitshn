const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** `512 B`, `1.4 KB`, `23 MB`: a step is 1,000, as in the numbers of Cloudflare. */
export function bytesText(bytes: number): string {
  let value = bytes;
  let unit = 0;
  // From 999.95 on, one decimal would read as 1000 of the smaller unit.
  while (value >= 999.95 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${Number(value.toFixed(1))} ${UNITS[unit]}`;
}
