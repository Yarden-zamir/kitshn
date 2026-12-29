// `kitshn send <path> <machine>`: one file into the inbox of a machine that is online, over a live Session
// (`beam.send`, plugins/beam.ts of the daemon). Nothing goes through R2; the machine must be online.
// `--offline` queues the file in kitshn instead (`files.drop_offline`), for at most `--ttl`, and the daemon of the
// machine takes it into the same inbox when it connects.
import { open } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  createReadStream,
  openAsBlob,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  BEAM_OP,
  COPY_COMMAND,
  DROP_DEFAULT_TTL_SECONDS,
  DROP_OP,
  MAX_BEAM_BYTES,
  MAX_DROP_BYTES,
  type BeamInput,
  type BeamResult,
  type DropInput,
  beamNameProblem,
} from "../beam.ts";
import { storageText } from "@kitshn/core/client";
import { fail } from "../cli-error.ts";
import { EXIT, callData, dataOf, isRecord, safeText, usage, type CliIo } from "./common.ts";
import { dropTtlOf } from "./syntax.ts";
export { dropTtlOf } from "./syntax.ts";
import { grantOf, machineOf, openSession, sessionRoute, stderrOf, type Remote } from "./remote.ts";
import { pumpJob, sessionKey } from "./session.ts";

/** A file at least this large prints a progress line at each tenth. */
const PROGRESS_BYTES = 16 * 1024 * 1024;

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
      io.err(`kitshn: sent ${tenth * 10}% of ${filename} (${storageText(sent)} of ${storageText(size)})`);
    }
  }
}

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
    return usage(
      `${path} has ${storageText(size)}: kitshn send takes at most ${storageText(MAX_BEAM_BYTES)}.`,
    );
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
  io.out(
    `Sent ${safeText(result.filename)} (${storageText(size)}) -> ${machine.name}:${safeText(result.path)}`,
  );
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
      `${file.path} has ${storageText(file.size)}: send --offline takes at most ${storageText(MAX_DROP_BYTES)}. Send it live while the machine is online.`,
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
  if (file.size >= PROGRESS_BYTES)
    io.err(`kitshn: uploading ${file.filename} (${storageText(file.size)})...`);
  const data = await callData(remote.client, DROP_OP, input, { body: await openAsBlob(file.local) });
  const dropId = isRecord(data) && typeof data["dropId"] === "string" ? data["dropId"] : null;
  if (dropId === null) return fail(`${DROP_OP} answered with no drop id.`);
  io.out(
    `Queued ${safeText(file.filename)} (${storageText(file.size)}) for ${machine.name} (expires in ${ttlText(ttlSeconds)}, drop ${safeText(dropId)})`,
  );
  return EXIT.ok;
}

// The two halves of a regular-file copy use the same code locally and inside an authorized run Session.
// Each small control message fits in one frame of the initial window. Only the source sends bulk data.
export { COPY_COMMAND };
const DAY_MS = 86_400_000;
const STAGING = ".kitshn-cp-v1";
const SHA = /^[a-f0-9]{64}$/;
const keyOf = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
type Check = () => void;
type Write = (bytes: Uint8Array) => Promise<void>;

function stamp(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Regular-file copy needs a regular file.");
  return keyOf(stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs);
}

async function digest(path: string, size: number, check: Check) {
  const hash = createHash("sha256");
  let count = 0;
  if (size)
    for await (const chunk of createReadStream(path, { start: 0, end: size - 1 })) {
      check();
      hash.update(chunk as Uint8Array);
      count += (chunk as Uint8Array).byteLength;
    }
  if (count !== size) throw new Error("File changed during checksum verification.");
  return hash.digest("hex");
}

function validSize(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

async function header(input: AsyncIterator<Uint8Array>) {
  const frame = await input.next();
  if (frame.done || frame.value.length > 1024) throw new Error("Missing copy header.");
  const data: unknown = JSON.parse(Buffer.from(frame.value).toString());
  if (!isRecord(data)) throw new Error("Invalid copy header.");
  return data;
}

async function copySource(path: string, input: AsyncIterator<Uint8Array>, write: Write, check: Check) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    if (!stat.isDirectory() && !stat.isSymbolicLink()) throw new Error("Cannot copy this file type.");
    await write(Buffer.from("null"));
    return;
  }
  const before = stamp(path);
  const size = stat.size;
  const sha256 = await digest(path, size, check);
  const unchanged = () => {
    check();
    if (stamp(path) !== before) throw new Error("The source changed during the copy.");
  };
  unchanged();
  await write(Buffer.from(JSON.stringify({ size, sha256, mode: stat.mode & 0o777 })));
  const { offset, prefix } = await header(input);
  if (!validSize(offset) || offset > size || typeof prefix !== "string" || !SHA.test(prefix))
    throw new Error("Invalid resume request.");
  // A damaged prefix starts a clean copy. Never append until both ends agree on the offset.
  const start =
    offset && (offset === size ? sha256 : await digest(path, offset, check)) === prefix ? offset : 0;
  unchanged();
  await write(Buffer.from(JSON.stringify({ start })));
  if (start < size)
    for await (const chunk of createReadStream(path, { start, end: size - 1 })) {
      check();
      await write(chunk as Uint8Array);
    }
  unchanged();
}

