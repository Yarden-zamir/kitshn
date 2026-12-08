// The contract of a live Session file beam: `kitshn send` (v3/send.ts) calls `beam.send`, and the built-in `beam`
// plugin of the daemon (packages/daemon/src/v3/plugins/beam.ts) writes the bytes into its inbox. Both import this file,
// so the CLI refuses a name or a size before the call that the daemon would refuse after it. Pure: no Node imports.

export const BEAM_OP = "beam.send";

/** The largest file of one beam: 2 GiB. A Session has no cap of its own, so the daemon enforces this one. */
export const MAX_BEAM_BYTES = 2 * 1024 ** 3;

/**
 * The longest file name in UTF-8 bytes. File systems take 255; the rest leaves room for the `-<n>` that the daemon adds
 * when the name is taken.
 */
export const MAX_BEAM_NAME_BYTES = 240;

/** Characters that Windows refuses in a file name; refused everywhere, so a file can move to any machine. */
const WINDOWS_FORBIDDEN = '<>:"|?*';
/** Names that Windows keeps for devices, with any extension (`NUL.txt` too). */
const WINDOWS_DEVICES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`COM${n}`, `LPT${n}`]),
]);
/**
 * Control characters, and the bidi controls that make `evil‮txt.exe` read as `evilexe.txt` in a notification.
 * No string method tests a Unicode property, so this one regex stays.
 */
const CONTROL_OR_BIDI = /[\p{Cc}\p{Bidi_Control}]/u;

/** Why `name` is no safe file name for an inbox, or null. A safe name is one plain file name, never a path. */
export function beamNameProblem(name: string): string | null {
  if (name === "" || name === "." || name === "..") return "the file name is empty, . or ..";
  if (new TextEncoder().encode(name).byteLength > MAX_BEAM_NAME_BYTES)
    return `the file name is longer than ${MAX_BEAM_NAME_BYTES} bytes`;
  if (name.includes("/") || name.includes("\\"))
    return "the file name has a / or a \\: name a file, not a path";
  if (CONTROL_OR_BIDI.test(name)) return "the file name has a control character";
  if ([...WINDOWS_FORBIDDEN].some((char) => name.includes(char)))
    return `the file name has one of ${WINDOWS_FORBIDDEN}`;
  if (name.endsWith(".") || name.endsWith(" ")) return "the file name ends with a dot or a space";
  if (WINDOWS_DEVICES.has(name.split(".")[0]!.toUpperCase())) return "the file name is a Windows device name";
  return null;
}

/** The input of `beam.send`. `cardId` is the place card of the machine that receives the file. */
export interface BeamInput {
  readonly cardId: string;
  readonly filename: string;
  readonly size: number;
  /** The SHA-256 of the file, 64 lowercase hex characters; the daemon refuses the file when its bytes differ. */
  readonly sha256?: string;
  /** False: no desktop notification on arrival. Missing: one. */
  readonly notify?: boolean;
}

/** The one JSON line that `beam.send` writes on stdout once the file is in the inbox. */
export interface BeamResult {
  readonly ok: true;
  /** The path of the file on the machine that received it. */
  readonly path: string;
  /** The name that the file got: the name that was sent, or `<stem>-<n><ext>` when that one was taken. */
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
}
