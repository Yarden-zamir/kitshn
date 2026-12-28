// Replaced once in the bundled Worker, after fingerprinting. Older installers only bind KITSHN_VERSION.
export const DAEMON_STAMP = "__KITSHN_DAEMON_RELEASE__";

/** Replaced when the files of the release are there: `<SHA-256> <file>` of each daemon and of the CLI, with commas. */
export const SUMS_STAMP = "__KITSHN_RELEASE_SUMS__";

/** The SHA-256 of each file that this stamp names. A Worker without a release, as in a test, names none. */
export const sumsOf = (stamp: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    stamp.split(",").flatMap((line) => {
      const [sum = "", name] = line.split(" ");
      return name && /^[0-9a-f]{64}$/.test(sum) ? [[name, sum]] : [];
    }),
  );