// A private directory on the destination filesystem. Only our regular, single-link partials are
// eligible. A process keeps its own inode while writing, even if another copy starts concurrently.
function stageFor(dir: string, key: string) {
  const folder = join(dir, STAGING);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const root = lstatSync(folder);
  if (!root.isDirectory() || (process.getuid && (root.uid !== process.getuid() || (root.mode & 0o077) !== 0)))
    throw new Error("The copy staging directory must be private.");
  const parts: { path: string; mtime: number; matches: boolean }[] = [];
  for (const name of readdirSync(folder)) {
    const match = /^([a-f0-9]{64})\.(\d+)\.([a-f0-9-]{36})\.part$/.exec(name);
    if (!match) continue;
    const path = join(folder, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) continue;
    const pid = Number(match[2]);
    if (pid !== 0) {
      try {
        process.kill(pid, 0);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      }
    }
    parts.push({ path, mtime: stat.mtimeMs, matches: match[1] === key });
  }
  const id = randomUUID();
  const path = join(folder, `${key}.${process.pid}.${id}.part`);
  let claimed = false;
  let kept = 0;
  for (const part of parts.sort((a, b) => b.mtime - a.mtime)) {
    if (Date.now() - part.mtime > DAY_MS || kept >= 15 || (part.matches && claimed)) {
      rmSync(part.path, { force: true });
    } else if (part.matches) {
      renameSync(part.path, path);
      chmodSync(path, 0o600);
      claimed = true;
    } else kept++;
  }
  if (!claimed) writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  return { path, idle: join(folder, `${key}.0.${id}.part`) };
}

/** A copy that receives a file in this process. */
class Receiving {
  static readonly #all = new Set<Receiving>();
  readonly #ended = Promise.withResolvers<void>();
  #movedAt = Date.now();
  /** Every byte came, so it ends without its sender. */
  complete = false;
  readonly #key: string;
  #stop = () => {};
  private constructor(key: string) {
    this.#key = key;
  }

