// `kitshn send <path> <machine>`: one file into the inbox of a machine that is online, over a live Session
// (`beam.send`, plugins/beam.ts of the daemon). Nothing goes through R2; the machine must be online.
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { BEAM_OP, MAX_BEAM_BYTES, type BeamInput, type BeamResult, beamNameProblem } from "../beam.ts";
import { fail } from "../cli-error.ts";
import { EXIT, dataOf, isRecord, usage, type CliIo } from "./common.ts";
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

/** `name`: the file name on the machine; missing, the name of the local file. */
export async function send(remote: Remote, path: string, target: string, name: string | undefined) {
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
  const filename = name ?? basename(local);
  const problem = beamNameProblem(filename);
  if (problem !== null) return usage(`${problem}: ${JSON.stringify(filename)}. Name the file with --name.`);
  if (size > MAX_BEAM_BYTES)
    return usage(`${path} has ${sizeText(size)}: kitshn send takes at most ${sizeText(MAX_BEAM_BYTES)}.`);
  const route = await sessionRoute(remote);
  const machine = await machineOf(remote.client, target);
  if (!machine.connected)
    return fail(`${machine.name} is offline: kitshn send needs the machine online. Try again when it is.`);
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
