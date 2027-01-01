// `kitshn vault`: the secrets and values of any card from a shell, through the `secrets` ops. `run` puts them into the
// environment of one local command, and masks them in its output unless that goes straight to a terminal (K-1834);
// `set` takes its value from stdin only, so a secret never shows in the argument list of a process.
import { createSecretByteScrubber, secretValuesOf, steeringKeyNote, steersPrograms } from "@kitshn/core";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { CliError, errorText, fail } from "../cli-error.ts";
import type { CallOptions } from "./client.ts";
import {
  AskedError,
  EXIT,
  callData,
  isRecord,
  nameWithId,
  safeText,
  usage,
  type LocalSignal,
} from "./common.ts";
import { findStore, githubMask, isVault, readState, stderrOf, type Remote } from "./remote.ts";
import type { Sink } from "./session.ts";

/** The cards that the caller sees, with the name of their Room. Any card holds secrets and values. */
async function visibleStores(remote: Remote) {
  const { cards, rooms } = await readState(remote.client);
  const roomName = (id: string) => rooms.find((room) => room.id === id)?.name ?? id;
  return { rooms, cards: cards.map((card) => ({ ...card, room: roomName(card.roomId) })) };
}

/**
 * The card id and title of a store. A caller that cannot read the map, such as a service token, names the card by its
 * id, which then goes to the `secrets` op as it is.
 */
async function storeRef(
  remote: Remote,
  name: string,
): Promise<{ readonly id: string; readonly title: string }> {
  let stores: Awaited<ReturnType<typeof visibleStores>>;
  try {
    stores = await visibleStores(remote);
  } catch (error) {
    if (error instanceof CliError && !(error instanceof AskedError)) return { id: name, title: name };
    throw error;
  }
  const store = findStore(stores, name);
  if (store !== null) return { id: store.id, title: store.title };
  const known = stores.cards
    .filter(isVault)
    .map((each) => nameWithId(each.title, each.id))
    .join(", ");
  return usage(`No card is named ${name}. The vaults that you see: ${known || "none"}.`);
}

async function list(remote: Remote, name: string | undefined): Promise<number> {
  const { io, client } = remote;
  if (name === undefined) {
    const vaults = (await visibleStores(remote)).cards.filter(isVault);
    // Pipes consume the original tab-separated columns. Only the terminal gets a display label.
    for (const store of vaults)
      io.out(
        io.stdoutTTY
          ? `${nameWithId(store.title, store.id)}\t${safeText(store.room)}`
          : `${store.id}\t${store.title}\t${store.room}`,
      );
    if (vaults.length === 0 && io.stdoutTTY === true)
      io.err("kitshn: you see no vault card. Add one on the map, then run kitshn vault list again.");
    return EXIT.ok;
  }
  const data = await callData(client, "secrets.list", { cardId: (await storeRef(remote, name)).id });
  const keys = isRecord(data) && Array.isArray(data["keys"]) ? data["keys"].filter(isRecord) : [];
  // Key names only: `secrets.list` also answers the plain values that the caller reads, which this never prints.
  for (const entry of keys) if (typeof entry["key"] === "string") io.out(entry["key"]);
  return EXIT.ok;
}

/** The values of a store and the keys among them that are secrets, as `secrets.inject` answers them. */
interface StoreValues {
  readonly values: Record<string, string>;
  readonly secretKeys: ReadonlySet<string>;
}

/** `keys` (null: every key) of a store. */
async function readStore(
  remote: Remote,
  name: string,
  keys: readonly string[] | null,
  options?: CallOptions,
): Promise<StoreValues> {
  const { id: cardId } = await storeRef(remote, name);
  const data = await callData(remote.client, "secrets.inject", { cardId, keys }, options);
  if (!isRecord(data) || !isRecord(data["values"])) return fail("secrets.inject answered with no values.");
  const values = Object.fromEntries(
    Object.entries(data["values"]).map(([key, value]) => [key, String(value)]),
  );
  const named = data["secretKeys"];
  // Fail closed: an answer that names no secret keys masks every value.
  return { values, secretKeys: new Set(Array.isArray(named) ? named.map(String) : Object.keys(values)) };
}

/**
 * Every key of the stores, in order: a later store wins a key that two give, as a later dotenv file does, and with it
 * whether the key is a secret.
 */