  /**
   * Waits until no copy without a sender holds the partial file of `key`, then starts a new one. A connection can go
   * silent with no close, and its Session holds the file for up to two minutes more. So a copy that did nothing for
   * `quietMs` ends here, and the new one goes on from its bytes. One that still moves has a sender of its own: it keeps
   * its file, and the new copy writes another one.
   */
  static async start(key: string, check: Check, quietMs: number) {
    const from = Date.now();
    for (const other of [...this.#all].filter((copy) => copy.#key === key))
      while (this.#all.has(other) && (other.complete || other.#movedAt <= from)) {
        if (!other.complete && Date.now() - other.#movedAt >= quietMs) other.#stop();
        await Promise.race([other.#ended.promise, new Promise((done) => setTimeout(done, quietMs / 50))]);
        check();
      }
    const copy = new Receiving(key);
    this.#all.add(copy);
    return copy;
  }

  moved() {
    this.#movedAt = Date.now();
  }

  /** The frames of `input`, until a newer copy stops this one. */
  read(input: AsyncIterator<Uint8Array>) {
    return {
      next: () =>
        new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
          this.#stop = () => reject(new Error("A newer copy of the same file took over."));
          input.next().then(resolve, reject);
        }),
    };
  }

  end() {
    Receiving.#all.delete(this);
    this.#ended.resolve();
  }
}
/** A copy that moves gets its next bytes long before this, unless its sender still checks a very large file. */
const QUIET_MS = 5000;

/** The folder and the name of a file that goes to `path`: into a folder that is there, else the file has this path. */
function placeAt(path: string, name: string): readonly [dir: string, name: string] {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory()
    ? [path, name]
    : [dirname(path), basename(path)];
}

async function copySink(
  dir: string,
  name: string,
  binding: string,
  input: AsyncIterator<Uint8Array>,
  write: Write,
  check: Check,
  quietMs: number,
) {
  if (
    !name ||
    basename(name) !== name ||
    name === "." ||
    name === ".." ||
    name === STAGING ||
    !SHA.test(binding) ||
    (process.platform === "win32" && name.includes(":"))
  )
    throw new Error("Invalid copy destination.");
  const { size, sha256, mode } = await header(input);
  if (!validSize(size) || typeof sha256 !== "string" || !SHA.test(sha256) || !validSize(mode) || mode > 0o777)
    throw new Error("Invalid source description.");
  check();
  mkdirSync(dir, { recursive: true });
  const final = join(dir, name);
  const copy = await Receiving.start(keyOf(binding, final, size, sha256, mode), check, quietMs);
  try {
    await receiveFile(final, { binding, size, sha256, mode }, copy, copy.read(input), write, () => {
      check();
      copy.moved();
    });
  } finally {
    copy.end();
  }
}

async function receiveFile(
  final: string,
  { binding, size, sha256, mode }: { binding: string; size: number; sha256: string; mode: number },
  copy: Receiving,
  input: AsyncIterator<Uint8Array>,
  write: Write,
  check: Check,
) {
  const before = stamp(final);
  // A previous publish may have succeeded without its reply. Reconcile it without replacing the file.
  const complete =
    before !== null && statSync(final).size === size && (await digest(final, size, check)) === sha256;
  const stage = complete ? null : stageFor(dirname(final), keyOf(binding, final, before, size, sha256, mode));
  const path = stage?.path ?? final;
  let published = false;
  try {
    let offset = statSync(path).size;
    if (offset > size) offset = 0;
    const prefix = complete ? sha256 : await digest(path, offset, check);
    await write(Buffer.from(JSON.stringify({ offset, prefix })));
    const { start } = await header(input);
    if (!validSize(start) || (start !== 0 && start !== offset)) throw new Error("Invalid resume offset.");
    if (complete && start !== size) throw new Error("Source and destination disagree.");
    let count = start;
    const file = stage ? await open(path, "r+") : null;
    try {
      if (file) await file.truncate(count);
      for (let next = await input.next(); !next.done; next = await input.next()) {
        check();
        const bytes = next.value;
        if (!file || count + bytes.length > size) throw new Error("The copy exceeded its declared length.");
        for (let at = 0; at < bytes.length;) {
          const { bytesWritten } = await file.write(bytes, at, bytes.length - at, count);
          if (!bytesWritten) throw new Error("The destination stopped accepting bytes.");
          at += bytesWritten;
          count += bytesWritten;
        }
      }
      copy.complete = count === size;
      await file?.sync();
    } finally {
      await file?.close();
    }
    const verified = stamp(path);
    if (
      count !== size ||
      statSync(path).size !== size ||
      (!complete && (await digest(path, size, check)) !== sha256) ||
      stamp(path) !== verified
    )
      throw new Error("Copy length or SHA-256 mismatch. The destination was not replaced.");
    check();
    if (stamp(final) !== before) throw new Error("The destination changed during the copy.");
    if (stage) {
      chmodSync(path, mode & ~process.umask());
      renameSync(path, final);
    }
    published = true;
  } finally {
    if (stage && !published) renameSync(path, stage.idle);
  }
}

/** What a machine answers to a role that it does not know, because its kitshn is older than the role. */
export const UNKNOWN_COPY_ROLE = "Invalid copy role.";

/** `read` sends a file. `write` puts it into the folder `path`, and `write-to` where `cp` does (`placeAt`). */
export async function copyEndpoint(
  argv: readonly string[],
  home: string,
  stdin: AsyncIterable<Uint8Array>,
  write: Write,
  check: Check,
  quietMs = QUIET_MS,
) {
  const [command, role, path, name, binding] = argv;
  if (command !== COPY_COMMAND || !path) throw new Error("Invalid copy command.");
  const input = stdin[Symbol.asyncIterator]();
  try {
    check();
    if (role === "read" && argv.length === 3)
      return await copySource(resolve(home, path), input, write, check);
    if ((role === "write" || role === "write-to") && argv.length === 5 && name && binding) {
      const to = resolve(home, path);
      const [dir, file] = role === "write" ? [to, name] : placeAt(to, name);
      return await copySink(dir, file, binding, input, write, check, quietMs);
    }
    throw new Error(UNKNOWN_COPY_ROLE);
  } finally {
    // Not awaited: a sender that went silent never ends the read that a newer copy left.
    input.return?.().catch(() => {});
  }
}
