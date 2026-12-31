// The remote commands of the CLI: `run`, `do`, `ssh`, `forward`, `connect`, `cp`, `jobs`,
// `asks`, `login` and the Session of `logs --live`. Each calls one op, and a Pass in its answer opens a Session
// (session.ts). A machine name resolves to its place card through `state.read`.
import { connectIdentity, loginHeaders } from "./identity.ts";
import { remoteEndpoint, validPort } from "./syntax.ts";
import {
  ACTION_NAME,
  EXACT_INPUT_MAX_BYTES,
  READ_AGAIN,
  SCRIPT_MAX_BYTES,
  SCRIPT_MAX_LINES,
  SCRIPT_NAME,
  ghAddMaskLines,
  isScript,
  scriptLines,
  secretValuesOf,
} from "@kitshn/core";
import { buildsText, type Builds, type OpError, type SessionGrant } from "@kitshn/core/client";
import {
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  REQUEST_ID,
  SESSION_CLOSE,
  askResubmits,
  passOn,
  sessionHostname,
  storageText,
  LOCAL_ROUTE_STATES,
  type LocalRouteState,
} from "@kitshn/core/client";
import { wordsFor } from "@kitshn/core/discovery";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { constants, tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import type { Writable } from "node:stream";
import {
  CliError,
  NotApproved,
  RefusedError,
  SignedOutError,
  UsageError,
  errorText,
  fail,
} from "../cli-error.ts";
import {
  HttpAnswerError,
  askLink,
  credentials,
  hasOidc,
  isRedirect,
  opClient,
  serviceToken,
  type CallOptions,
  type Fetch,
  type OpClient,
} from "./client.ts";
import {
  EXIT,
  AskedError,
  OpFailedError,
  askLine,
  askStaysOpen,
  callData,
  couldNotRead,
  dataOf,
  isRecord,
  cardsAndMachines,
  nameWithId,
  pickNamed,
  safeText,
  usage,
  type CliIo,
  type LocalSignal,
} from "./common.ts";
import { sessionLoginMessage, shellLine } from "./help.ts";
import { linuxPackageManager, onPath, opensshClientMissing } from "./install-hint.ts";
import { onOwnNetwork } from "./local-network.ts";
import {
  ACCESS_TOKEN_HEADER,
  configDir,
  isJwt,
  jwtClaims,
  KeychainUnavailable,
  liveToken,
  openBrowser,
  type LoginStore,
} from "./login.ts";
import {
  Session,
  SessionError,
  bridgeDial,
  closeText,
  dialOf,
  directProblem,
  linkProblem,
  isPassing,
  pumpJob,
  relayProblem,
  sessionKey,
  webSocket,
  type JobExit,
  type SessionKey,
  type SessionRoute,
  type Sink,
} from "./session.ts";

export interface Remote {
  readonly client: OpClient;
  readonly io: CliIo;
  readonly fetch: Fetch;
  readonly login: LoginStore;
  /** How long a call waits for its approval (`approvalWait`). null: the command ends with the link and exit 3. */
  readonly approvalMs: number | null;
}

// ── GitHub Actions masks ────────────────────────────────────────────────────

/** Whether this run registers `::add-mask::` commands: in GitHub Actions, unless `KITSHN_NO_GH_MASK=1` (K-1835). */
const writesGithubMasks = (io: CliIo) =>
  io.env["GITHUB_ACTIONS"] === "true" && io.env["KITSHN_NO_GH_MASK"] !== "1";

/** The mask commands that each CLI run wrote already, so each goes to the log once. */
const writtenMasks = new WeakMap<CliIo, Set<string>>();

/**
 * K-1835: in a GitHub Actions run, registers each secret and its encoded forms as a mask (`::add-mask::`), so the log
 * of the run shows `***` wherever a later step prints one. The commands go to stderr, which the runner reads as well,
 * so a piped stdout (`kitshn vault get ... | tool`) gets only the value. A tool that prefixes each line of stderr
 * (`turbo`, `nx`, `concurrently`) or a stderr sent to a file hides the command from the runner, so it would print the
 * secret instead: such a run sets `KITSHN_NO_GH_MASK=1`.
 */
export function githubMask(io: CliIo, secrets: readonly string[]) {
  if (!writesGithubMasks(io)) return;
  const written = writtenMasks.get(io) ?? new Set<string>();
  writtenMasks.set(io, written);
  for (const line of ghAddMaskLines(secrets)) {
    if (written.has(line)) continue;
    written.add(line);
    io.err(line);
  }
}

/**
 * The secrets in the answer of an op that hands the caller store values or a token: the value of `secrets.read`
 * (secrets only), the token of `github.mint_token`, and the values of the `secretKeys` of `secrets.inject` and
 * `stores.env`. A plain value is never masked: it would cut ordinary words such as `true` out of the log.
 */
function answerSecrets(op: string, data: unknown): string[] {
  if (!isRecord(data)) return [];
  switch (op) {
    case "secrets.read":
      return typeof data["value"] === "string" ? [data["value"]] : [];
    case "github.mint_token":
      return typeof data["token"] === "string" ? [data["token"]] : [];
    case "secrets.inject":
    case "stores.env": {
      const values = data["values"];
      if (!isRecord(values)) return [];
      const strings = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)]));
      // Fail closed: an answer that names no secret keys masks every value.
      const keys = data["secretKeys"];
      return Array.isArray(keys) ? secretValuesOf(strings, keys.map(String)) : Object.values(strings);
    }
    default:
      return [];
  }
}

/** A client that, in a GitHub Actions run, masks every secret that an answer hands it (`githubMask`). */
export function githubMasked(client: OpClient, io: CliIo): OpClient {
  if (!writesGithubMasks(io)) return client;
  const call = async (name: string, input: unknown, options?: CallOptions) => {
    const answer = await client.call(name, input, options);
    if (answer.ok) githubMask(io, answerSecrets(name, answer.data));
    return answer;
  };
  return { server: client.server, call } as OpClient;
}

// ── Machines and cards ──────────────────────────────────────────────────────

export interface Place {
  readonly connection?: import("@kitshn/core/client").MachineConnection;
  readonly checkAllowed?: boolean;
  /** Whether a Session from here goes straight to the machine, or why not. An older kitshn sends none. */
  readonly localRoute?: LocalRouteState;
  /** kitshn still makes the address of its Sessions at Cloudflare. */
  readonly opening?: boolean;
  readonly placeId: string;
  readonly name: string;
  readonly connected: boolean;
  readonly protocol: string;
  /** The platform and architecture of the connected daemon (`win32 x64`). An older Worker sends none. */
  readonly os?: string | null;
  /** The version of the connected daemon. */
  readonly version?: string | null;
}
export interface CardRef {
  readonly id: string;
  /** What the card is (`cardLook`): a workload driver such as `compose` or `port`, `place`, `vault`, ... */
  readonly look: string;
  /** The name that the map shows, else the id. */
  readonly title: string;
  readonly roomId: string;
  readonly placeId: string | null;
  readonly ingress?: "lan" | "tunnel";
  /** Everyone can open it. */
  readonly public: boolean;
  readonly empty?: "publish" | "view";
  /** The live version of a Site on the edge. */
  readonly release?: string;
  /** kitshn still connects its addresses. `failed`: the last try did not work. */
  readonly connecting?: "waiting" | "failed";
  /** What its plugin says about it. `problem`: its settings do not read. */
  readonly status?: { readonly status: string; readonly problem?: string };
  /** The config of each capability of the card. */
  readonly configs: Readonly<Record<string, unknown>>;
  /** Which settings those are, for a change that replaces only them. */
  readonly versions: Readonly<Record<string, number | undefined>>;
}