async function injected(remote: Remote, names: readonly string[]): Promise<StoreValues> {
  const values: Record<string, string> = {};
  const secretKeys = new Set<string>();
  for (const name of names) {
    // The command that runs with them needs them.
    const read = await readStore(remote, name, null, { asks: true });
    for (const [key, value] of Object.entries(read.values)) {
      values[key] = value;
      if (read.secretKeys.has(key)) secretKeys.add(key);
      else secretKeys.delete(key);
    }
  }
  return { values, secretKeys };
}

/** The exit code of a child: its own, or 128 + the number of the signal that ended it, as a shell reports it. */
const exitOf = (code: number | null, signal: NodeJS.Signals | null) =>
  code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0));

/**
 * After the command exits, a program that it left in the background can hold its pipes open: the copies wait this
 * long for them to end, then stop reading, as the job-shim does (`PIPE_GRACE_MS`).
 */
export const VAULT_PIPE_GRACE_MS = 1000;

/**
 * Copies a pipe of the child to `sink` with each of `values` masked as `[secret]`. Once the command has exited
 * (`exited`), the grace timer runs only while waiting to read the next chunk from the pipe (restarting on every chunk),
 * never while `await sink(...)` waits on a slow downstream consumer — so piped output is never truncated, while an
 * idle background child holding the pipe ends after `VAULT_PIPE_GRACE_MS` (matching `job-shim.ts`).
 */
async function maskedCopy(
  stream: Readable,
  sink: Sink,
  values: readonly string[],
  exited: { readonly isExited: () => boolean; readonly onExit: (listener: () => void) => () => void },
) {
  const scrubber = createSecretByteScrubber(values);
  let abandoned = false;
  const iterator = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        if (timer !== undefined) return;
        timer = setTimeout(() => {
          abandoned = true;
          stream.destroy();
        }, VAULT_PIPE_GRACE_MS);
      };
      if (exited.isExited()) arm();
      const off = exited.onExit(arm);
      let next: IteratorResult<Uint8Array>;
      try {
        next = await iterator.next();
      } finally {
        off();
        if (timer !== undefined) clearTimeout(timer);
      }
      if (next.done) break;
      const out = scrubber.push(next.value);
      if (out.byteLength > 0) await sink(out);
    }
  } catch (error) {
    if (!abandoned) throw error;
  }
  const tail = scrubber.flush();
  if (tail.byteLength > 0) await sink(tail);
}

async function runWith(
  remote: Remote,
  stores: string,
  argv: readonly string[],
  allowed: readonly string[],
): Promise<number> {
  const { io } = remote;
  const names = stores.split(",").filter((name) => name !== "");
  if (names.length === 0) return usage("vault run needs a store, such as vault run personal -- <command>.");
  const [command, ...args] = argv;
  if (command === undefined) return usage("vault run needs a command after --.");
  const read = await injected(remote, names);
  const steering = Object.keys(read.values).filter((key) => steersPrograms(key) && !allowed.includes(key));
  if (steering.length > 0)
    return fail(
      `${safeText(stores)} sets ${steering.join(" and ")}, which changes how programs start. Nothing ran. If you want that, run it with ${steering.map((key) => `--allow ${key}`).join(" ")} before the --. Else give the key another name.`,
    );
  const env = { ...io.env, ...read.values };
  // Only the secrets (encrypted keys) are masked, so a plain value such as `8080` cuts nothing out of the output. A
  // terminal gets the output as it is, so a person keeps colors and prompts; a pipe, a file or a GitHub Actions log
  // gets it masked. In GitHub Actions the client registered the masks already (`githubMasked`); `githubMask` skips
  // a mask that this run wrote.
  const secrets = secretValuesOf(read.values, read.secretKeys);
  const ci = io.env["GITHUB_ACTIONS"] === "true";
  const masks = ci || io.stdoutTTY !== true ? secrets : [];
  githubMask(io, secrets);
  const child = spawn(command, args, {
    cwd: io.cwd,
    env,
    stdio: masks.length === 0 ? "inherit" : ["inherit", "pipe", "pipe"],
  });
  let childExited = false;
  const exitListeners = new Set<() => void>();
  const exited = {
    isExited: () => childExited,
    onExit: (listener: () => void) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
  };
  const markExited = () => {
    if (childExited) return;
    childExited = true;
    for (const listener of exitListeners) listener();
    exitListeners.clear();
  };
  const copies =
    masks.length === 0
      ? Promise.resolve()
      : Promise.all([
          maskedCopy(child.stdout!, io.write, masks, exited),
          maskedCopy(child.stderr!, stderrOf(io), masks, exited),
        ]).catch((error: unknown) => {
          // The local output closed: the command stops, as it would on a broken pipe.
          child.kill("SIGTERM");
          throw error;
        });
  // A command that cannot start rejects first; its copies end with it.
  copies.catch(() => {});
  // On a TTY, the foreground process group already delivers SIGINT to the child on Ctrl-C; forwarding a second
  // SIGINT would trigger force-quit in tools like docker compose or vitest. Still catch INT so this wrapper stays alive
  // to return the child's exit code, and always forward TERM (or INT when not on a TTY).
  const stop =
    io.onSignal?.((name: LocalSignal) => {
      if (name === "INT" && io.stdinTTY === true) return;
      child.kill(`SIG${name}`);
    }) ?? (() => {});
  try {
    // `exit`, not `close`: a background process that the command started may keep its pipes open long after it ends.
    const code = await new Promise<number>((done, failed) => {
      child.once("error", (error) => {
        markExited();
        failed(new CliError(`cannot run ${command}: ${errorText(error)}`));
      });
      child.once("exit", (code, signal) => {
        markExited();
        done(exitOf(code, signal));
      });
    });
    // Wait for every buffered chunk to drain to the sink; idle pipes held by background children stop after the grace.
    await copies;
    return code;
  } finally {
    stop();
  }
}

