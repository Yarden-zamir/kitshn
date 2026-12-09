// `kitshn send <path> <machine>`: one file into the inbox of a machine that is online, over a live Session
// (`beam.send`, plugins/beam.ts of the daemon). Nothing goes through R2; the machine must be online.
// `--offline` queues the file in kitshn instead (`files.drop_offline`), for at most `--ttl`, and the daemon of the
// machine takes it into the same inbox when it connects.
import { createHash } from "node:crypto";
import { createReadStream, openAsBlob, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  BEAM_OP,
  DROP_DEFAULT_TTL_SECONDS,
  DROP_MAX_TTL_SECONDS,
  DROP_MIN_TTL_SECONDS,
  DROP_OP,
  MAX_BEAM_BYTES,
  MAX_DROP_BYTES,
  type BeamInput,
  type BeamResult,
  type DropInput,
  beamNameProblem,
} from "../beam.ts";
import { fail } from "../cli-error.ts";
import { EXIT, callData, dataOf, isRecord, usage, type CliIo } from "./common.ts";
import { expiresInMs } from "./recipe.ts";
import { grantOf, machineOf, openSession, sessionRoute, stderrOf, type Remote } from "./remote.ts";
import { pumpJob, sessionKey } from "./session.ts";
import { bytesText } from "./stats.ts";

const MIB = 1024 * 1024;
/** A file at least this large prints a progress line at each tenth. */
const PROGRESS_BYTES = 16 * MIB;

const sizeText = (bytes: number) => (bytes < MIB ? `${bytes} bytes` : bytesText(bytes));

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest("hex");
}

/** The bytes of the file, with a progress line on stderr at each tenth of a large file. */
async function* fileBytes(
  path: string,
  size: number,
  filename: string,
  io: CliIo,
): AsyncGenerator<Uint8Array> {
  let sent = 0;
  let shown = 0;
  for await (const chunk of createReadStream(path)) {
    yield chunk as Uint8Array;
    sent += (chunk as Uint8Array).byteLength;
    const tenth = Math.floor((sent / size) * 10);
    if (size >= PROGRESS_BYTES && tenth > shown && tenth < 10) {
      shown = tenth;
      io.err(`kitshn: sent ${tenth * 10}% of ${filename} (${sizeText(sent)} of ${sizeText(size)})`);
    }
  }
}

const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu;
const safeText = (text: string) => text.replace(CONTROL_CHARS, "?");

/** The result line of `beam.send`, or a failure that names what came instead. */
function resultOf(stdout: string, machine: string): BeamResult {
  let result: unknown;
  try {
    result = JSON.parse(stdout);
  } catch {
    return fail(`${machine} answered no result for ${BEAM_OP}: ${safeText(stdout.slice(0, 200))}`);
  }
  if (
    isRecord(result) &&
    result["ok"] === true &&
    typeof result["path"] === "string" &&
    typeof result["filename"] === "string"
  )
    return result as unknown as BeamResult;
  return fail(`${machine} answered no result for ${BEAM_OP}: ${safeText(stdout.slice(0, 200))}`);
}

/** `--ttl` of an offline drop in seconds: `1h` to `14d`. */
export function dropTtlOf(text: string): number {
  let ms: number;
  try {
    ms = expiresInMs(text);
  } catch {
    return usage(`--ttl takes a duration such as 1h, 2d or 7d, not ${text}.`);
  }
  const seconds = ms / 1000;
  if (seconds < DROP_MIN_TTL_SECONDS || seconds > DROP_MAX_TTL_SECONDS)
    return usage(`--ttl of send --offline takes 1h to 14d, not ${text}.`);
  return seconds;
}

/** A whole number of days, hours or minutes, as `--ttl` takes it. */
const ttlText = (seconds: number) =>
  seconds % 86_400 === 0
    ? `${seconds / 86_400}d`
    : seconds % 3600 === 0
      ? `${seconds / 3600}h`
      : `${seconds / 60}m`;

export interface SendFlags {
  /** The file name on the machine; missing, the name of the local file. */
  readonly name?: string | undefined;
  /** Queue the file in kitshn until the machine connects (`files.drop_offline`). */
  readonly offline: boolean;
  /** How long an offline drop waits; only with `offline`. */
  readonly ttl?: string | undefined;
}