/** The config of one capability of a card, or an empty object when it has none. */
export const configOf = (card: CardRef, capability: string): Record<string, unknown> => {
  const config = card.configs[capability];
  return isRecord(config) ? config : {};
};
export interface RoomRef {
  readonly id: string;
  readonly name: string;
  /** Everyone can open what is in it. */
  readonly public: boolean;
  /** kitshn says that not everyone can. An older one does not say. */
  readonly closed: boolean;
}
interface AskRef {
  readonly effects: readonly string[];
  readonly id: string;
  readonly op: string;
  readonly text: string;
  readonly callerName: string;
  readonly approverName: string;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const list = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

const statusOf = (value: unknown): Pick<CardRef, "status"> =>
  isRecord(value) && typeof value["status"] === "string"
    ? {
        status: {
          status: value["status"],
          ...(typeof value["problem"] === "string" ? { problem: value["problem"] } : {}),
        },
      }
    : {};

/** One field of each capability of a card in `state.read`. */
const capabilitiesOf = <T>(card: Record<string, unknown>, field: (each: Record<string, unknown>) => T) =>
  Object.fromEntries(
    Object.entries(isRecord(card["capabilities"]) ? card["capabilities"] : {}).map(([key, each]) => [
      key,
      isRecord(each) ? field(each) : undefined,
    ]),
  );

/** The parts of `state.read` that the CLI reads. The Worker owns its schema, so this reads loosely. */
export async function readState(
  client: OpClient,
  input: { readonly _passive?: true } = {},
  options?: CallOptions,
) {
  const state = await callData(client, "state.read", input, options);
  if (!isRecord(state)) return fail("state.read answered with no state.");
  const asks = (value: unknown): AskRef[] =>
    list(value).map((ask) => ({
      id: text(ask["id"]),
      op: text(ask["op"]),
      text: text(ask["text"]),
      effects: Array.isArray(ask["effects"]) ? ask["effects"].map(text) : [],
      callerName: text(ask["callerName"]),
      approverName: text(ask["approverName"]),
    }));
  const viewer = isRecord(state["viewer"]) ? state["viewer"] : {};
  const rooms = list(state["rooms"]);
  /** A Room passes its Wires on to the Rooms and cards in it. */
  const opensToEveryone = (room: Record<string, unknown>): boolean => {
    const parent = rooms.find((each) => each["id"] === room["parentRoomId"]);
    return (
      list(room["wires"]).some(
        (wire) =>
          wire["who"] === EVERYONE_MEMBER_ID &&
          wire["ops"] === null &&
          wire["asks"] === null &&
          (typeof wire["endsAt"] !== "number" || wire["endsAt"] > Date.now()),
      ) ||
      (parent !== undefined && parent !== room && opensToEveryone(parent))
    );
  };
  return {
    /** The Member id of the caller, or empty when the answer names none. */
    viewerId: text(viewer["memberId"]),
    lockdown: state["pauseMode"] === "lockdown",
    viewerName: text(viewer["name"]),
    wireViews: list(state["cards"]).flatMap((card) =>
      list(card["wires"]).filter((wire) => wire["targetKind"] === "card" && wire["targetId"] === card["id"]),
    ),
    members: list(state["members"]).map((member) => ({
      id: text(member["id"]),
      name: text(member["name"]),
      /** `person`, or what else it is. null: a group. */
      kind: text(member["verifier"]) || null,
      /** The email address of a person. Only that person and whoever manages all Members read it. */
      address: member["verifier"] === "person" ? text(member["externalId"]) || null : null,
    })),
    places: list(state["places"]).map((place): Place => ({
      placeId: text(place["placeId"]),
      name: text(place["name"]),
      connected: place["connected"] === true,
      ...(place["opening"] === true ? { opening: true } : {}),
      ...(isRecord(place["connection"])
        ? {
            connection: place["connection"] as unknown as import("@kitshn/core/client").MachineConnection,
            checkAllowed: place["checkAllowed"] === true,
          }
        : {}),
      ...LOCAL_ROUTE_STATES.filter((state) => state === place["localRoute"]).map((localRoute) => ({
        localRoute,
      }))[0],
      protocol: text(place["protocol"]),
      os: typeof place["os"] === "string" ? place["os"] : null,
      version: typeof place["version"] === "string" ? place["version"] : null,
    })),
    rooms: rooms.map((room): RoomRef => ({
      id: text(room["id"]),
      name: text(room["name"]),
      // Older servers name no `publicView`.
      public: room["publicView"] === true || opensToEveryone(room),
      closed: room["publicView"] === false,
    })),
    cards: list(state["cards"]).map((card): CardRef => ({
      id: text(card["id"]),
      look: text(card["look"]),
      title: text(card["name"]) || text(card["id"]),
      roomId: text(card["roomId"]),
      placeId: typeof card["placeId"] === "string" ? card["placeId"] : null,
      public: card["publicView"] === true,
      ...(card["empty"] === "publish" || card["empty"] === "view" ? { empty: card["empty"] } : {}),
      ...(typeof card["release"] === "string" ? { release: card["release"] } : {}),
      ...(card["ingress"] === "lan" || card["ingress"] === "tunnel" ? { ingress: card["ingress"] } : {}),
      ...(card["connecting"] === "waiting" || card["connecting"] === "failed"
        ? { connecting: card["connecting"] }
        : {}),
      ...statusOf(card["status"]),
      configs: capabilitiesOf(card, (each) => each["config"]),
      versions: capabilitiesOf(card, ({ version }) => (typeof version === "number" ? version : undefined)),
    })),
    myAsks: asks(state["myAsks"]),
    asksToAnswer: asks(state["asksToAnswer"]),
    /** The zone of the session hosts, which every member reads. */
    zone: typeof state["zone"] === "string" ? state["zone"] : null,
  };
}

/** The place card of `target`: its id, or the name of the machine. */
export const findPlace = (places: readonly Place[], target: string): Place | null =>
  pickNamed(places, target, "machines", ({ placeId: id, name: label }) => ({ id, label }));

/** The place card of a machine name or place card id. Any other card fails with what it is. */
export async function placeOf(client: OpClient, target: string): Promise<string> {
  return (await machineOf(client, target)).placeId;
}

/**
 * The machine of a name or place card id, with whether it is online. Any other card fails with what it is. `command`: the
 * words after `kitshn run <target>`, so that a line with no machine gets one that works.
 */
export async function machineOf(
  client: OpClient,
  target: string,
  command?: readonly string[],
): Promise<Place> {
  // A line with no command starts nothing, so it must not ask for an approval either.
  const { places, cards } = await readState(client, {}, command?.length === 0 ? { noAsk: true } : {});
  const place = findPlace(places, target);
  if (place !== null) return place;
  const card = cards.find((entry) => entry.id === target);
  if (card !== undefined) {
    const host = places.find((entry) => entry.placeId === card.placeId);
    return usage(
      `${nameWithId(card.title, card.id)} is a ${card.look} card, not a machine.${host === undefined ? "" : ` It runs on ${host.name}.`}`,
    );
  }
  const known = places.map((entry) => nameWithId(entry.name, entry.placeId)).join(", ");
  const unknown = `No machine is named ${safeText(target)}. The machines that you reach: ${known || "none"}.`;
  const [here] = places.toSorted((a, b) => Number(b.connected) - Number(a.connected));
  if (command === undefined || here === undefined) return usage(unknown);
  const word = wordsFor(places.map(({ placeId: id, name: label }) => ({ id, label })));
  const name = [...word].find(([place]) => place.id === here.placeId)![1];
  const line = shellLine(["kitshn", "run", name, "--", target, ...command].map(safeText));
  throw new UsageError(`${unknown}\nTo run ${safeText(target)} on ${name}:\n  ${line}`, false);
}

/** The card of `kitshn stats`: a machine (by name or id), or a Compose app. Any other card fails with what it is. */
export async function statsTarget(
  client: OpClient,
  target: string,
): Promise<{ readonly cardId: string; readonly kind: "place" | "compose"; readonly name: string }> {
  const state = await readState(client);
  const card = findCard(state, target);
  if (card?.look === "place" || card?.look === "compose")
    return { cardId: card.id, kind: card.look, name: card.label };
  if (card !== null)
    return usage(
      `${nameWithId(card.label, card.id)} is a ${card.look} card: stats reads a machine or a Compose app.`,
    );
  return usage(`No machine or card is named ${target}.`);
}

type State = Awaited<ReturnType<typeof readState>>;

/** The card that `word` names: a machine or any other card, by its id or its name. */
export const findCard = ({ places, cards, rooms }: Pick<State, "places" | "cards" | "rooms">, word: string) =>
  pickNamed(
    cardsAndMachines(
      places.map(({ placeId: id, name: label }) => ({ id, label, look: "place" })),
      cards.map((card) => ({ ...card, label: card.title })),
    ),
    word,
    "cards",
    (card) => ({ ...card, where: rooms.find((room) => "roomId" in card && room.id === card.roomId)?.name }),
  );

/** The store that `word` names: by id, else a vault with that name, else any other card with it. */
export function findStore({ cards, rooms }: Pick<State, "cards" | "rooms">, word: string): CardRef | null {
  const pick = (among: readonly CardRef[]) =>
    pickNamed(among, word, "stores", ({ id, title: label, roomId }) => ({
      id,
      label,
      where: rooms.find((room) => room.id === roomId)?.name ?? roomId,
    }));
  return cards.find((card) => card.id === word) ?? pick(cards.filter(isVault)) ?? pick(cards);
}

/** A vault: a card with `values_meta`, which `vault list` names. */
export const isVault = (card: Pick<CardRef, "configs">) => card.configs["values_meta"] !== undefined;

/** A client for a line that names a card or stores, each by its id or its name. */
export interface NamedClient extends OpClient {
  /** The id of the card, as far as a call needed it. */
  readonly card: () => string | undefined;
  /** Whether the names of the line became ids after `error`, so the call is worth another try. */
  readonly again: (error: OpError | undefined) => Promise<boolean>;
}

/**
 * Sends the words as they are, because an id needs no map. Once kitshn finds something missing, the map says what each
 * word is: the id of a card, its name, or neither. It is read once, without a request for approval, and an answer of
 * kitshn stands when it cannot be read.
 */
export function byName(client: OpClient, card?: string, stores: readonly string[] = []): NamedClient {
  const words = [...(card === undefined ? [] : [card]), ...stores];
  let ids = { card, stores };
  let asked = false;
  const again = async (error: OpError | undefined) => {
    const noId = error?.code === "invalid" && words.some((word) => !REQUEST_ID.test(word));
    if (asked || words.length === 0 || (error?.code !== "not-found" && !noId)) return false;
    asked = true;
    const state = await readState(client, {}, { noAsk: true }).catch(() => null);
    if (state === null) return false;
    const idOf = (find: typeof findCard | typeof findStore) => (word: string) =>
      find(state, word)?.id ?? fail(`No card that you see has the ID or the name ${safeText(word)}.`);
    ids = {
      card: card === undefined ? undefined : idOf(findCard)(card),
      stores: stores.map(idOf(findStore)),
    };
    return ids.card !== card || ids.stores.some((id, index) => id !== stores[index]);
  };
  const call = async (name: string, input: unknown, options?: CallOptions) => {
    // Only the words of the line, never what else an input holds, such as the one of `kitshn op`.
    const hasCard = isRecord(input) && card !== undefined && input["cardId"] === card;
    const hasStores = isRecord(input) && stores.length > 0 && input["secrets"] === stores;
    if (!hasCard && !hasStores) return client.call(name, input, options);
    const send = () =>
      client.call(
        name,
        { ...input, ...(hasCard && { cardId: ids.card }), ...(hasStores && { secrets: ids.stores }) },
        options,
      );
    const answer = await send();
    return !answer.ok && "error" in answer && (await again(answer.error)) ? send() : answer;
  };
  return { server: client.server, call, card: () => ids.card, again } as NamedClient;
}

// ── Sessions ────────────────────────────────────────────────────────────────

/**
 * How this caller reaches a session host: the link socket of the daemon, a service token, the `/deploy/session` relay
 * for a GitHub Actions run, or a person's login. Neither Access app of a session host or of `/session` takes a GitHub
 * token, so a run dials the relay with the OIDC token of the same `--server` origin that its ops use (K-811, K-1209).
 */
export async function sessionRoute(remote: Remote): Promise<SessionRoute> {
  return (await availableSessionRoute(remote)) ?? noSession(remote);
}

/** Another login helps only somebody who sees a machine. */
async function noSession(remote: Remote): Promise<never> {
  return fail(
    sessionHosts(await readState(remote.client)).length > 0
      ? sessionLoginMessage(remote.client.server)
      : "This needs a machine, and you reach none that can take it. kitshn ls shows what you reach. Once there is one, run kitshn login again.",
  );
}

export async function availableSessionRoute(remote: Remote): Promise<SessionRoute | null> {
  const { io } = remote;
  if (io.linkSocket !== undefined) return { kind: "link", socket: io.linkSocket };
  const token = serviceToken(io.env);
  if (token !== null) return { kind: "direct", headers: token };
  if (io.env["KITSHN_ATTEST"] || io.env["KITSHN_ATTEST_FILE"])
    return fail(
      "an attested caller opens Sessions through the link socket of its daemon, and this daemon names none. Update kitshn on this machine.",
    );
  // The ops of this run went out with its OIDC token before any login (`credentials`), so the Pass is the repo's.
  if (hasOidc(io.env))
    return {
      kind: "relay",
      server: remote.client.server,
      credentials: credentials(remote.client.server, io.env, remote.fetch),
    };
  const origin = new URL(remote.client.server).origin;
  const sessions = liveToken((await remote.login.read(origin))?.sessions ?? null);
  if (sessions !== null) return { kind: "direct", headers: { [ACCESS_TOKEN_HEADER]: sessions } };
  return null;
}

/** The Pass of an answer, or a failure that names the op. */
export function grantOf(name: string, data: unknown): SessionGrant {
  if (
    isRecord(data) &&
    data["kind"] === "session" &&
    ["jobId", "placeId", "pass", "direct", "relay"].every((field) => typeof data[field] === "string")
  )
    return data as unknown as SessionGrant;
  return fail(`${name} answered no Pass for a Session.`);
}

export const clockTime = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** The Sessions that ended because their time was over, which is no failure to explain. */
const endedInTime = new WeakSet<Session>();
/** A terminal closes without a warning otherwise, and takes the work in it along. */
const WARN_MS = 5 * 60_000;
/**
 * Opens a connection that several people may have approved for a time. It says a little before the end that kitshn
 * closes it, and afterwards why it closed. `what`: `terminal` or `connection`. `again`: the words that ask anew, without
 * a command of the caller, which can hold a secret.
 */
async function openTimed(
  remote: Remote,
  name: string,
  data: unknown,
  [key, route]: readonly [SessionKey, SessionRoute],
  what: string,
  again: readonly string[],
): Promise<Session> {
  const grant = grantOf(name, data);
  const session = await openSession(remote, grant, key, route);
  const { endsAt } = grant;
  if (endsAt === undefined) return session;
  const { io } = remote;
  const at = clockTime(endsAt);
  const left = endsAt - Date.now();
  const closes = `kitshn closes this ${what} at ${at}, as approved.`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (left <= WARN_MS) io.err(closes);
  else
    timer = setTimeout(
      () =>
        io.err(`\n${closes} Work that takes longer goes on with: kitshn run <machine> --detach -- <command>`),
      left - WARN_MS,
    );
  void session.ended.then(({ code }) => {
    clearTimeout(timer);
    // The machine closes it by its own clock. Anything else ended by itself.
    if (code !== SESSION_CLOSE.revoked || Date.now() < endsAt - 5000) return;
    endedInTime.add(session);
    io.err(`\nkitshn closed this ${what} at ${at}, as approved. Ask again with: kitshn ${shellLine(again)}`);
  });
  return session;
}

/** The longest wait for an address that kitshn still makes. */
const OPENING_MS = 30_000;
/** The same where kitshn does not say so. A tunnel that is down looks alike, and there no wait helps. */
const UNREACHED_MS = 10_000;
/** The time between two tries. */
const OPENING_PAUSE_MS = 2000;
/** How a caller ends the wait of `openSession` sooner. */
export interface OpeningLimit {
  /** `--timeout`, which counts from the start of the command. */
  readonly timeoutMs?: number | null;
  readonly signal?: AbortSignal;
}

/**
 * Opens the Session of a Pass. After a join, a machine is connected some seconds before Cloudflare has the address of its
 * Sessions, so this waits for it, and says so once. It repeats only a dial that no machine answered: then the Pass is
 * unused and nothing started. A refusal and a machine that is offline end it at once.
 */
export async function openSession(
  remote: Remote,
  grant: SessionGrant,
  key: SessionKey,
  route: SessionRoute,
  { timeoutMs = null, signal }: OpeningLimit = {},
): Promise<Session> {
  const { io } = remote;
  const { placeId } = grant;
  const started = Date.now();
  const longest = grant.opening ? OPENING_MS : UNREACHED_MS;
  const limit = Math.min(longest, timeoutMs ?? longest);
  let paused = 0;
  let name: string = placeId;
  let said = false;
  /** The machine as kitshn sees it now, or null for a caller who may not see it. */
  const look = async () => {
    const state = await readState(remote.client, { _passive: true }).catch(() => null);
    const place = state?.places.find((each) => each.placeId === placeId) ?? null;
    if (place) name = nameWithId(place.name, placeId);
    return place;
  };
  /** False: the time is over. */
  const pause = async () => {
    if (Math.max(Date.now() - started, paused) + OPENING_PAUSE_MS > limit) return false;
    if (!said)
      io.err(
        `kitshn: ${name} is connected, but its address at Cloudflare ${grant.opening ? "is not ready yet" : "does not answer"}. Waiting up to ${Math.round(limit / 1000)} s for it.`,
      );
    said = true;
    await (io.sleep ?? wait)(OPENING_PAUSE_MS);
    paused += OPENING_PAUSE_MS;
    signal?.throwIfAborted();
    return true;
  };
  const timedOut = (why: string) =>
    timeoutMs !== null && timeoutMs <= limit
      ? new CliError(`Command timed out after ${timeoutMs / 1000} s. Nothing started on ${name}. ${why}`)
      : null;
  let opening = grant.opening === true;
  for (;;)
    try {
      return await dialSession(remote, { ...grant, opening }, key, route);
    } catch (error) {
      if (!(error instanceof SessionError) || !error.unanswered) throw error;
      const place = await look();
      if (!opening) {
        if (place && !place.connected) throw error;
        if (!(await pause())) throw timedOut(error.message) ?? error;
        continue;
      }
      if (place && !place.connected) return fail(`The machine ${name} went offline, so nothing started.`);
      // A caller who may not see the machine cannot ask, so only the pauses count.
      const still = place ? place.opening === true : paused < 2 * OPENING_PAUSE_MS;
      // The pause also stands before the first dial, because a new address takes a moment to be known everywhere.
      if (!(await pause())) {
        const why = "kitshn still makes its address at Cloudflare.";
        throw timedOut(why) ?? new CliError(`${why} Nothing started on ${name}. Try again in a minute.`);
      }
      opening = still;
    }
}

function dialSession(
  remote: Remote,
  grant: SessionGrant,
  key: SessionKey,
  route: SessionRoute,
): Promise<Session> {
  const { local, ...tunnel } = grant;
  const addresses =
    local?.addresses.filter((address) => onOwnNetwork(address, remote.io.interfaces?.())) ?? [];
  return Session.open(
    local && addresses.length > 0 ? { ...tunnel, local: { ...local, addresses } } : tunnel,
    key,
    route,
    remote.io.openSocket ?? webSocket,
    async (failure) => {
      switch (route.kind) {
        case "direct":
          return directProblem(grant.direct, route.headers, remote.fetch, grant.placeId);
        case "relay": {
          // The probe asks the relay with the credentials of the dial, so it hears the same refusal.
          const { url, headers } = await dialOf(grant, route);
          return relayProblem(url, headers, remote.fetch, grant.placeId);
        }
        case "link":
          return linkProblem(failure, grant.placeId);
      }
    },
    remote.io.env["KITSHN_SESSION_DIAGNOSTICS"] === "1" ? (line) => remote.io.err(line) : undefined,
  );
}

const decoder = () => new TextDecoder();

/** Where the stderr of a remote command goes: its bytes, or their text when the io takes no bytes. */
export function stderrOf(io: CliIo): Sink {
  if (io.writeErr !== undefined) return io.writeErr;
  const text = decoder();
  return (bytes) => {
    const line = text.decode(bytes, { stream: true });
    if (line !== "") io.err(line.endsWith("\n") ? line.slice(0, -1) : line);
  };
}

/** A shell's exit code: the code, or 128 and the number of the signal that ended the process. */
export function exitCodeOf(exit: Pick<JobExit, "code" | "signal">): number {
  if (exit.code !== null) return exit.code;
  const number =
    exit.signal === null
      ? undefined
      : constants.signals[`SIG${exit.signal}` as keyof typeof constants.signals];
  return number === undefined ? EXIT.remote : 128 + number;
}

/**
 * A command that could not start (for example a missing program), or whose end is unknown: the code that a shell gives
 * a missing program.
 */
const NOT_STARTED = 127;
// The Bun job shim forwards Error.message, which can omit the ENOENT code.
const MISSING_PROGRAM = /\bENOENT\b|Executable not found in \$PATH/;
/** A command that the caller ended with a second Ctrl-C, as a shell answers SIGINT. */
const INTERRUPTED = 130;

/** The exit code of a Job Session; a Job that did not start, or whose output broke off, says why on stderr. */
function jobCode(io: CliIo, exit: JobExit, shellHint?: string): number {
  if (exit.error === undefined) return exitCodeOf(exit);
  if (shellHint && MISSING_PROGRAM.test(exit.error)) io.err("kitshn: " + shellHint);
  else io.err(`kitshn: the command failed: ${exit.error}`);
  return NOT_STARTED;
}

/**
 * Streams a Job Session to this process: stdout, stderr, stdin (this process's when `true`, or the given bytes), and
 * the local signals. The first INT goes to the Job; a second one closes the Session, which stops the Job.
 */
export async function runJobSession(
  io: CliIo,
  session: Session,
  stdin: boolean | AsyncIterable<Uint8Array>,
  timeoutMs: number | null = null,
  shellHint?: string,
  /** The Job that this Session started, which the machine stops when the Session ends. */
  job?: { readonly cardId: string; readonly jobId: string },
  /** What `timeoutMs` lost already, before the Session was open. */
  waitedMs = 0,
): Promise<number> {
  const check =
    job === undefined
      ? "Check the Job before retrying."
      : `See how it ended before you run it again: kitshn jobs ${shellLine([job.cardId, job.jobId])}\nLong work goes on without this Session if you start it with --detach (not with --sync).`;
  let interrupts = 0;
  let timedOut = false;
  let arrived = 0;
  const timer =
    timeoutMs === null
      ? undefined
      : setTimeout(
          () => {
            timedOut = true;
            session.close(SESSION_CLOSE.ended, "command timed out");
          },
          Math.max(timeoutMs - waitedMs, 1),
        );
  const stop =
    io.onSignal?.((name: LocalSignal) => {
      if (name === "INT" && ++interrupts > 1)
        return session.close(SESSION_CLOSE.ended, "closed by the caller");
      if (name === "INT") io.err("kitshn: sent INT to the command; press Ctrl-C again to close the Session.");
      session.send({ channel: "signal", stream: 0, name });
    }) ?? (() => {});
  try {
    const exit = await pumpJob(session, {
      stdout: (bytes) => {
        arrived += bytes.byteLength;
        return io.write(bytes);
      },
      stderr: stderrOf(io),
      stdin: stdin === true ? (io.input?.() ?? null) : stdin === false ? null : stdin,
    });
    return jobCode(io, exit, shellHint);
  } catch (error) {
    if (!(error instanceof SessionError)) throw error;
    if (timedOut)
      return fail(
        `Command timed out after ${timeoutMs! / 1000} s. ${job ? `This told the machine to stop Job ${job.jobId}.` : "Closed the Session."} ${check}`,
      );
    if (interrupts > 1) return INTERRUPTED;
    const cut = `${error.message} Its output is not complete: ${arrived} bytes arrived.`;
    if (job === undefined) throw new SessionError(cut, error.passing);
    throw new SessionError(
      `${cut} The machine stops Job ${job.jobId} once it notices, but nobody confirmed that here. ${check}`,
      error.passing,
    );
  } finally {
    clearTimeout(timer);
    stop();
  }
}

// ── run and do ──────────────────────────────────────────────────────────────

export interface RunFlags {
  readonly cwd: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  /** Keys of `secrets` that the command takes although they change how programs start. */
  readonly allowKeys: readonly string[];
  /** Send this process's stdin to the command, over the Session. */
  readonly stdin: boolean;
  /** Nobody named it, so a command that waits for approvals runs without it, or not at all if it holds a file. */
  readonly stdinByDefault?: "drop" | "refuse";
  /** A file as the whole input, which the machine checks before it starts the command. */
  readonly stdinFile?: string;
  readonly detach: boolean;
  readonly notify: boolean;
  /** Wait on kitshn for the end (`wait: true`), with no Session, and print the result as JSON. */
  readonly json: boolean;
  readonly sh: string | undefined;
  /** A local script to run in place of a command: its path, or `-` for stdin. The words of the command are its arguments. */
  readonly script?: string;
  /** The server limits a JSON wait. The CLI closes a streaming Session at the deadline. */
  readonly timeoutMs: number | null;
}

const supportsSh = (machine: Place) => /^(linux|darwin)\b/.test(machine.os ?? "");

/** Only --sh replaces argv. Use the remote OS, never the platform of this CLI. */
export function runArgv(machine: Place, argv: readonly string[], sh: string | undefined) {
  if (sh === undefined) return argv;
  if (!supportsSh(machine))
    return fail(
      `--sh needs /bin/sh on Linux or macOS. This machine reports ${safeText(machine.os || "no OS")}. Use -- <program> [args...] instead.`,
    );
  return ["/bin/sh", "-c", "--", sh];
}

/** `--script`: the whole text, and its file name if that is safe on the machine. */
async function scriptInput(io: CliIo, path: string) {
  const bytes: Uint8Array[] = [];
  let size = 0;
  const input = path === "-" ? io.input?.() : undefined;
  if (path === "-" && !input) return usage("--script - needs a script on stdin.");
  try {
    for await (const chunk of input ?? createReadStream(resolve(io.cwd, path), { end: SCRIPT_MAX_BYTES })) {
      bytes.push(chunk as Uint8Array);
      if ((size += (chunk as Uint8Array).byteLength) > SCRIPT_MAX_BYTES) break;
    }
  } catch (error) {
    return usage(`--script cannot read ${safeText(path)}: ${errorText(error)}`);
  }
  if (size > SCRIPT_MAX_BYTES)
    return usage(
      `--script takes at most ${SCRIPT_MAX_BYTES / 1024} KB. Copy a larger file with kitshn cp, then run it there.`,
    );
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(bytes));
  } catch {
    return usage("--script takes a text file. Copy a program with kitshn cp, then run it there.");
  }
  if (scriptLines(text).length > SCRIPT_MAX_LINES)
    return usage(
      `--script takes at most ${SCRIPT_MAX_LINES} lines, because somebody can have to read them. Copy a longer one with kitshn cp, then run it there.`,
    );
  if (!isScript(text)) return usage("--script needs a text file that is not empty.");
  // The system looks for a program whose name ends with it, and its message shows nothing of that.
  if (/^#![^\n]*\r(\n|$)/.test(text))
    return usage(
      "The first line of this script ends as on Windows, so Linux and macOS find no such program. Save it with LF line ends.",
    );
  const name = basename(path);
  return { text, ...(SCRIPT_NAME.test(name) ? { name } : {}) };
}

