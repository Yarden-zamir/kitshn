// `kitshn vault`: the keys of `secret-store` and `value-store` cards from a shell, through the `stores` ops. `run`
// puts them into the environment of one local command and writes nothing to disk; `set` takes its value from stdin
// only, so a secret never shows in the argument list of a process.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { CliError, errorText, fail } from "../cli-error.ts";
import { AskedError, EXIT, callData, isRecord, usage, type LocalSignal } from "./common.ts";
import { readState, type CardRef, type Remote } from "./remote.ts";

export const STORE_KINDS: readonly string[] = ["secret-store", "value-store"];

/** A title as a slug: `Personal Tokens` → `personal-tokens`. */
export const slugOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "")
    .join("-");

/** The store cards that the caller sees, with the name of their Room. */
async function visibleStores(remote: Remote) {
  const { cards, rooms } = await readState(remote.client);
  const roomName = (id: string) => rooms.find((room) => room.id === id)?.name ?? id;
  return cards
    .filter((card) => STORE_KINDS.includes(card.kind))
    .map((card) => ({ ...card, room: roomName(card.roomId) }));
}

type Store = CardRef & { readonly room: string };

/** The store that `name` names among `stores`: its card id, else its title or the slug of its title in any case. */
export function findStore(stores: readonly Store[], name: string): Store | null {
  const byId = stores.find((store) => store.id === name);
  if (byId !== undefined) return byId;
  const wanted = name.toLowerCase();
  const wantedSlug = slugOf(name);
  const named = stores.filter(
    (store) =>
      store.title.toLowerCase() === wanted || (wantedSlug !== "" && slugOf(store.title) === wantedSlug),
  );
  if (named.length > 1)
    return usage(
      `${named.length} stores match ${name}: name one by card id (${named.map((store) => `${store.id} in ${store.room}`).join(", ")}).`,
    );
  return named[0] ?? null;
}

/**
 * The card id of a store. A caller that cannot read the map, such as a service token, names the store by its card id,
 * which then goes to the `stores` op as it is.
 */
async function storeId(remote: Remote, name: string): Promise<string> {
  let stores: Store[];
  try {
    stores = await visibleStores(remote);
  } catch (error) {
    if (error instanceof CliError && !(error instanceof AskedError)) return name;
    throw error;
  }
  const store = findStore(stores, name);
  if (store !== null) return store.id;
  const known = stores.map((each) => `${each.title} (${each.id})`).join(", ");
  return usage(`No store is named ${name}. The stores that you see: ${known || "none"}.`);
}

async function list(remote: Remote, name: string | undefined): Promise<number> {
  const { io, client } = remote;
  if (name === undefined) {
    const stores = await visibleStores(remote);
    for (const store of stores) io.out(`${store.id}\t${store.title}\t${store.kind}\t${store.room}`);
    if (stores.length === 0 && io.stdoutTTY === true)
      io.err(
        "kitshn: you see no Secrets or Values card. Add one on the map, then run kitshn vault list again.",
      );
    return EXIT.ok;
  }
  const data = await callData(client, "stores.list", { cardId: await storeId(remote, name) });
  const keys = isRecord(data) && Array.isArray(data["keys"]) ? data["keys"].filter(isRecord) : [];
  // Key names only: `stores.list` also answers the values of a value store, which this never prints.
  for (const entry of keys) if (typeof entry["key"] === "string") io.out(entry["key"]);
  return EXIT.ok;
}

/** Every key of the stores, in order: a later store wins a key that two give, as a later dotenv file does. */
export async function injected(remote: Remote, names: readonly string[]): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const name of names) {
    const data = await callData(remote.client, "stores.inject", {
      cardId: await storeId(remote, name),
      keys: null,
    });
    if (!isRecord(data) || !isRecord(data["values"])) return fail("stores.inject answered with no values.");
    for (const [key, value] of Object.entries(data["values"])) values[key] = String(value);
  }
  return values;
}

/** The exit code of a child: its own, or 128 + the number of the signal that ended it, as a shell reports it. */
const exitOf = (code: number | null, signal: NodeJS.Signals | null) =>
  code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0));

async function runWith(remote: Remote, stores: string, argv: readonly string[]): Promise<number> {
  const { io } = remote;
  const names = stores.split(",").filter((name) => name !== "");
  if (names.length === 0) return usage("vault run needs a store, such as vault run personal -- <command>.");
  const [command, ...args] = argv;
  if (command === undefined) return usage("vault run needs a command after --.");
  const env = { ...io.env, ...(await injected(remote, names)) };
  const child = spawn(command, args, { cwd: io.cwd, env, stdio: "inherit" });
  // On a TTY, the foreground process group already delivers SIGINT to the child on Ctrl-C; forwarding a second
  // SIGINT would trigger force-quit in tools like docker compose or vitest. Still catch INT so this wrapper stays alive
  // to return the child's exit code, and always forward TERM (or INT when not on a TTY).
  const stop =
    io.onSignal?.((name: LocalSignal) => {
      if (name === "INT" && io.stdinTTY === true) return;
      child.kill(`SIG${name}`);
    }) ?? (() => {});
  try {
    return await new Promise<number>((done, failed) => {
      child.once("error", (error) => failed(new CliError(`cannot run ${command}: ${errorText(error)}`)));
      child.once("close", (code, signal) => done(exitOf(code, signal)));
    });
  } finally {
    stop();
  }
}

async function get(remote: Remote, name: string, key: string): Promise<number> {
  const data = await callData(remote.client, "stores.read", { cardId: await storeId(remote, name), key });
  const value = isRecord(data) ? data["value"] : undefined;
  if (typeof value !== "string") return fail("stores.read answered with no value.");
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
  raw: boolean,
): Promise<number> {
  const [sub, store, key, extra] = args;
  const needs = (what: string) => usage(`vault ${sub} needs ${what}.`);
  switch (sub) {
    case "list":
      return list(remote, store);
    case "run":
      return runWith(remote, store ?? needs("a store"), [...args.slice(2), ...tail]);
    case "get":
      return get(remote, store ?? needs("a store"), key ?? needs("a key"));
    case "set": {
      if (extra !== undefined)
        return usage(`vault set takes no value argument, which ps would show: ${STDIN_HINT}.`);
      const cardId = await storeId(remote, store ?? needs("a store"));
      const name = key ?? needs("a key");
      const value = await stdinValue(remote, raw);
      await callData(remote.client, "stores.set", { cardId, key: name, value, preview: false });
      remote.io.err(`kitshn: set ${name} in ${cardId}.`);
      return EXIT.ok;
    }
    case "delete": {
      const cardId = await storeId(remote, store ?? needs("a store"));
      const name = key ?? needs("a key");
      await callData(remote.client, "stores.delete", { cardId, key: name, preview: false });
      remote.io.err(`kitshn: deleted ${name} from ${cardId}.`);
      return EXIT.ok;
    }
    default:
      return usage(`vault takes list, run, get, set or delete${sub === undefined ? "" : `, not ${sub}`}.`);
  }
}