async function get(remote: Remote, name: string, key: string): Promise<number> {
  // `secrets.inject` of one key reads a secret or a plain value alike, under the read op of that key.
  const read = await readStore(remote, name, [key]);
  const value = read.values[key];
  if (typeof value !== "string") return fail("secrets.inject answered with no value.");
  if (read.secretKeys.has(key)) githubMask(remote.io, [value]);
  // The exact bytes, with no newline, so `kitshn vault get personal TOKEN | tool` passes the value as it is.
  await remote.io.write(new TextEncoder().encode(value));
  return EXIT.ok;
}

const STDIN_HINT = 'pipe the value on stdin, such as: printf %s "$VALUE" | kitshn vault set <store> <KEY>';

/** The value of `vault set`: all of stdin, less one trailing line break unless `raw`. */
export async function stdinValue(remote: Remote, raw: boolean): Promise<string> {
  const { io } = remote;
  if (io.stdinTTY === true || io.stdin === undefined)
    return usage(`vault set reads stdin only: ${STDIN_HINT}.`);
  const text = await io.stdin();
  const cut = raw ? 0 : text.endsWith("\r\n") ? 2 : text.endsWith("\n") ? 1 : 0;
  const value = text.slice(0, text.length - cut);
  if (value === "") return usage(`stdin is empty: ${STDIN_HINT}.`);
  return value;
}

/** Runs `kitshn vault <sub> ...`; `tail` holds the words after `--`. */
export async function vault(
  remote: Remote,
  args: readonly string[],
  tail: readonly string[],
  { raw, allow }: { readonly raw: boolean; readonly allow: readonly string[] },
): Promise<number> {
  const [sub, store, key, extra] = args;
  const needs = (what: string) => usage(`vault ${sub} needs ${what}.`);
  switch (sub) {
    case "list":
      return list(remote, store);
    case "run":
      return runWith(remote, store ?? needs("a store"), [...args.slice(2), ...tail], allow);
    case "get":
      return get(remote, store ?? needs("a store"), key ?? needs("a key"));
    case "set": {
      if (extra !== undefined)
        return usage(`vault set takes no value argument, which ps would show: ${STDIN_HINT}.`);
      const { id: cardId, title } = await storeRef(remote, store ?? needs("a store"));
      const name = key ?? needs("a key");
      const value = await stdinValue(remote, raw);
      await callData(remote.client, "secrets.set", { cardId, key: name, value, preview: false });
      remote.io.err(`kitshn: set ${name} in ${nameWithId(title, cardId)}.`);
      if (steersPrograms(name)) remote.io.err(steeringKeyNote(name));
      return EXIT.ok;
    }
    case "delete": {
      const { id: cardId, title } = await storeRef(remote, store ?? needs("a store"));
      const name = key ?? needs("a key");
      await callData(remote.client, "secrets.delete", { cardId, key: name, preview: false });
      remote.io.err(`kitshn: deleted ${name} from ${nameWithId(title, cardId)}.`);
      return EXIT.ok;
    }
    default:
      return usage(`vault takes list, run, get, set or delete${sub === undefined ? "" : `, not ${sub}`}.`);
  }
}