/** All of a file, read before anybody is asked, so a later change of it changes nothing. */
function inputFile(path: string): Uint8Array {
  // One byte more shows that a file is too large, whatever its size is.
  const bytes = new Uint8Array(EXACT_INPUT_MAX_BYTES + 1);
  let size = 0;
  try {
    const file = openSync(path, "r");
    try {
      for (let read = -1; read !== 0 && size < bytes.length; size += read)
        read = readSync(file, bytes, size, bytes.length - size, null);
    } finally {
      closeSync(file);
    }
  } catch (error) {
    return usage(`--stdin-file cannot read ${safeText(path)}: ${errorText(error)}`);
  }
  if (size <= EXACT_INPUT_MAX_BYTES) return bytes.slice(0, size);
  return usage(
    `--stdin-file takes at most ${EXACT_INPUT_MAX_BYTES / 1024 / 1024} MB. Copy a larger file with kitshn cp first.`,
  );
}
async function* only(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

/** The input fields of `exec.run` and `action.<name>` besides the target, and the Session key when one opens. */
async function runInput(flags: RunFlags) {
  const session = !flags.json && !flags.detach;
  const file = flags.stdinFile === undefined ? null : inputFile(flags.stdinFile);
  if (file && !session)
    return usage("--stdin-file needs the output here: it goes with neither --json nor --detach.");
  const key = session ? await sessionKey() : null;
  const input = {
    ...(flags.cwd === null ? {} : { cwd: flags.cwd }),
    ...(Object.keys(flags.env).length === 0 ? {} : { env: flags.env }),
    ...(flags.secrets.length === 0 ? {} : { secrets: flags.secrets }),
    ...(flags.allowKeys.length === 0 ? {} : { allowKeys: flags.allowKeys }),
    stdin: session && (flags.stdin || file !== null),
    ...(file
      ? { input: { bytes: file.byteLength, sha256: createHash("sha256").update(file).digest("hex") } }
      : {}),
    ...(session && flags.stdin && flags.stdinByDefault && !file
      ? { stdinByDefault: flags.stdinByDefault }
      : {}),
    ...(flags.detach ? { detach: true } : flags.json ? { wait: true } : {}),
    ...(flags.json && flags.timeoutMs !== null ? { timeoutMs: flags.timeoutMs } : {}),
    ...(flags.notify ? { notify: true } : {}),
    ...(key === null ? {} : { key: key.thumbprint }),
  };
  return { input, key, file };
}

/** What `exec.run` and `action.<name>` answered: a Session, the end of the Job (`wait`), or the started Job. */
async function finishRun(
  remote: Remote,
  name: string,
  cardId: string,
  data: unknown,
  key: SessionKey | null,
  route: SessionRoute | null,
  flags: RunFlags,
  file: Uint8Array | null,
  shellHint?: string,
): Promise<number> {
  const { io } = remote;
  if (!isRecord(data)) return fail(`${name} answered no result.`);
  if (flags.notify && data["notifies"] === false)
    io.err("kitshn: --notify reaches no device now, so nobody gets a push when this ends.");
  if (data["kind"] === "done") {
    const exitCode = typeof data["exitCode"] === "number" ? data["exitCode"] : null;
    const signal = typeof data["signal"] === "string" ? data["signal"] : null;
    if (flags.json) io.out(JSON.stringify(data));
    else {
      await io.write(new TextEncoder().encode(text(data["stdout"])));
      await stderrOf(io)(new TextEncoder().encode(text(data["stderr"])));
    }
    if (data["truncated"] === true)
      io.err(`kitshn: the output was longer than ${name} keeps; read it all with kitshn jobs logs.`);
    return exitCodeOf({ code: exitCode, signal });
  }
  if (data["kind"] === "started") {
    const jobId = text(data["jobId"]);
    io.out(flags.json ? JSON.stringify({ jobId }) : jobId);
    io.err(`kitshn: the Job runs. Read it with kitshn jobs logs ${cardId} ${jobId}.`);
    return EXIT.ok;
  }
  const grant = grantOf(name, data);
  if (key === null || route === null)
    return fail(`${name} answered a Session that this call did not ask for.`);
  const without = data["stdin"] === false;
  if (file && data["checksInput"] !== true)
    return fail(
      "This kitshn cannot check a file before the command starts, so nothing was sent and nothing ran. Update kitshn, or copy the file with kitshn cp first.",
    );
  const started = Date.now();
  const session = await openSession(remote, grant, key, route, { timeoutMs: flags.timeoutMs });
  return runJobSession(
    io,
    session,
    file ? only(file) : flags.stdin && !without,
    flags.timeoutMs,
    shellHint,
    { cardId, jobId: grant.jobId },
    Date.now() - started,
  );
}

/** `kitshn run <word>` of a caller that kitshn tells no machines: the word may be the machine or the command. */
export const noCommand = (word: string) =>
  new UsageError(
    `run needs a machine, and a command after --, such as:\n  kitshn run <machine> -- ${shellLine([safeText(word)])}`,
    false,
  );

/** `kitshn run <machine|card> -- <command...>`: `exec.run` on the place card. */
export async function run(remote: Remote, target: string, argv: readonly string[], flags: RunFlags) {
  const script = flags.script === undefined ? null : await scriptInput(remote.io, flags.script);
  const machine = await machineOf(
    remote.client,
    target,
    flags.sh === undefined && !script ? argv : undefined,
  ).catch((error: unknown) => {
    // Who cannot read the map still learns what the line lacks.
    if (argv.length > 0 || flags.sh !== undefined || script || error instanceof UsageError) throw error;
    return null;
  });
  if (machine === null) throw noCommand(target);
  if (argv.length === 0 && flags.sh === undefined && !script)
    throw new UsageError(
      `run needs a command after --, such as:\n  ${shellLine(["kitshn", "run", safeText(target), "--", "df", "-h"])}`,
      false,
    );
  const cardId = machine.placeId;
  const command = runArgv(machine, argv, flags.sh);
  const route = flags.json || flags.detach ? null : await sessionRoute(remote);
  const { input, key, file } = await runInput(flags.script === "-" ? { ...flags, stdin: false } : flags);
  // A single word may be a valid executable path. Suggest a shell only after the actual spawn failed.
  const line = command.length === 1 && !script ? command[0] : undefined;
  const hint =
    line &&
    supportsSh(machine) &&
    /[\s;&|<>$`]/.test(line) &&
    safeText(line) === line &&
    safeText(target) === target
      ? "For a shell command, use " + shellLine(["kitshn", "run", target, "--sh", line])
      : undefined;
  const answer = await remote.client.call("exec.run", {
    cardId,
    ...(script
      ? { script: { ...script, ...(argv.length > 0 ? { args: [...argv] } : {}) } }
      : { argv: command }),
    ...input,
  });
  if (hint && !answer.ok && "error" in answer && MISSING_PROGRAM.test(answer.error.message))
    return fail(hint);
  const data = dataOf(remote.client, "exec.run", answer);
  return finishRun(remote, "exec.run", cardId, data, key, route, flags, file, hint);
}

/** Whether no machine runs this Action. An unknown one too, so that kitshn says that it is not there. */
async function runsWithoutMachine(client: OpClient, cardId: string, action: string): Promise<boolean> {
  const card = (await readState(client)).cards.find(({ id }) => id === cardId);
  const found = card && configOf(card, "actions")[action];
  return card !== undefined && (!isRecord(found) || found["kind"] === "http");
}

/** `kitshn do <card> <action> [name=value...]`: `action.<name>`, with the argv that the card body holds. */
export async function doAction(
  remote: Remote,
  cardId: string,
  action: string,
  pairs: readonly string[],
  flags: RunFlags,
) {
  // The name goes into the op path, so it must never carry `/` or `#`.
  if (!ACTION_NAME.test(action)) return usage(`${action} is no Action name (${ACTION_NAME.source}).`);
  if (Object.keys(flags.env).length > 0)
    return usage("An Action takes no --env: it gets its environment from its --secrets stores only.");
  const params: Record<string, string> = {};
  for (const pair of pairs) {
    const equals = pair.indexOf("=");
    if (equals < 1) return usage(`An Action param is name=value, not ${pair}.`);
    params[pair.slice(0, equals)] = pair.slice(equals + 1);
  }
  const name = `action.${action}`;
  const session = !flags.json && !flags.detach;
  const route = session ? await availableSessionRoute(remote) : null;
  // kitshn itself calls the address of an `http` Action, so that one needs no login for a machine.
  const here = session && route === null;
  if (here && !(await runsWithoutMachine(remote.client, cardId, action))) return noSession(remote);
  const { input, key, file } = await runInput(here ? { ...flags, json: true, timeoutMs: null } : flags);
  const data = await callData(remote.client, name, { cardId, params, ...input });
  return finishRun(remote, name, cardId, data, key, route, flags, file);
}

// ── ssh ─────────────────────────────────────────────────────────────────────

/** The port that `kitshn ssh` dials. The daemon allows only the ports of the job spec, which for `exec.ssh` is sshd. */
export const SSH_PORT = 22;
/** The variable that tells `kitshn-ssh --kitshn-proxy` the socket of its `kitshn ssh`. */
export const SSH_SOCKET_ENV = "KITSHN_SSH_SOCKET";
/**
 * The first argument of `kitshn-ssh` as the ProxyCommand of `kitshn ssh`. It starts with `-`, so no host of an ssh
 * call, such as a machine named `proxy`, can take its place.
 */
export const SSH_PROXY_FLAG = "--kitshn-proxy";

/** ssh expands `%h` and its kin in ProxyCommand, CertificateFile, UserKnownHostsFile and `-i`, so a literal `%` is `%%`. */
const sshPercent = (word: string) => word.replaceAll("%", "%%");

/** One word for a Windows command line, as the C runtime reads it: a backslash before a quote doubles. */
function windowsWord(word: string): string {
  let quoted = '"';
  let slashes = 0;
  for (const char of word) {
    if (char === "\\") {
      slashes++;
      continue;
    }
    quoted += char === '"' ? `${"\\".repeat(slashes * 2 + 1)}"` : `${"\\".repeat(slashes)}${char}`;
    slashes = 0;
  }
  return `${quoted}${"\\".repeat(slashes * 2)}"`;
}

/**
 * One word of a ProxyCommand. OpenSSH runs it with `$SHELL -c` on POSIX, so the word goes in single quotes. Windows
 * OpenSSH starts it with no shell, and the program reads its command line by the rules of the C runtime.
 */
const proxyWord = (word: string, platform: NodeJS.Platform) =>
  platform === "win32" ? windowsWord(sshPercent(word)) : `'${sshPercent(word).replaceAll("'", "'\\''")}'`;

/**
 * A path as the value of an ssh option: OpenSSH splits it with quotes and backslash escapes. Windows paths take `/`,
 * which needs no escape and which OpenSSH releases before 8.7 also read.
 */
function optionPath(path: string, platform: NodeJS.Platform): string {
  const plain = platform === "win32" ? path.replaceAll("\\", "/") : path;
  return `"${sshPercent(plain).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * The known host keys of `kitshn ssh`, in the config folder of the CLI. The first `kitshn ssh` to a machine keeps its
 * key (trust on first use): the path to its sshd is already authenticated by Access, the Pass, and the daemon that
 * dials the loopback of that machine.
 */
const sshKnownHosts = (env: Readonly<Record<string, string | undefined>>) =>
  join(configDir(env), "known_hosts");

/**
 * The arguments of the system `ssh` for `kitshn ssh`: the short-lived key and certificate, the ProxyCommand, and the
 * host key of the machine in the known hosts of kitshn.
 */
export function sshArgs(options: {
  readonly dir: string;
  readonly placeId: string;
  readonly user: string;
  readonly knownHosts: string;
  readonly sshCommand: readonly string[];
  readonly command: readonly string[];
  readonly platform?: NodeJS.Platform;
}): string[] {
  const { dir, placeId, platform = process.platform } = options;
  const proxy = [...options.sshCommand, SSH_PROXY_FLAG, placeId].map((word) => proxyWord(word, platform));
  return [
    "-i",
    sshPercent(join(dir, "id")),
    "-o",
    `CertificateFile=${optionPath(join(dir, "id-cert.pub"), platform)}`,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    `ProxyCommand=${proxy.join(" ")}`,
    // The host key of the machine, under a name that no other host shares, in a file of kitshn alone.
    "-o",
    `HostKeyAlias=kitshn-${placeId}`,
    "-o",
    `UserKnownHostsFile=${optionPath(options.knownHosts, platform)}`,
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-l",
    options.user,
    placeId,
    ...options.command,
  ];
}

/** Runs a program to its end; a missing program fails with `missing`. */
const tool = (command: string, args: readonly string[], missing: string) =>
  new Promise<void>((done, reject) =>
    execFile(command, [...args], (error) =>
      error === null
        ? done()
        : reject(new CliError(error.code === "ENOENT" ? missing : `${command} failed: ${errorText(error)}`)),
    ),
  );

/**
 * Waits for a child process and answers its exit code, or 128 and the number of the signal that ended it; a missing
 * program fails with `missing`.
 */
export function exitOf(child: ChildProcess, missing: string): Promise<number> {
  return new Promise((done, reject) => {
    child.on("error", (error: NodeJS.ErrnoException) =>
      reject(new CliError(error.code === "ENOENT" ? missing : errorText(error))),
    );
    // Node names a signal with its `SIG`, and a Job without.
    child.on("close", (code, signal) =>
      done(exitCodeOf({ code, signal: signal?.replace(/^SIG/, "") ?? null })),
    );
  });
}

export function listen(server: Server, at: string | { readonly host: string; readonly port: number }) {
  return new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(typeof at === "string" ? at : { host: at.host, port: at.port }, () => {
      server.off("error", reject);
      done();
    });
  });
}

/** A local signal that came before the system ssh started. */
class Interrupted extends Error {
  readonly signal: LocalSignal;
  constructor(signal: LocalSignal) {
    super(`SIG${signal}`);
    this.signal = signal;
  }
}

/**
 * `kitshn ssh [user@]<machine> [-- command...]`: a short-lived key, `exec.ssh` for its certificate and a Pass, then the
 * system `ssh` with `kitshn-ssh --kitshn-proxy` as ProxyCommand. The proxy reaches this process on a private socket,
 * and each of its connections becomes a `dial` stream to sshd. A local signal before ssh starts stops the command, and
 * after that goes to ssh. With no user, ssh logs in as the user that `exec.ssh` answers: the daemon's (K-638).
 */
export async function ssh(remote: Remote, target: string, user: string | null, command: readonly string[]) {
  const at = target.lastIndexOf("@");
  const login = user ?? (at > 0 ? target.slice(0, at) : null);
  const placeId = await placeOf(remote.client, at > 0 ? target.slice(at + 1) : target);
  const route = await sessionRoute(remote);
  const dir = mkdtempSync(join(tmpdir(), "kitshn-ssh-"));
  let child: ChildProcess | null = null;
  let interrupt: (signal: LocalSignal) => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = (signal) => reject(new Interrupted(signal));
  });
  interrupted.catch(() => {});
  const step = <T>(work: Promise<T>) => Promise.race([work, interrupted]);
  const stop =
    remote.io.onSignal?.((signal) =>
      child === null ? interrupt(signal) : void child.kill(`SIG${signal}`),
    ) ?? (() => {});
  let opening: Promise<Session> | null = null;
  let dials: DialServer | null = null;
  const missing = (program: string) =>
    opensshClientMissing(
      program,
      process.platform,
      process.platform === "linux" ? linuxPackageManager((name) => onPath(name)) : null,
    );
  try {
    await step(
      tool(
        "ssh-keygen",
        ["-q", "-t", "ed25519", "-N", "", "-C", "kitshn", "-f", join(dir, "id")],
        missing("ssh-keygen"),
      ),
    );
    const key = await step(sessionKey());
    const sshPublicKey = readFileSync(join(dir, "id.pub"), "utf8").trim();
    const data = await step(
      callData(remote.client, "exec.ssh", {
        cardId: placeId,
        ...(login === null ? {} : { user: login }),
        sshPublicKey,
        key: key.thumbprint,
      }),
    );
    const cert = isRecord(data) ? data["cert"] : undefined;
    if (typeof cert !== "string" || cert === "") return fail("exec.ssh answered no certificate.");
    const answered = isRecord(data) ? data["user"] : undefined;
    if (typeof answered !== "string" || answered === "") return fail("exec.ssh answered no user.");
    writeFileSync(join(dir, "id-cert.pub"), `${cert.trim()}\n`, { mode: 0o600 });
    const again = ["ssh", ...(user === null ? [] : ["--user", user]), target];
    opening = openTimed(remote, "exec.ssh", data, [key, route], "terminal", again);
    dials = dialServer(await step(opening), SSH_PORT, remote.io.err);
    const socket =
      process.platform === "win32" ? `\\\\.\\pipe\\kitshn-ssh-${randomUUID()}` : join(dir, "proxy.sock");
    await step(listen(dials.server, socket));
    const knownHosts = sshKnownHosts(remote.io.env);
    mkdirSync(dirname(knownHosts), { recursive: true, mode: 0o700 });
    const args = sshArgs({
      dir,
      placeId,
      user: answered,
      knownHosts,
      sshCommand: remote.io.sshCommand ?? ["kitshn-ssh"],
      command,
    });
    child = spawn("ssh", args, { stdio: "inherit", env: { ...process.env, [SSH_SOCKET_ENV]: socket } });
    return await exitOf(child, missing("ssh"));
  } catch (error) {
    if (error instanceof Interrupted) return exitCodeOf({ code: null, signal: error.signal });
    throw error;
  } finally {
    stop();
    dials?.close();
    void opening?.then(
      (session) => session.close(),
      () => {},
    );
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── forward and connect ─────────────────────────────────────────────────────

interface DialServer {
  readonly server: Server;
  /** Stops listening and destroys each local connection. */
  close(): void;
}

/**
 * A local server whose each connection is a `dial` stream to `port`, half-open as the stream is (`bridgeDial`). Each
 * local connection ends when the Session ends, or at `close`.
 */
function dialServer(session: Session, port: number, log: (line: string) => void): DialServer {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    bridgeDial(session, socket, port, log);
  });
  const close = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  void session.ended.then(close);
  return { server, close };
}

/** Serves local TCP connections on `local`, each one a `dial` to `port`, until a local signal or the Session ends. */
async function serveDials(io: CliIo, session: Session, port: number, local: number, fallback: boolean) {
  const dials = dialServer(session, port, io.err);
  let stop = () => {};
  try {
    try {
      await listen(dials.server, { host: "127.0.0.1", port: local });
    } catch (error) {
      if (!fallback || (error as NodeJS.ErrnoException).code !== "EADDRINUSE")
        return fail(`cannot listen on localhost:${local}: ${errorText(error)}`);
      await listen(dials.server, { host: "127.0.0.1", port: 0 });
    }
    const address = dials.server.address();
    io.out(`connect to localhost:${typeof address === "object" && address !== null ? address.port : local}`);
    const signal = new Promise<"signal">(
      (done) => (stop = io.onSignal?.(() => done("signal")) ?? (() => {})),
    );
    const end = await Promise.race([signal, session.ended]);
    if (end === "signal") return EXIT.ok;
    if (!endedInTime.has(session)) io.err(`kitshn: ${closeText(end.code, end.reason)}`);
    return EXIT.failed;
  } finally {
    stop();
    dials.close();
    session.close();
  }
}

const portOf = (value: string, what: string) => {
  const port = Number(value);
  return validPort(port) ? port : usage(`${what} takes a port from 1 to 65535, not ${value}.`);
};

/** `kitshn forward <machine> <port>[:<local>]`: `exec.forward`, served on localhost. Without `<local>`, any port will do. */
export async function forward(remote: Remote, target: string, ports: string) {
  const [remotePort = "", localPort] = ports.split(":");
  const port = portOf(remotePort, "forward");
  const local = localPort === undefined ? port : portOf(localPort, "forward");
  const cardId = await placeOf(remote.client, target);
  const route = await sessionRoute(remote);
  const key = await sessionKey();
  const data = await callData(remote.client, "exec.forward", { cardId, port, key: key.thumbprint });
  const again = ["forward", target, ports];
  const session = await openTimed(remote, "exec.forward", data, [key, route], "connection", again);
  return serveDials(remote.io, session, port, local, localPort === undefined);
}

/** `kitshn connect <port card> [--port <local>]`: one Session of `ports.connect`, each local connection a stream. */
export async function connect(remote: Remote, target: string, local: number | null) {
  const state = await readState(remote.client);
  const found = findCard(state, target);
  const card = state.cards.find((entry) => entry.id === found?.id);
  const label = found === null ? safeText(target) : nameWithId(found.label, found.id);
  if (card?.look !== "port") return usage(`${label} is no port card that you reach.`);
  const cardId = card.id;
  const body = configOf(card, "workload");
  if (body["protocol"] === "udp") return usage(`${label} is a UDP port; kitshn connect carries TCP only.`);
  const port =
    typeof body["port"] === "number" ? body["port"] : fail(`the port card ${label} names no port.`);
  const route = await sessionRoute(remote);
  const key = await sessionKey();
  const data = await callData(remote.client, "ports.connect", { cardId, key: key.thumbprint });
  const session = await openTimed(remote, "ports.connect", data, [key, route], "connection", [
    "connect",
    target,
    ...(local === null ? [] : ["--port", String(local)]),
  ]);
  return serveDials(remote.io, session, port, local ?? port, local === null);
}

// ── cp ──────────────────────────────────────────────────────────────────────

type CpEnd =
  | { readonly kind: "local"; readonly path: string; readonly typed: string }
  | { readonly kind: "remote"; readonly target: string; readonly path: string };

/** `<machine>:<path>`, or a local path. A one-letter name before `:` is a Windows drive, not a machine. */
export function cpEnd(arg: string, cwd: string): CpEnd {
  const target = remoteEndpoint(arg);
  if (target !== null) return { kind: "remote", target, path: arg.slice(target.length + 1) || "." };
  return { kind: "local", path: resolve(cwd, arg), typed: arg };
}

/** Whether the path itself says that it is a folder: it ends with `/`, `.` or `..`. */
const saysFolder = (path: string, windows: boolean) =>
  (windows ? /(^|[/\\:])\.{0,2}$/ : /(^|\/)\.{0,2}$/).test(path);

/** A path that only Windows reads: it starts with a drive (`C:`) or holds a backslash. */
export const isWindowsPath = (path: string) => /^[A-Za-z]:/.test(path) || path.includes("\\");

/** Whether a machine runs Windows, from the `os` that its daemon reported, or else from the form of the path. */
const onWindows = (place: Place, path: string) => place.os?.startsWith("win32") ?? isWindowsPath(path);

/** The remote argv that writes `path` (a file or a folder) as a tar stream on stdout. */
export function tarCreate(path: string, windows = isWindowsPath(path)): string[] {
  const paths = windows ? win32 : posix;
  // `parse` handles POSIX roots (`/`), Windows drive roots (`C:\`, `C:`) and UNC share roots (`\\server\share`):
  // all have an empty `base`, so tar packs the whole folder with `.`.
  const { dir, base } = paths.parse(path);
  // `./` keeps a name that starts with `-` from being an option.
  return ["tar", "-cf", "-", "-C", dir || ".", base.startsWith("-") ? `./${base}` : base || "."];
}

/** A remote command, and the variables that it reads. */
export interface RemoteCommand {
  readonly argv: readonly [string, ...string[]];
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * The remote command that unpacks a tar stream from stdin into the folder `dir`, which it makes when missing. Windows
 * has no `sh`, so it runs in `cmd`. The folder goes in a variable, already in quotes: the job-shim quotes each
 * argument as a C program reads it, so a `"` in the script would reach `cmd` as `\"`. `cmd` expands `!...!` after it
 * read the line, so no character of the folder (`&`, `%`, `^`, `!`) changes the command. `mkdir` fails quietly on a
 * folder that exists, and `tar -C` then says why a folder is missing.
 */
export function tarExtract(dir: string, windows = isWindowsPath(dir)): RemoteCommand {
  if (!windows) return { argv: ["sh", "-c", 'mkdir -p -- "$1" && exec tar -xf - -C "$1"', "kitshn-cp", dir] };
  if (/["\0\r\n]/.test(dir)) throw new CliError("a Windows folder path cannot hold quotes or line breaks.");
  const folder = dir.replaceAll("/", "\\");
  // A `\` before the closing quote would escape it for tar: `C:\dir\` becomes `C:\dir\.`.
  const quoted = `"${folder.endsWith("\\") ? `${folder}.` : folder}"`;
  return {
    argv: [
      "cmd.exe",
      "/d",
      "/s",
      "/e:on",
      "/v:on",
      "/c",
      "mkdir !KITSHN_CP_DIR! 2>nul & tar -xf - -C !KITSHN_CP_DIR!",
    ],
    env: { KITSHN_CP_DIR: quoted },
  };
}

/**
 * Bytes that one side pushes and the other reads, one chunk at a time: a push resolves when the chunk is taken. A
 * reader that ends early calls `stop`, which fails each waiting push and each later one, so the writer stops too.
 */
function channel() {
  type Item = {
    readonly bytes: Uint8Array;
    readonly taken: () => void;
    readonly dropped: (error: Error) => void;
  };
  const items: Item[] = [];
  let size = 0;
  let ended = false;
  let stopped = false;
  let failure: unknown;
  let wake: (() => void) | null = null;
  const dropped = () => new CliError("the copy stopped, because the side that unpacks it ended first.");
  return {
    push: (bytes: Uint8Array) =>
      new Promise<void>((taken, drop) => {
        if (stopped) return drop(dropped());
        size += bytes.byteLength;
        items.push({ bytes, taken, dropped: drop });
        wake?.();
      }),
    end: () => {
      ended = true;
      wake?.();
    },
    /** The bytes that went in. */
    get size() {
      return size;
    },
    /** Ends the channel from the side that takes the bytes. True when the side that pushes had not ended yet. */
    get finished() {
      return ended && !stopped;
    },
    stop: (error?: unknown) => {
      failure ??= error;
      const cut = !ended;
      stopped = ended = true;
      for (const item of items.splice(0)) item.dropped(dropped());
      wake?.();
      return cut;
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const item = items.shift();
        if (item !== undefined) {
          item.taken();
          yield item.bytes;
          continue;
        }
        if (failure) throw failure;
        if (ended) return;
        await new Promise<void>((done) => (wake = done));
        wake = null;
      }
    },
  };
}

/** Resolves when `into` can take more, or is gone. */
const drained = (into: Writable) =>
  new Promise<void>((done) => {
    const resume = () => {
      into.off("drain", resume);
      into.off("close", resume);
      done();
    };
    into.on("drain", resume);
    into.on("close", resume);
  });

/** Writes `bytes` into `into`. A reader that exits early breaks the pipe (EPIPE): the writes stop, and its exit says why. */
async function writeAll(bytes: AsyncIterable<Uint8Array>, into: Writable) {
  into.on("error", () => {});
  for await (const chunk of bytes) {
    if (into.destroyed) break;
    if (!into.write(chunk)) await drained(into);
  }
  if (!into.destroyed) into.end();
}

/** The value of a settled promise, or its error thrown. */
function valueOf<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

// The source identifies folders before a receiver starts. Each regular-file endpoint runs once,
// under its own fresh Pass. Only a successful source exit becomes EOF at the receiver.
async function copyOnce(remote: Remote, source: CpEnd, sink: CpEnd, route: SessionRoute, file: FileCopy) {
  const { COPY_COMMAND, UNKNOWN_COPY_ROLE, copyEndpoint } = await import("./send.ts");
  /** After a break, kitshn or the machine can be away for a moment too. */
  const passing = async <T>(call: Promise<T>) => {
    try {
      return await call;
    } catch (error) {
      const { problem, again } = readProblem(remote.io, error);
      throw file.again && again ? new SessionError(problem, true) : error;
    }
  };
  const placeOf = async (end: CpEnd) => {
    if (end.kind === "local") return null;
    const place = file.places.get(end.target) ?? (await machineOf(remote.client, end.target));
    file.places.set(end.target, place);
    return place;
  };
  const sourcePlace = await placeOf(source);
  const paths = (sourcePlace ? onWindows(sourcePlace, source.path) : process.platform === "win32")
    ? win32
    : posix;
  const name = paths.basename(source.path);
  const binding = createHash("sha256")
    .update(JSON.stringify([remote.client.server, sourcePlace?.placeId ?? "local", source.path]))
    .digest("hex");
  const data = channel();
  const reply = channel();
  const sessions: Session[] = [];
  const abort = new AbortController();
  const run = async (
    place: Place | null,
    argv: string[],
    stdin: AsyncIterable<Uint8Array>,
    stdout: (bytes: Uint8Array) => Promise<void>,
  ) => {
    if (!place) return copyEndpoint(argv, remote.io.cwd, stdin, stdout, () => abort.signal.throwIfAborted());
    const key = await sessionKey();
    const input = { cardId: place.placeId, argv, stdin: true, key: key.thumbprint };
    // Nobody waits for an approval in the middle of a copy, so a new try never asks for one. When the other side goes
    // away during the wait, the wait ends too, because its approval would start a copy that has no source.
    const call = callData(remote.client, "exec.run", input, {
      stopWaiting: abort.signal,
      ...(file.again ? { noAsk: true } : {}),
    });
    const grant = grantOf("exec.run", await passing(call));
    abort.signal.throwIfAborted();
    const { local: _local, ...tunnel } = grant;
    const session = await openSession(remote, file.tunnelOnly ? tunnel : grant, key, route, {
      signal: abort.signal,
    });
    sessions.push(session);
    session.watchClosely();
    file.ways.add(wayOf(session, route));
    if (sessions.length === (source.kind === sink.kind ? 2 : 1)) file.started = true;
    abort.signal.throwIfAborted();
    const exit = await pumpJob(session, { stdin, stdout, stderr: stderrOf(remote.io) }).catch((error) => {
      // Not when this side closed it, because the other Session of the copy broke.
      if (session.local && !abort.signal.aborted) file.tunnelOnly = true;
      throw error;
    });
    if (exit.error === UNKNOWN_COPY_ROLE)
      throw new CliError(
        `${place.name} runs an older kitshn, which copies a file only into a folder. Update kitshn on it, or end the path with / to name a folder.`,
      );
    if (exit.code !== 0 || exit.error !== undefined)
      throw new CliError(
        exit.error ?? "The file copy failed. Check that the machine runs a current kitshn daemon.",
      );
  };
  const first = Promise.withResolvers<boolean>();
  let identified = false;
  let awaitingOffset = false;
  const read = run(sourcePlace, [COPY_COMMAND, "read", source.path], reply, async (bytes) => {
    if (!identified) {
      identified = true;
      const folder = Buffer.from(bytes).toString() === "null";
      first.resolve(!folder);
      if (folder) return;
      const about: unknown = JSON.parse(Buffer.from(bytes).toString());
      if (isRecord(about) && typeof about["size"] === "number") file.size = about["size"];
    } else if (awaitingOffset) {
      const answer: unknown = JSON.parse(Buffer.from(bytes).toString());
      file.verified = isRecord(answer) && typeof answer["start"] === "number" ? answer["start"] : 0;
      if (file.verified > 0) remote.io.err(`kitshn: verified ${file.verified} bytes. Resuming the copy.`);
      awaitingOffset = false;
    } else file.sent += bytes.byteLength;
    await data.push(bytes);
  }).then(() => {
    if (!identified) throw new CliError("The source closed without identifying the file.");
    data.end();
  });
  const stop = (error: unknown) => {
    abort.abort(error);
    first.reject(error);
    data.stop(error);
    reply.stop(error);
    for (const session of sessions) session.close();
  };
  void read.catch(stop);
  let write: Promise<void> | undefined;
  try {
    if (!(await first.promise)) {
      await read;
      return false;
    }
    const sinkPlace = await placeOf(sink);
    abort.signal.throwIfAborted();
    const folder =
      sink.kind === "local"
        ? saysFolder(sink.typed, process.platform === "win32")
        : saysFolder(sink.path, onWindows(sinkPlace!, sink.path));
    const role = folder ? "write" : "write-to";
    write = run(sinkPlace, [COPY_COMMAND, role, sink.path, name, binding], data, async (bytes) => {
      awaitingOffset = true;
      await reply.push(bytes);
      reply.end();
    }).then(() => {
      if (!data.finished) throw new CliError("The receiver ended before the source.");
    });
    // The first bytes wait for a receiver, and so does `pumpJob`. Until then, only the Session says that it ended.
    const gone = sessions.map(async ({ ended }) => {
      const { code, reason } = await ended;
      if (file.started) return new Promise<never>(() => {});
      throw new SessionError(closeText(code, reason), isPassing(code));
    });
    await Promise.race([Promise.all([read, write]), ...gone]);
    return true;
  } catch (error) {
    stop(error);
    await Promise.allSettled([read, write]);
    if (error instanceof CliError) throw error;
    throw new CliError(`The file copy stopped. ${errorText(error)}`);
  } finally {
    for (const session of sessions) session.close();
  }
}

/** What the tries of one copy know of each other. */
class FileCopy {
  readonly places = new Map<string, Place>();
  /** The routes that carried a part of it. */
  readonly ways = new Set<string>();
  size = 0;
  /** The bytes that this copy sent, over all its tries. */
  sent = 0;
  /** Where the last try went on. */
  verified = 0;
  /** Every Session of a try was open, so the caller may do this and a later failure is a break. */
  started = false;
  /** This is not the first try. */
  again = false;
  /** A direct Session of this copy broke, so the rest goes through the tunnel. */
  tunnelOnly = false;
}

/** The waits before a copy tries again after a break. A try that found more bytes at the target starts them anew. */
const COPY_WAITS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];

/** Copies one file, and goes on after a break. Null when the source is no regular file. */
async function copyRegular(remote: Remote, source: CpEnd, sink: CpEnd): Promise<FileCopy | null> {
  const { io } = remote;
  const file = new FileCopy();
  for (let best = 0, tries = 0; ; tries += 1) {
    try {
      // A login can end during a long copy, so each try reads it again.
      return (await copyOnce(remote, source, sink, await sessionRoute(remote), file)) ? file : null;
    } catch (error) {
      if (!file.started || !(error instanceof SessionError) || !error.passing) throw error;
      if (file.verified > best) tries = 0;
      best = Math.max(best, file.verified);
      const ms = COPY_WAITS_MS[tries];
      if (ms === undefined)
        throw new CliError(
          `${error.message} The copy stopped after ${tries} tries that brought nothing new. Run the same command again to go on from the last verified byte.`,
        );
      io.err(`kitshn: ${error.message} Trying again in ${ms / 1000} s.`);
      await (io.sleep ?? wait)(ms);
      file.again = true;
    }
  }
}

/** What the last line of `kitshn cp` says about the bytes. */
function copiedText(size: number, sent: number, ms: number, ways: ReadonlySet<string>) {
  const seconds = Math.max(ms, 1) / 1000;
  return [
    `${storageText(size)} in ${seconds < 100 ? `${seconds.toFixed(1)} s` : `${Math.round(seconds / 60)} min`}`,
    ...(sent < size ? [`${storageText(size - sent)} of it was there already`] : []),
    ...(sent > 0 ? [`${storageText(Math.round(sent / seconds))}/s`] : []),
    [...ways].join(" and "),
  ].join(", ");
}

const wayOf = (session: Session, route: SessionRoute) =>
  session.local
    ? "directly on your local network"
    : route.kind === "relay"
      ? "through the relay of kitshn"
      : "through the tunnel";

/**
 * `kitshn cp <from> <to>`: copies a verified file, or falls back to tar for a folder or link. Each tar side is one
 * `exec.run` Session. When the side that unpacks ends first, the side that packs stops, and only the code of the side
 * that unpacks counts. A file goes where `cp` puts it, and a folder always goes into the folder `<to>`. Known limit: from one machine to another, the bytes pass through this client; revisit with a
 * direct stream between the two machines if large copies need it.
 */
export async function cp(remote: Remote, from: string, to: string) {
  const source = cpEnd(from, remote.io.cwd);
  const sink = cpEnd(to, remote.io.cwd);
  if (source.kind === "local" && sink.kind === "local")
    return usage("kitshn cp copies to or from a machine: name one side as <machine>:<path>.");
  const began = performance.now();
  const route = await sessionRoute(remote);
  const done = (size: number, sent: number, ways: ReadonlySet<string>) => {
    const facts = copiedText(size, sent, performance.now() - began, ways);
    remote.io.out(`Copied ${safeText(from)} -> ${safeText(to)} (${facts})`);
    return EXIT.ok;
  };
  const file = await copyRegular(remote, source, sink);
  if (file !== null) return done(file.size, file.sent, file.ways);
  // Without a wait, both calls come first, so an Ask of either opens no Session.
  const start = async (end: Extract<CpEnd, { kind: "remote" }>, stdin: boolean) => {
    const place = await machineOf(remote.client, end.target);
    const windows = onWindows(place, end.path);
    const { argv, env } = stdin
      ? tarExtract(end.path, windows)
      : { argv: tarCreate(end.path, windows), env: undefined };
    const key = await sessionKey();
    const input = {
      cardId: place.placeId,
      argv,
      ...(env === undefined ? {} : { env }),
      stdin,
      key: key.thumbprint,
    };
    return { key, grant: grantOf("exec.run", await callData(remote.client, "exec.run", input)) };
  };
  const reading = source.kind === "remote" ? await start(source, false) : null;
  const stderr = stderrOf(remote.io);
  const missingTar = "kitshn cp needs tar on this machine.";

  const sessions: Session[] = [];
  try {
    const open = async (side: typeof reading) => {
      if (side === null) return null;
      const session = await openSession(remote, side.grant, side.key, route);
      sessions.push(session);
      return session;
    };
    // A Pass lasts a minute, and a wait for the approval of the other side can take longer.
    const early = remote.approvalMs === null ? null : await open(reading);
    const writing = sink.kind === "remote" ? await start(sink, true) : null;
    const readSession = early ?? (await open(reading));
    const writeSession = await open(writing);
    const bytes = channel();
    let produced: Promise<number>;
    let stopReading: () => void;
    if (readSession === null) {
      const [, ...tarArgs] = tarCreate(source.path, process.platform === "win32");
      const tar = spawn("tar", tarArgs, {
        stdio: ["ignore", "pipe", "inherit"],
      });
      produced = exitOf(tar, missingTar);
      stopReading = () => void tar.kill();
      void (async () => {
        for await (const chunk of tar.stdout!) await bytes.push(chunk as Uint8Array);
      })()
        .catch(stopReading)
        .finally(bytes.end);
    } else {
      produced = pumpJob(readSession, { stdout: bytes.push, stderr, stdin: null })
        .then((exit) => jobCode(remote.io, exit))
        .finally(bytes.end);
      stopReading = () => readSession.close(SESSION_CLOSE.ended, "the copy stopped");
    }
    let consumed: Promise<number>;
    if (writeSession === null) {
      mkdirSync(sink.path, { recursive: true });
      const tar = spawn("tar", ["-xf", "-", "-C", sink.path], { stdio: ["pipe", "inherit", "inherit"] });
      const written = writeAll(bytes, tar.stdin!);
      // The exit of tar decides the copy. A tar that failed reads nothing more, so the copy ends at once and the
      // reading side stops; its broken input fails too, and this handler keeps that quiet.
      written.catch(() => {});
      consumed = exitOf(tar, missingTar).then((code) => (code === 0 ? written.then(() => code) : code));
    } else
      consumed = pumpJob(writeSession, { stdout: remote.io.write, stderr, stdin: bytes }).then((exit) =>
        jobCode(remote.io, exit),
      );
    let cut = false;
    const [read, written] = await Promise.allSettled([
      produced,
      consumed.finally(() => {
        cut = bytes.stop();
        if (cut) stopReading();
      }),
    ]);
    // The side that packs stopped because the side that unpacks ended first, so only the side that unpacks counts.
    if (cut) return valueOf(written);
    const code = valueOf(read) || valueOf(written);
    const ways = new Set(sessions.map((session) => wayOf(session, route)));
    return code === EXIT.ok ? done(bytes.size, bytes.size, ways) : code;
  } finally {
    for (const session of sessions) session.close();
  }
}

// ── jobs ────────────────────────────────────────────────────────────────────

const JOB_COMMANDS = ["logs", "attach", "stop"] as const;
type JobCommand = (typeof JOB_COMMANDS)[number];
export const isJobCommand = (value: string | undefined): value is JobCommand =>
  JOB_COMMANDS.some((command) => command === value);

export const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** How often `jobs logs --follow` and `asks wait` read again. After a failure they wait longer each time, up to the most. */
const POLL_MS = 2000;
const POLL_MOST_MS = 10_000;
/**
 * A request can stay open for a day, and each read costs kitshn rows of its daily limit. So a long wait reads less often:
 * after a tenth of the time that it has waited already, at most a minute.
 */
const LONG_WAIT_MOST_MS = 60_000;
/** One of their reads gives up after this long, so a dead connection never holds the wait. */
const READ_MS = 30_000;
/** kitshn itself waits 30 seconds for the machine, and says so then. */
const OUTPUT_READ_MS = 60_000;

/** The op errors that another read can get past. */
const PASSING: ReadonlySet<OpError["code"]> = new Set(["internal", "paused", "offline"]);

/** Why a read (`callData`) failed, and whether another read can get past that. */
function readProblem(io: CliIo, error: unknown): { readonly problem: string; readonly again: boolean } {
  const failed = (problem: string, again: boolean) => {
    // An attestation that ended: only a plugin that writes a file can renew it.
    if (!/attestation is not valid/i.test(problem)) return { problem, again };
    return io.env["KITSHN_ATTEST"]
      ? {
          problem: `${problem} KITSHN_ATTEST holds the token itself, so it cannot be renewed: set a new one, or name its file in KITSHN_ATTEST_FILE.`,
          again: false,
        }
      : { problem, again: true };
  };
  if (error instanceof OpFailedError) {
    const { code, message } = error.error;
    return failed(`${message} (${code})`, PASSING.has(code));
  }
  if (error instanceof AskedError) return failed("this read needs an approval of its own.", false);
  if (isRedirect(error))
    return failed("kitshn sent this call to a sign-in page. Check your login or token.", false);
  if (!(error instanceof CliError)) return failed(errorText(error), true);
  const status = error instanceof HttpAnswerError ? (error.status ?? 0) : 0;
  const refused =
    error instanceof RefusedError || (status >= 400 && status < 500 && status !== 408 && status !== 429);
  return failed(error.message, !refused);
}

/** How many quiet reads of `jobs logs --follow` pass before it asks whether the Job is over: a lost Job never says so. */
const QUIET_READS = 5;

/** Says on stderr how a Job ended, and answers the exit code that `kitshn run` gives for the same end. */
function jobEnd(io: CliIo, jobId: string, job: Record<string, unknown>): number {
  const state = text(job["state"]);
  const signal = typeof job["signal"] === "string" ? job["signal"] : null;
  const exitCode = typeof job["exitCode"] === "number" ? job["exitCode"] : null;
  const code = exitCodeOf({ code: exitCode, signal });
  const say = (how: string) => io.err(`kitshn: Job ${jobId} ${safeText(how)}`);
  if (state === "succeeded") {
    say("succeeded.");
    return EXIT.ok;
  }
  if (state === "lost")
    say("is lost: its machine no longer finds the process, so nobody knows how it ended.");
  else if (state === "canceled") say("was canceled.");
  else {
    // A build whose files are not in its release failed after exit 0, and only the summary says so.
    const why = text(job["summary"]);
    if (signal !== null) say(`failed: signal ${signal} ended it.${why && ` ${why}`}`);
    else if (exitCode) say(`failed with exit code ${exitCode}${why ? `: ${why}` : "."}`);
    else say(`failed: ${why || "it gave no reason"}`);
  }
  return code === EXIT.ok ? EXIT.remote : code;
}

/**
 * `kitshn jobs <card> [<jobId>]`, `kitshn jobs logs|attach|stop <card> <jobId>`. A machine name stands for its place
 * card. `logs` reads the spool of the machine; `--follow` reads until the Job ends, and exits as `kitshn run` does.
 */
export async function jobs(
  remote: Remote,
  command: JobCommand | null,
  args: readonly string[],
  flags: { readonly json: boolean; readonly follow: boolean; readonly stdin: boolean },
) {
  const { io } = remote;
  const [cardId, jobId] = args;
  if (cardId === undefined) return usage("jobs needs a machine or a card.");
  if (command === null && jobId === undefined) {
    const data = await callData(remote.client, "jobs.list", { cardId });
    const rows = isRecord(data) ? list(data["jobs"]) : [];
    if (flags.json) io.out(JSON.stringify(rows));
    else {
      // The runs of an app can be on several machines. Only the map of the caller knows which of them they may see.
      const elsewhere = ({ placeId }: Record<string, unknown>) =>
        typeof placeId === "string" && placeId !== cardId && placeId !== PLACE_EDGE_ID;
      const places = rows.some(elsewhere)
        ? await readState(remote.client, { _passive: true }).then(
            (state) => state.places,
            () => [],
          )
        : [];
      for (const job of rows) {
        const machine = elsewhere(job) ? places.find((place) => place.placeId === job["placeId"]) : undefined;
        const end = typeof job["exitCode"] === "number" ? ` exit ${job["exitCode"]}` : "";
        const when = typeof job["createdAt"] === "number" ? new Date(job["createdAt"]).toISOString() : "";
        io.out(
          [
            safeText(text(job["summary"])),
            isRecord(job["builds"]) ? safeText(buildsText(job["builds"] as unknown as Builds)) : "",
            text(job["kind"]),
            `${text(job["state"])}${end}`,
            machine === undefined ? "" : `on ${safeText(machine.name || machine.placeId)}`,
            safeText(text(job["callerName"]) || text(job["caller"])),
            when,
            text(job["jobId"]),
          ]
            .filter((part) => part !== "")
            .join("  "),
        );
      }
    }
    return EXIT.ok;
  }
  if (jobId === undefined) return usage(`jobs ${command} needs a Job id.`);
  switch (command) {
    case null:
      io.out(JSON.stringify(await callData(remote.client, "jobs.get", { cardId, jobId }), null, 2));
      return EXIT.ok;
    case "stop":
      await callData(remote.client, "jobs.stop", { cardId, jobId });
      io.err(`kitshn: stopped ${jobId}.`);
      return EXIT.ok;
    case "attach": {
      const route = await sessionRoute(remote);
      const key = await sessionKey();
      const data = await callData(remote.client, "jobs.attach", { cardId, jobId, key: key.thumbprint });
      const again = ["jobs", "attach", cardId, jobId, ...(flags.stdin ? ["--stdin"] : [])];
      const session = await openTimed(remote, "jobs.attach", data, [key, route], "connection", again);
      try {
        return await runJobSession(io, session, flags.stdin);
      } catch (error) {
        await session.ended;
        if (endedInTime.has(session)) return EXIT.failed;
        throw error;
      }
    }
    case "logs": {
      const encoder = new TextEncoder();
      const stderr = stderrOf(io);
      const sleep = io.sleep ?? wait;
      let from = { out: 0, err: 0 };
      const read = (name: string, input: object, limitMs = READ_MS) =>
        callData(remote.client, name, input, flags.follow ? { limitMs } : {});
      /** The Job once it is over; null while it waits or runs. */
      const ended = async () => {
        const job = await read("jobs.get", { cardId, jobId });
        if (!isRecord(job)) return fail("jobs.get answered no Job.");
        return job["state"] === "queued" || job["state"] === "running" ? null : job;
      };
      /** Nobody approves this read. That is the answer, whatever became of the Job. */
      const notApproved = (error: unknown) => error instanceof NotApproved || error instanceof AskedError;
      const unlessDenied = (error: unknown) => {
        if (error instanceof NotApproved) throw error;
        return null;
      };
      let over = null as Record<string, unknown> | null;
      let quiet = 0;
      let saidEmpty = false;
      let failures = 0;
      let pause = POLL_MS;
      const worked = () => {
        failures = 0;
        pause = POLL_MS;
      };
      /** Waits after a read that another one can get past, and throws any other error. */
      const again = async (error: unknown) => {
        const { problem, again } = readProblem(io, error);
        if (!again || error instanceof SignedOutError)
          throw error instanceof CliError ? error : new CliError(problem);
        const [silent, late] = problem.split(` ${READ_AGAIN}`);
        if (failures++ === 0)
          io.err(
            late === undefined
              ? `kitshn: ${couldNotRead(`Job ${jobId}`, problem)} Still trying.`
              : `kitshn: ${safeText(silent!)} Waiting for it.`,
          );
        await sleep(pause);
        pause = Math.min(pause * 2, POLL_MOST_MS);
        return null;
      };
      for (;;) {
        let data: unknown;
        try {
          data = await read("jobs.output", { cardId, jobId, from }, OUTPUT_READ_MS);
        } catch (error) {
          if (!flags.follow || notApproved(error)) throw error;
          if (over !== null) {
            // A Job that never started has none.
            const { problem, again } = readProblem(io, error);
            if (again) io.err(`kitshn: ${couldNotRead(`the last output of Job ${jobId}`, problem)}`);
            return jobEnd(io, jobId, over);
          }
          if (failures % QUIET_READS === 0) over = await ended().catch(unlessDenied);
          // Its machine can be back since the read failed, with the last output.
          if (over === null) await again(error);
          continue;
        }
        worked();
        if (!isRecord(data) || !isRecord(data["next"])) return fail("jobs.output answered no output.");
        const out = text(data["out"]);
        const err = text(data["err"]);
        if (out !== "") await io.write(encoder.encode(out));
        if (err !== "") await stderr(encoder.encode(err));
        from = { out: Number(data["next"]["out"]), err: Number(data["next"]["err"]) };
        const idle = out === "" && err === "";
        if (from.out + from.err === 0 && data["done"] !== true && over === null && !saidEmpty) {
          saidEmpty = true;
          io.err(
            `kitshn: Job ${jobId} still runs and has written nothing yet.${flags.follow ? " Waiting for its output." : ""}`,
          );
        }
        if (data["done"] === true || (idle && (!flags.follow || over !== null))) {
          if (!flags.follow) return EXIT.ok;
          // The machine tells kitshn the end a moment after it writes the last output.
          for (;;) {
            try {
              over ??= await ended();
            } catch (error) {
              await again(error);
              continue;
            }
            if (over !== null) return jobEnd(io, jobId, over);
            worked();
            await sleep(POLL_MS);
          }
        }
        if (!idle) quiet = 0;
        else {
          await sleep(POLL_MS);
          // The caller of an older kitshn may read the output and not the Job, so a refusal here ends nothing.
          if (++quiet % QUIET_READS === 0) over = await ended().catch(unlessDenied);
        }
      }
    }
  }
}

// ── asks ────────────────────────────────────────────────────────────────────

/** The id of an Ask, or of the `/ask/<askId>` link that a command printed. */
export function askIdOf(value: string): string {
  if (!URL.canParse(value)) return value;
  const parts = new URL(value).pathname.split("/");
  return decodeURIComponent(parts[parts.indexOf("ask") + 1] ?? "") || usage(`${value} is no /ask link.`);
}

/** `kitshn asks`: your pending Asks and the Asks that you can answer. */
export async function asks(remote: Remote, json: boolean) {
  const { myAsks, asksToAnswer } = await readState(remote.client);
  if (json) {
    remote.io.out(JSON.stringify({ myAsks, asksToAnswer }));
    return;
  }
  const line = (ask: AskRef) =>
    `${safeText(ask.callerName)} → ${safeText(ask.approverName)}  ${askLine(ask.text)}  ${ask.op}  ${ask.id}${ask.effects.map((line) => "\n    · " + safeText(line)).join("")}`;
  remote.io.out(myAsks.length === 0 ? "Your Asks: none" : "Your Asks:");
  for (const ask of myAsks) remote.io.out(`  ${line(ask)}`);
  remote.io.out(asksToAnswer.length === 0 ? "To answer: none" : "To answer:");
  for (const ask of asksToAnswer) remote.io.out(`  ${line(ask)}`);
}

/**
 * `kitshn asks wait <askId|link> [--timeout <s>]`: waits for the answer (`pollAsk`). Exits 0 when approved (read the next
 * instruction before retrying), 1 only when kitshn says denied or expired, 2 for no such Ask, and 3 while it waits: at
 * `--timeout`, or when the CLI cannot read it any more. Then stderr says why. It has no call to send again, so after a
 * change it follows the request that took the place of this one.
 */
export async function waitAsk(remote: Remote, value: string, timeoutMs: number | null, json: boolean) {
  const until = timeoutMs === null ? null : Date.now() + timeoutMs;
  const read = (askId: string) =>
    pollAsk(remote, askId, until === null ? null : Math.max(0, until - Date.now())).catch(
      (error: unknown) => {
        if (error instanceof NoSuchAsk) throw new UsageError(error.message, false);
        throw error;
      },
    );
  let askId = askIdOf(value);
  let found = await read(askId);
  // The caller sent its call again after a change, so the answer comes to the new request.
  for (let next; (next = askResubmits(found.data)?.askId) && next !== askId; found = await read(askId)) {
    askId = next;
    remote.io.err(
      `kitshn: That request ended because something that it decides on changed. Waiting for the new one: ${askLink(remote.client.server, askId)}`,
    );
  }
  const { state, data, problem } = found;
  if (problem !== undefined)
    remote.io.err(`kitshn: ${askStaysOpen(problem)} Run the same command again to go on waiting.`);
  if (json) remote.io.out(JSON.stringify(data));
  else if (problem === undefined) {
    const direction = isRecord(data) ? data["nextAction"] : null;
    remote.io.out(safeText(state) + ": " + (isRecord(data) ? safeText(text(data["next"])) : ""));
    if (state === "approved" && isRecord(direction) && direction["kind"] === "followJob") {
      const card = direction["cardId"],
        job = direction["jobId"];
      if (
        typeof card === "string" &&
        typeof job === "string" &&
        REQUEST_ID.test(card) &&
        REQUEST_ID.test(job)
      )
        remote.io.out("kitshn jobs " + card + " " + job);
    }
  }
  return state === "approved"
    ? EXIT.ok
    : state === "denied" || state === "expired"
      ? EXIT.failed
      : EXIT.asked;
}

/** What a person can do now, in the words of this CLI. The server speaks to whoever sent the call over the API. */
function nextCommand(data: Record<string, unknown>): string {
  const { nextAction: next } = data;
  const kind = isRecord(next) ? next["kind"] : null;
  if (kind === "followJob" && isRecord(next)) {
    const { cardId, jobId } = next;
    if ([cardId, jobId].every((id) => typeof id === "string" && REQUEST_ID.test(id)))
      return `It started a Job. Read it with: kitshn jobs logs ${String(cardId)} ${String(jobId)} --follow`;
  }
  if (kind === "wait" && isRecord(next)) {
    const only = next["onlyCaller"] === true;
    const share = passOn("the link", only ? safeText(text(data["callerName"])) : null);
    if (next["onApproval"] === "startJob")
      return `${share} The last approval starts it, so do not send it again.`;
    if (next["onApproval"] === "takesEffect") return `${share} The access starts with the approval.`;
    return `${share} Run the same command again after ${only ? "that" : "the approval"}.`;
  }
  if (kind === "done") return "It is done: the access started with the approval.";
  if (kind === "retryExact") return "Run the same command again now. It runs once.";
  if (kind === "verify" && isRecord(next) && next["reason"] === "grants")
    return "The approval counts for a time. Run the same command again.";
  if (kind === "resubmit") {
    const newer = askResubmits(data)?.askId;
    return newer
      ? `Something that it decides on changed, so it ended and nothing ran. A new request took its place: kitshn asks show ${newer}`
      : "Something that it decides on changed, so it ended and nothing ran. Run the same command again.";
  }
  return safeText(text(data["next"]));
}

const linkOf = (client: OpClient, askId: string, data: Record<string, unknown>) =>
  text(data["askUrl"]) || askLink(client.server, askId);

/** `kitshn asks show <askId|link>`: what a request is about, its state and what to do next. */
export async function showAsk(remote: Remote, value: string, json: boolean) {
  const { client, io } = remote;
  const askId = askIdOf(value);
  const data = await askData(remote, askId);
  if (json) {
    io.out(JSON.stringify(data));
    return EXIT.ok;
  }
  const say = (label: string, value: string) => value && io.out(`${label}: ${safeText(value)}`);
  const at = (value: unknown) => (typeof value === "number" ? new Date(value).toISOString() : "");
  const answer = isRecord(data["answer"]) ? data["answer"] : null;
  io.out(`${safeText(text(data["callerName"]))} asks to ${askLine(text(data["text"]) || text(data["op"]))}`);
  for (const line of Array.isArray(data["effects"]) ? data["effects"] : [])
    io.out(`  · ${safeText(text(line))}`);
  say("State", text(data["state"]) + (data["used"] === true ? ", used" : ""));
  say(answer ? "Answered by" : "Approver", text(answer?.["byName"]) || text(data["approverName"]));
  if (data["state"] === "pending") say("Open until", at(data["expiresAt"]));
  say("Link", linkOf(client, askId, data));
  say("Next", nextCommand(data));
  return EXIT.ok;
}

/** `kitshn asks cancel <askId|link>`: takes back a request that did not run yet, also one of several people. */
export async function cancelAsk({ client, io }: Remote, value: string, json: boolean) {
  const askId = askIdOf(value);
  const answer = await client.call("ask.cancel", { askId });
  if (!answer.ok && "error" in answer && answer.error.code === "not-found")
    throw new UsageError(answer.error.message, false);
  dataOf(client, "ask.cancel", answer);
  if (json) io.out(JSON.stringify({ askId, state: "cancelled" }));
  else io.out("Taken back. Nobody can approve it any more, and nothing ran.");
  return EXIT.ok;
}

/** kitshn has no such Ask for this caller. */
class NoSuchAsk extends CliError {}

/** An Ask stays open for at most a day, so a wait without `--timeout` that never hears of it ends then too. */
const ASK_LIFE_MS = 24 * 60 * 60_000;
/** The last read before `--timeout` still gets this long. */
const LAST_READ_MS = 3000;

/** A request that this command only looks at. */
async function askData({ client }: Remote, askId: string): Promise<Record<string, unknown>> {
  const answer = await client.call("ask.read", { askId });
  if (!answer.ok && "error" in answer && answer.error.code === "not-found")
    throw new UsageError(answer.error.message, false);
  const data = dataOf(client, "ask.read", answer);
  return isRecord(data) ? data : fail("ask.read answered no request.");
}

/** One read of an Ask: its data, or why there is none and whether another read can help. */
async function readAsk(
  { client, io }: Remote,
  askId: string,
  signal: AbortSignal,
  waitMs: number,
): Promise<{ readonly data: Record<string, unknown> } | ReturnType<typeof readProblem>> {
  try {
    const data = await callData(
      client,
      "ask.read",
      { askId, ...(waitMs > 0 ? { waitMs } : {}) },
      { signal, limitMs: waitMs + READ_MS },
    );
    return isRecord(data) && text(data["state"]) !== ""
      ? { data }
      : { problem: "ask.read answered no state.", again: true };
  } catch (error) {
    if (error instanceof OpFailedError && error.error.code === "not-found")
      throw new NoSuchAsk(error.error.message);
    return readProblem(io, error);
  }
}

/**
 * Reads `ask.read` until kitshn answers the Ask, or until `timeoutMs` (null: as long as an Ask can stay open). A read
 * that fails is no answer, so the wait goes on; it ends early only for a refusal, which another read cannot get past.
 * `pending`: no answer yet, with the `problem` when the last read failed. `aborted`: `signal` ended it. `waited`: some
 * read found the Ask open, and `open` heard about it once.
 */
export async function pollAsk(
  remote: Remote,
  askId: string,
  timeoutMs: number | null,
  signal?: AbortSignal,
  open?: (request: Readonly<Record<string, unknown>>) => void,
): Promise<{
  readonly state: string;
  readonly data: unknown;
  readonly problem?: string;
  readonly waited: boolean;
}> {
  const began = Date.now();
  const until = began + (timeoutMs ?? ASK_LIFE_MS);
  const sleep = remote.io.sleep ?? wait;
  let interval = POLL_MS;
  let last: Record<string, unknown> = { askId, state: "pending" };
  let failing = false;
  let waited = false;
  /** How long kitshn holds the next read. */
  let hold = 0;
  /** How often a held read came back early, and nobody had finished the request. */
  let returned = 0;
  for (;;) {
    if (signal?.aborted) return { state: "aborted", data: null, waited };
    const asked = Date.now();
    const limit = AbortSignal.timeout(hold + Math.min(READ_MS, Math.max(LAST_READ_MS, until - asked)));
    const read = await readAsk(remote, askId, signal ? AbortSignal.any([signal, limit]) : limit, hold);
    if (signal?.aborted) return { state: "aborted", data: null, waited };
    const over = Date.now() >= until;
    if ("data" in read) {
      last = read.data;
      failing = false;
      const state = text(last["state"]);
      if (state === "pending" && !waited) open?.(last);
      if (state !== "pending" || over) return { state, data: last, waited };
      waited = true;
    } else {
      if (over || !read.again) return { state: "pending", data: last, problem: read.problem, waited };
      if (!failing) remote.io.err(`kitshn: ${askStaysOpen(read.problem)} Still trying.`);
      failing = true;
    }
    const long = Math.min(Math.floor((Date.now() - began) / 10), LONG_WAIT_MOST_MS);
    let delay = Math.min(Math.max(interval, long), Math.max(0, until - Date.now()));
    interval = Math.min(interval * 2, POLL_MOST_MS);
    // One of several approvers answered, or kitshn could not hold it. So each time that comes back early waits longer.
    const early = hold > 0 && Date.now() - asked < hold;
    if (early) returned += 1;
    // kitshn waits in place of this command, and answers as soon as somebody did.
    hold =
      last["holds"] === true && !failing ? Math.min(LONG_WAIT_MOST_MS, Math.max(0, until - Date.now())) : 0;
    if (hold > 0) delay = early ? Math.min(delay, returned * POLL_MS) : 0;
    if (delay === 0 && hold > 0) continue;
    if (signal === undefined) {
      await sleep(delay);
    } else {
      await new Promise<void>((done) => {
        const onAbort = () => done();
        signal.addEventListener("abort", onAbort, { once: true });
        void sleep(delay).finally(() => {
          signal.removeEventListener("abort", onAbort);
          done();
        });
      });
    }
  }
}

// ── login ───────────────────────────────────────────────────────────────────

/**
 * Candidate session hosts of machines that this person reaches, in preference order: any of them gives the token of
 * the `kitshn sessions` app. Prefers connected v3 machines first (most likely to have an exposed session host), then
 * other non-legacy places, then the machines of visible cards (for guests that see cards without their place card).
 */
function sessionHosts(state: Awaited<ReturnType<typeof readState>>): string[] {
  if (state.zone === null) return [];
  const legacyPlaces = new Set(
    state.places.filter((place) => place.protocol === "legacy").map((place) => place.placeId),
  );
  const placeIds = [
    ...state.places
      .filter((place) => place.connected && place.protocol === "v3")
      .map((place) => place.placeId),
    ...state.places
      .filter((place) => !(place.connected && place.protocol === "v3") && place.protocol !== "legacy")
      .map((place) => place.placeId),
    ...state.cards
      .map((card) => card.placeId)
      .filter(
        (placeId): placeId is string =>
          placeId !== null && placeId !== PLACE_EDGE_ID && !legacyPlaces.has(placeId),
      ),
  ];
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const placeId of placeIds) {
    const host = placeId === "" ? null : sessionHostname(placeId, state.zone);
    if (host !== null && !seen.has(host)) {
      seen.add(host);
      hosts.push(host);
    }
  }
  return hosts;
}

/**
 * `kitshn login [--passkey]`: the Access login of a person to the kitshn host, then to the `kitshn sessions` app (one
 * app for every session host, so one token opens a Session to each), and with `--passkey` to the passkey route
 * (`passkeyCliLogin`).
 * A failed sessions login warns and continues so `--passkey` and `/op` logins still succeed when session hosts fail.
 */
export async function login(
  server: string,
  io: CliIo,
  fetcher: Fetch,
  logins: LoginStore,
  accessLogin: (url: string) => Promise<string>,
  passkey: boolean,
) {
  // A keychain that does not answer must not block the sign-in: `write` then puts the new login into the file.
  const store: LoginStore = {
    write: (origin, tokens) => logins.write(origin, tokens),
    read: (origin) =>
      logins.read(origin).catch((error: unknown) => {
        if (error instanceof KeychainUnavailable) return null;
        throw error;
      }),
  };
  const origin = new URL(server).origin;
  io.err(
    `kitshn: signing in to ${origin} in the browser (if no window opens, open the link that cloudflared prints).`,
  );
  const kitshn = await accessLogin(`${origin}/`);
  const identity = await connectIdentity(origin, kitshn, fetcher, store);
  const email = identity?.person.email ?? jwtClaims(kitshn).email;
  const client = opClient(server, async () => loginHeaders(kitshn, identity), fetcher);
  const state = await readState(client);
  if (identity && state.viewerId !== identity.person.member)
    return fail("Signed-in Member changed. Login was not saved.");
  const hosts = sessionHosts(state);
  let sessions: string | null = null;
  let failedHost: string | null = null;
  let sessionsError: string | null = null;
  for (const host of hosts) {
    try {
      sessions = await accessLogin(`https://${host}/`);
      failedHost = null;
      sessionsError = null;
      break;
    } catch (error) {
      failedHost = host;
      sessionsError = error instanceof Error ? error.message : String(error);
    }
  }
  let keptSessions = false;
  if (sessions === null && sessionsError !== null) {
    const prev = await store.read(origin);
    const prevSessions = liveToken(prev?.sessions ?? null);
    if (prevSessions !== null && email !== null && jwtClaims(prevSessions).email === email) {
      sessions = prevSessions;
      keptSessions = true;
    }
  }
  if (identity && passkey)
    io.err("Verify protected commands on your signed-in device when prompted. Omit --passkey.");
  const passkeyToken =
    passkey && !identity ? await passkeyCliLogin(origin, kitshn, email, io, fetcher) : null;
  const where = await store.write(origin, {
    kitshn,
    sessions,
    passkey: passkeyToken,
    ...(identity ? { identity } : {}),
  });
  const passkeyExp = passkeyToken === null ? null : jwtClaims(passkeyToken).exp;
  const passkeyLeft =
    passkeyExp === null
      ? ""
      : ` Passkey sign-in valid for about ${Math.max(1, Math.round((passkeyExp * 1000 - Date.now()) / 60_000))} min.`;
  const viewer = state.viewerName === state.viewerId ? "" : state.viewerName;
  const account = email === null ? safeText(viewer) : nameWithId(viewer, email);
  io.out(
    `kitshn: signed in to ${origin}${account ? ` as ${account}` : ""}. Tokens saved in ${where}.${passkeyLeft}`,
  );
  if (hosts.length === 0)
    io.err(
      "kitshn: you reach no machine with a session host yet. Run kitshn login again once you do, to open Sessions.",
    );
  else if (sessionsError !== null) {
    const reason = sessionsError.replace(/\.+$/, "");
    io.err(
      keptSessions
        ? `kitshn: skipped sessions login (${failedHost}): ${reason}; kept your existing sessions token.`
        : `kitshn: skipped sessions login (${failedHost}): ${reason}. Run kitshn login again once a session host is reachable to open Sessions.`,
    );
  }
  return EXIT.ok;
}

/** How often `kitshn login --passkey` asks whether the browser approved, and the max wait ceiling. */
const PASSKEY_POLL_MS = 1500;
const PASSKEY_MAX_WAIT_MS = 6 * 60_000;
const USER_CODE = /^[A-Z0-9-]{4,32}$/;

/**
 * The passkey token for the CLI (section 2.2): kitshn starts a handoff with the plain login `kitshn`, the person
 * approves it in a browser behind the passkey Access app, and the CLI polls until kitshn hands it that app's token.
 */
export async function passkeyCliLogin(
  origin: string,
  kitshn: string,
  email: string | null,
  io: CliIo,
  fetcher: Fetch,
): Promise<string> {
  const post = async (path: string, body: unknown) => {
    const response = await fetcher(new URL(path, origin), {
      method: "POST",
      headers: { [ACCESS_TOKEN_HEADER]: kitshn, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer: unknown = await response.json().catch(() => null);
    const data =
      isRecord(answer) && answer["ok"] === true && isRecord(answer["data"]) ? answer["data"] : null;
    const message =
      isRecord(answer) && isRecord(answer["error"]) && typeof answer["error"]["message"] === "string"
        ? answer["error"]["message"]
        : `HTTP ${response.status}`;
    return { status: response.status, isJson: answer !== null, data, message };
  };
  const started = await post("/api/passkey/cli", {});
  // An older kitshn has no such route: the Worker answers 404, or the asset fallback answers 405.
  if (started.status === 404 || started.status === 405)
    return fail(
      `${origin} does not support /api/passkey/cli yet, so it has no CLI passkey login. Update its kitshn first.`,
    );
  if (!started.isJson)
    return fail(
      `${origin}/api/passkey/cli returned a non-JSON response (HTTP ${started.status}); your kitshn login may have expired or the server may need updating.`,
    );
  const { id, pollToken, userCode, url, expiresAt } = started.data ?? {};
  if (typeof id !== "string" || typeof pollToken !== "string" || typeof url !== "string")
    return fail(`the passkey login did not start: ${started.message}.`);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return fail("the passkey login link from the server is not a valid URL.");
  }
  if (parsedUrl.origin !== origin || parsedUrl.pathname !== "/op/passkey/cli")
    return fail(`refused passkey login link outside ${origin}/op/passkey/cli.`);
  const safeCode = typeof userCode === "string" && USER_CODE.test(userCode) ? userCode : "";
  if (safeCode === "") return fail("the passkey login returned an invalid confirmation code.");
  io.err("kitshn: confirm your passkey in a browser (desktop or phone):");
  io.err(`  ${parsedUrl.href}`);
  io.err(`  code: ${safeCode}`);
  (io.openUrl ?? openBrowser)(parsedUrl.href);
  const sleep = io.sleep ?? wait;
  const ceiling = Date.now() + PASSKEY_MAX_WAIT_MS;
  const deadline =
    typeof expiresAt === "number" && Number.isFinite(expiresAt) ? Math.min(expiresAt, ceiling) : ceiling;
  for (;;) {
    if (Date.now() >= deadline)
      return fail(
        "the passkey login expired before the browser approved it. Run kitshn login --passkey again.",
      );
    await sleep(PASSKEY_POLL_MS);
    let polled: Awaited<ReturnType<typeof post>>;
    try {
      polled = await post("/api/passkey/cli/poll", { id, pollToken });
    } catch {
      continue;
    }
    if (polled.status === 429 || polled.status >= 500) continue;
    const status = polled.data?.["status"];
    const token = polled.data?.["token"];
    if (status === "approved") {
      if (typeof token !== "string" || !isJwt(token))
        return fail("the passkey login returned a malformed token.");
      if (liveToken(token) === null)
        return fail(
          "the passkey session has less than a minute left. Confirm a fresh passkey and run kitshn login --passkey again.",
        );
      if (email !== null && jwtClaims(token).email !== email)
        return fail("the passkey token belonged to a different account than your kitshn login.");
      return token;
    }
    if (status !== "pending")
      return fail(
        polled.status === 404
          ? "the passkey login expired before the browser approved it. Run kitshn login --passkey again."
          : `the passkey login failed: ${polled.message}.`,
      );
  }
}

// ── logs --live ─────────────────────────────────────────────────────────────

/**
 * The live logs of a card: `<plugin>.logs_live` answers a Pass (a `session` op, such as `compose.logs_live`) or the
 * `wss:` address of a tail of its own (`cf-app.logs_live`).
 */
export async function logsLive(
  remote: Remote,
  kind: string,
  cardId: string,
  follow: (url: string) => Promise<void>,
) {
  const name = `${kind}.logs_live`;
  // Every kind but `cf-app` (a wss tail) answers a Pass, so check the route first: a caller that cannot open a Session
  // fails before the op mints a Pass or makes an Ask. Like `logsInput`, the CLI knows only the built-in kinds.
  const route = kind === "cf-app" ? null : await sessionRoute(remote);
  const key = await sessionKey();
  const data = await callData(remote.client, name, { cardId, key: key.thumbprint });
  if (isRecord(data) && data["kind"] === "session") {
    const session = await openSession(
      remote,
      grantOf(name, data),
      key,
      route ?? (await sessionRoute(remote)),
    );
    return runJobSession(remote.io, session, false);
  }
  if (isRecord(data) && typeof data["url"] === "string" && data["url"].startsWith("wss://")) {
    await follow(data["url"]);
    return EXIT.ok;
  }
  return fail(`${name} answered neither a Pass nor a wss address.`);
}
