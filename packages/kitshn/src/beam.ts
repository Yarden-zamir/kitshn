// The contract of a live Session file beam: `kitshn send` (v3/send.ts) calls `beam.send`, and the built-in `beam`
// plugin of the daemon (packages/daemon/src/v3/plugins/beam.ts) writes the bytes into its inbox. Both import this file,
// so the CLI refuses a name or a size before the call that the daemon would refuse after it. Pure: no Node imports.

export const BEAM_OP = "beam.send";
/** The program name of each half of a `kitshn cp`, which runs inside a Session of `exec.run`. */
export const COPY_COMMAND = "kitshn-cp-v1";

/** The largest file of one beam: 2 GB. A Session has no cap of its own, so the daemon enforces this one. */
export const MAX_BEAM_BYTES = 2_000_000_000;

/**
 * The longest file name in UTF-8 bytes. File systems take 255; the rest leaves room for the `-<n>` that the daemon adds
 * when the name is taken.
 */
export const MAX_BEAM_NAME_BYTES = 240;

/** Characters that Windows refuses in a file name; refused everywhere, so a file can move to any machine. */
const WINDOWS_FORBIDDEN = '<>:"|?*';
/** Names that Windows keeps for devices, with any extension (`NUL.txt`, `NUL .txt`, `CONIN$`). */
const WINDOWS_DEVICES = new Set([
  "CON",
  "CONIN$",
  "CONOUT$",
  "PRN",
  "AUX",
  "NUL",
  ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`COM${n}`, `LPT${n}`]),
]);
/**
 * Control, format/zero-width, line/paragraph separator, and bidi controls that can disguise a file name or break
 * notifications. No string method tests Unicode general categories, so this one regex stays.
 */
const CONTROL_OR_BIDI = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

/** Why `name` is no safe file name for an inbox, or null. A safe name is one plain visible file name, never a path. */
export function beamNameProblem(name: string): string | null {
  if (name === "" || name === "." || name === "..") return "the file name is empty, . or ..";
  if (name.includes("/") || name.includes("\\"))
    return "the file name has a / or a \\: name a file, not a path";
  if (name.startsWith(".")) return "the file name starts with a dot: hidden files are not accepted";
  if (name.startsWith(" ")) return "the file name starts with a space";
  if (!name.isWellFormed()) return "the file name has an unpaired surrogate";
  if (new TextEncoder().encode(name).byteLength > MAX_BEAM_NAME_BYTES)
    return `the file name is longer than ${MAX_BEAM_NAME_BYTES} bytes`;
  if (CONTROL_OR_BIDI.test(name)) return "the file name has a control or invisible formatting character";
  if (Array.from(WINDOWS_FORBIDDEN).some((char) => name.includes(char)))
    return `the file name has one of ${WINDOWS_FORBIDDEN}`;
  if (name.endsWith(".") || name.endsWith(" ")) return "the file name ends with a dot or a space";
  if (WINDOWS_DEVICES.has(name.split(".")[0]!.trimEnd().toUpperCase()))
    return "the file name is a Windows device name";
  return null;
}

/** The input of `beam.send`. `cardId` is the place card of the machine that receives the file. */
export interface BeamInput {
  readonly cardId: string;
  readonly filename: string;
  readonly size: number;
  /** The SHA-256 of the file, 64 lowercase hex characters; the daemon refuses the file when its bytes differ. */
  readonly sha256?: string;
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

// ── Offline drops ────────────────────────────────────────────────────────────
// `kitshn send --offline` calls `files.drop_offline` (plugins/files.ts of the edge): the Worker keeps the file in R2
// until the daemon of the machine pulls it from `DROPS_PATH` (packages/daemon/src/v3/drops.ts) into the same inbox as
// a beam. It is its own op, so a Wire of `ops: ["beam.send"]` lets a friend beam while the machine is online and never
// reaches R2.

export const DROP_OP = "files.drop_offline";

/** The largest file of one offline drop: 100 MB. R2 and the Worker hold it, so the cap is far below a beam's. */
export const MAX_DROP_BYTES = 100_000_000;
/** A machine holds at most this many pending drops, and at most `MAX_PENDING_DROP_BYTES` of them. */
export const MAX_PENDING_DROPS = 32;
export const MAX_PENDING_DROP_BYTES = 500_000_000;

export const DROP_MIN_TTL_SECONDS = 3600;
export const DROP_MAX_TTL_SECONDS = 14 * 86_400;
export const DROP_DEFAULT_TTL_SECONDS = 7 * 86_400;

/** The routes of the daemon of the target machine: `GET` lists, `GET /<dropId>` downloads, `DELETE /<dropId>` acks. */
export const DROPS_PATH = "/connect/drops";

/** The input of `files.drop_offline`; the bytes are the raw request body. */
export interface DropInput {
  readonly cardId: string;
  readonly filename: string;
  readonly size: number;
  /** The SHA-256 of the file, 64 lowercase hex characters; the Worker refuses the file when its bytes differ. */
  readonly sha256: string;
  readonly ttlSeconds?: number;
}

export interface DropResult {
  readonly ok: true;
  readonly dropId: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  /** Milliseconds since the epoch; the Worker deletes the drop then if no daemon took it. */
  readonly expiresAt: number;
}

/** One drop of `GET /connect/drops`. */
export interface PendingDrop {
  readonly id: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  /** The name of the Member that queued it. */
  readonly sender: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}
