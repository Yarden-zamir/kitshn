// The part of shell completion that calls kitshn: `kitshn __complete --refresh`, which writes the names for the next Tab,
// and the names that a Tab reads live, because they never go to the disk. No call can make or spend an Ask: kitshn
// refuses instead (`NO_ASK_HEADER`), and a kitshn that does not advertise passive reads gets no call at all.
import { existsSync, rmSync } from "node:fs";
import { NO_ASK_HEADER } from "@kitshn/core/client";
import { describeTarget, named, wordsFor } from "@kitshn/core/discovery";
import {
  TransientHttpError,
  DailyLimitError,
  isRedirect,
  opClient,
  type Credentials,
  type Fetch,
} from "./client.ts";
import { callData, cardsAndMachines, isRecord } from "./common.ts";
import {
  keep,
  personOf,
  within,
  REFRESH_MS,
  type Caller,
  type Candidate,
  type Names,
  type Wants,
  type Why,
} from "./completion.ts";
import { discoverySupport, passiveState, supportsPassive } from "./discover.ts";
import type { LoginStore } from "./login.ts";
import { isVault, type readState } from "./remote.ts";

/** The intent of every call of a Tab, for the approver of an older kitshn that does not know `NO_ASK_HEADER`. */
export const COMPLETION_INTENT = "shell completion (Tab)";

/** The kitshn of a line, and the credentials that go there and nowhere else. */
export interface Source {
  readonly caller: Caller;
  readonly login: LoginStore;
  readonly fetch: Fetch;
  /** Throws when the caller has no identity. */
  readonly credentials: () => Credentials;
}

/** By name, as a person looks through a list: `log 9` stands before `log 10`. */
const byLabel = (a: { readonly label: string }, b: { readonly label: string }) =>
  a.label.localeCompare(b.label, "en", { numeric: true, sensitivity: "base" });

/** Only labels, ids and declared inputs leave the state: no config, no value and no Member. */
export function namesOf(state: Awaited<ReturnType<typeof readState>>, tools: readonly unknown[]): Names {
  const rooms = new Map(state.rooms.map(({ id, name }) => [id, name]));
  return {
    machines: state.places
      .map(({ placeId: id, name: label, connected: online }) => ({ id, label, online }))
      .toSorted(byLabel),
    cards: state.cards
      .map((card) => {
        const actions = (describeTarget(state, card.id)?.actions ?? []).flatMap(({ id, label }) => {
          const action = describeTarget(state, { kind: "action", cardId: card.id, id });
          return action === null ? [] : [{ id, label, params: action.params }];
        });
        return {
          id: card.id,
          label: card.title,
          look: card.look,
          room: rooms.get(card.roomId) ?? card.roomId,
          ...(isVault(card) ? { vault: true as const } : {}),
          ...(actions.length > 0 ? { actions } : {}),
        };
      })
      .toSorted(byLabel),
    rooms: state.rooms.map(({ id, name: label }) => ({ id, label })).toSorted(byLabel),
    ops: tools.flatMap((tool) => {
      if (!isRecord(tool) || typeof tool["name"] !== "string") return [];
      const text = typeof tool["description"] === "string" ? tool["description"].split("\n")[0]! : "";
      return [{ id: tool["name"], about: text.length > 80 ? `${text.slice(0, 79)}…` : text }];
    }),
  };
}

/** Access sends a call without a live login to its own page, which no redirect may follow. */
const whyOf = (error: unknown): Why =>
  isRedirect(error)
    ? "signed-out"
    : error instanceof TransientHttpError ||
        error instanceof DailyLimitError ||
        error instanceof TypeError ||
        error instanceof DOMException
      ? "offline"
      : "refused";

async function connect(source: Source, timeoutMs: number) {
  const { server } = source.caller;
  const signal = AbortSignal.timeout(timeoutMs);
  const credentials = source.credentials();
  await credentials();
  const fetch: Fetch = (url, init) =>
    source.fetch(url, {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init.headers)), [NO_ASK_HEADER]: "1" },
      signal,
    });
  const client = opClient(server, credentials, fetch, { intent: COMPLETION_INTENT });
  return { client, support: () => discoverySupport({ server, credentials, fetch }) };
}