export async function send(remote: Remote, path: string, target: string, flags: SendFlags) {
  const { io } = remote;
  const local = resolve(io.cwd, path);
  let size: number;
  try {
    const stat = statSync(local);
    if (stat.isDirectory())
      return usage(
        `${path} is a folder: kitshn send sends one file. Use kitshn cp ${path} <machine>:<folder>.`,
      );
    if (!stat.isFile()) return usage(`${path} is no regular file.`);
    size = stat.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return usage(`No file at ${path}.`);
    throw error;
  }
  const filename = flags.name ?? basename(local);
  const problem = beamNameProblem(filename);
  if (problem !== null) return usage(`${problem}: ${JSON.stringify(filename)}. Name the file with --name.`);
  if (flags.offline) return sendOffline(remote, { local, path, target, filename, size, ttl: flags.ttl });
  if (flags.ttl !== undefined) return usage("--ttl goes with send --offline.");
  if (size > MAX_BEAM_BYTES)
    return usage(`${path} has ${sizeText(size)}: kitshn send takes at most ${sizeText(MAX_BEAM_BYTES)}.`);
  const route = await sessionRoute(remote);
  const machine = await machineOf(remote.client, target);
  if (!machine.connected)
    return fail(`${machine.name} is offline: pass --offline to queue the file until it reconnects.`);
  // The hash comes before the call, so the Pass of the answer opens well within its 60 s.
  const sha256 = await sha256Of(local);
  const key = await sessionKey();
  const input: BeamInput & { readonly key: string } = {
    cardId: machine.placeId,
    filename,
    size,
    sha256,
    key: key.thumbprint,
  };
  const answer = await remote.client.call(BEAM_OP, input);
  if (!answer.ok && "error" in answer && answer.error.code === "not-found")
    return fail(
      `${machine.name} offers no ${BEAM_OP}: it went offline, or its daemon is older than kitshn send. Update kitshn on it.`,
    );
  const session = await openSession(
    remote,
    grantOf(BEAM_OP, dataOf(remote.client, BEAM_OP, answer)),
    key,
    route,
  );
  const stdout: Uint8Array[] = [];
  const exit = await pumpJob(session, {
    stdout: (bytes) => void stdout.push(bytes),
    stderr: stderrOf(io),
    stdin: fileBytes(local, size, filename, io),
  });
  if (exit.error !== undefined || exit.code !== 0)
    return fail(
      `${machine.name} did not take ${filename}: ${exit.error ?? `the op ended with code ${exit.code}`}.`,
    );
  const result = resultOf(new TextDecoder().decode(Buffer.concat(stdout)), machine.name);
  io.out(`Sent ${safeText(result.filename)} (${sizeText(size)}) -> ${machine.name}:${safeText(result.path)}`);
  return EXIT.ok;
}

/** `kitshn send --offline`: the file goes to kitshn now, and to the machine when its daemon connects. */
async function sendOffline(
  remote: Remote,
  file: {
    readonly local: string;
    readonly path: string;
    readonly target: string;
    readonly filename: string;
    readonly size: number;
    readonly ttl: string | undefined;
  },
) {
  const { io } = remote;
  if (file.size > MAX_DROP_BYTES)
    return usage(
      `${file.path} has ${sizeText(file.size)}: send --offline takes at most ${sizeText(MAX_DROP_BYTES)}. Send it live while the machine is online.`,
    );
  const ttlSeconds = file.ttl === undefined ? DROP_DEFAULT_TTL_SECONDS : dropTtlOf(file.ttl);
  const machine = await machineOf(remote.client, file.target);
  const input: DropInput = {
    cardId: machine.placeId,
    filename: file.filename,
    size: file.size,
    sha256: await sha256Of(file.local),
    ttlSeconds,
  };
  if (file.size >= PROGRESS_BYTES) io.err(`kitshn: uploading ${file.filename} (${sizeText(file.size)})...`);
  const data = await callData(remote.client, DROP_OP, input, { body: await openAsBlob(file.local) });
  const dropId = isRecord(data) && typeof data["dropId"] === "string" ? data["dropId"] : null;
  if (dropId === null) return fail(`${DROP_OP} answered with no drop id.`);
  io.out(
    `Queued ${safeText(file.filename)} (${sizeText(file.size)}) for ${machine.name} (expires in ${ttlText(ttlSeconds)}, drop ${safeText(dropId)})`,
  );
  return EXIT.ok;
}