/** Reads the names of the caller for the next Tab. Nothing is printed: the file says why there are none. */
export async function refreshNames(source: Source): Promise<void> {
  try {
    await readNames(source);
  } finally {
    // The Tab that started this may be gone (`keptNames`).
    rmSync(`${source.caller.file}.lock`, { force: true });
  }
}
async function readNames(source: Source): Promise<void> {
  const { file, stamp, stampNow, server } = source.caller;
  const person = () => (stamp === null ? null : personOf(source.login, server).catch(() => null));
  const before = await person();
  const save = async (found: { readonly names: Names } | { readonly why: Why }) => {
    const now = stampNow();
    const who = now === stamp ? before : await person();
    // Another login since then: these names are not for that person.
    if (who?.who === before?.who)
      keep(file, { ...found, stamp: now, who: who?.who ?? null, until: who?.until ?? null });
  };
  let connection;
  try {
    connection = await connect(source, REFRESH_MS);
  } catch {
    return save({ why: "signed-out" });
  }
  try {
    const support = await connection.support();
    await save({ names: namesOf(await passiveState(connection.client, support), support.tools) });
  } catch (error) {
    const why = whyOf(error);
    // The names of before still help without a network. Nobody keeps them after a refusal.
    if (why !== "offline" || !existsSync(file)) await save({ why });
  }
}

/** What a word that only kitshn knows now can be. */
export async function liveNames(
  source: Source,
  wants: Wants,
  names: Names | null,
  waitMs: number,
): Promise<readonly Candidate[] | Why> {
  const card = () => {
    const word = wants.before[0] ?? "";
    const found = named(names === null ? [] : cardsAndMachines(names.machines, names.cards), word);
    const vaults = found.filter((each) => "vault" in each);
    const [one, other] = vaults.length > 0 && wants.kind === "store-key" ? vaults : found;
    return other === undefined ? (one?.id ?? word) : null;
  };
  const read = async (): Promise<readonly Candidate[] | Why> => {
    const connection = await connect(source, waitMs).catch(() => null);
    if (connection === null) return "signed-out";
    const { client } = connection;
    const support = await connection.support();
    switch (wants.kind) {
      case "store-key": {
        const cardId = card();
        if (cardId === null || !supportsPassive(support, "secrets.names")) return [];
        const data = await callData(client, "secrets.names", { cardId, _passive: true });
        const keys = isRecord(data) && Array.isArray(data["keys"]) ? data["keys"] : [];
        return keys.flatMap((key) => (typeof key === "string" ? [{ value: key, group: "Keys" }] : []));
      }
      case "job": {
        const cardId = card();
        // A kitshn with passive reads knows `NO_ASK_HEADER`, so this read is refused and never asks.
        if (cardId === null || !support.passive) return [];
        const data = await callData(client, "jobs.list", { cardId });
        const jobs = isRecord(data) && Array.isArray(data["jobs"]) ? data["jobs"].filter(isRecord) : [];
        // The summary of a Job can hold a whole command line, so only its kind, state and start show.
        return jobs.map((job) => ({
          value: String(job["jobId"]),
          about: [
            job["kind"],
            job["state"],
            typeof job["createdAt"] === "number"
              ? new Date(job["createdAt"]).toISOString().slice(0, 16)
              : undefined,
          ]
            .filter((part) => typeof part === "string")
            .join(" · "),
          group: "Jobs",
        }));
      }
      default:
      // The names below come with the state.
    }
    const state = await passiveState(client, support);
    const members = state.members.map(({ id, name }) => ({ id, label: name })).toSorted(byLabel);
    switch (wants.kind) {
      case "member": {
        const words = wordsFor(members);
        return members.map((member) => ({
          value: words.get(member)!,
          about: words.get(member) === member.label ? "" : member.label,
          group: "Members",
          id: member.id,
          also: [member.label],
        }));
      }
      case "wire":
        return state.wireViews.map((wire) => {
          const target = state.cards.find((each) => each.id === wire["targetId"]);
          const who = members.find((member) => member.id === wire["who"])?.label ?? String(wire["who"]);
          return {
            value: String(wire["id"]),
            about: `${who} can ${String(wire["level"])} ${target?.title ?? ""}`,
            group: "Wires",
            also: [who, target?.title ?? ""],
          };
        });
      case "ask":
        // An Ask shows its op, never its text, which can hold a whole command line.
        return [...state.asksToAnswer, ...state.myAsks].map(({ id, op }) => ({
          value: id,
          about: op,
          group: "Requests",
        }));
      default:
        return [];
    }
  };
  return within(read(), waitMs).catch(whyOf);
}
