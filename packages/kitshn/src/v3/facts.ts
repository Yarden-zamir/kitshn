// What `kitshn show` and `kitshn ls --kind machine` say about a card or a machine. All of it comes from passive reads,
// which never open a request. What the caller may not see is said as hidden, and never as missing or as nobody.
import {
  DEPLOY_REFS,
  EVERYONE_MEMBER_ID,
  HIDDEN_PLACE_ID,
  KERNEL_SETS,
  LEVELS,
  PLACE_EDGE_ID,
  deployRefs,
  refNames,
  type JsonObject,
  visitorLimitLines,
  visitorLimitsOf,
  type MachineConnection,
  type VisitorLimits,
} from "@kitshn/core/client";
import { hasActiveFeatures, type ActiveConfig } from "@kitshn/core/active-site";
import { hostsOf } from "@kitshn/core/discovery";
import { NO_FILE } from "@kitshn/core/publish";
import type { OpClient } from "./client.ts";
import { isRecord, nameWithId, safeText } from "./common.ts";
import type { CardRef, readState } from "./remote.ts";

type State = Awaited<ReturnType<typeof readState>>;

const utc = (at: number) => new Date(at).toISOString();
const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

// ── Machines ────────────────────────────────────────────────────────────────

export interface MachineFacts {
  readonly online: boolean;
  /** When an offline machine was last heard. null: it is online, or kitshn does not know it. */
  readonly offlineSince: string | null;
  /** The version of kitshn on it. null: an offline machine does not say it. */
  readonly version: string | null;
}

export function machineFacts(machine: {
  readonly connected: boolean;
  readonly version?: string | null;
  readonly connection?: Pick<MachineConnection, "lastSeen"> | undefined;
}): MachineFacts {
  const { connected: online, connection } = machine;
  const seen = connection?.lastSeen ?? null;
  return {
    online,
    offlineSince: online || seen === null ? null : utc(seen),
    version: machine.version ?? null,
  };
}

/** `online  kitshn 3.2.1`, or `offline since 2026-12-20 10:12 UTC`. */
export const machineText = ({ online, offlineSince, version }: MachineFacts): string =>
  [
    online ? "online" : offlineSince === null ? "offline" : `offline since ${minute(offlineSince)}`,
    ...(version === null ? [] : [`kitshn ${safeText(version)}`]),
  ].join("  ");

// ── Who has access ──────────────────────────────────────────────────────────

interface Grant {
  readonly level: string;
  /** Only these operations. null: all of the level. */
  readonly only: readonly string[] | null;
  /** Each use needs an approval. */
  readonly approval: boolean;
  readonly passkey: boolean;
  readonly until: string | null;
}
export interface AccessFacts {
  /** false: the caller sees only a part, so others can have access too. */
  readonly complete: boolean;
  /** Everybody on the internet can view it. */
  readonly everyone: boolean;
  /** Whoever signs in can open it, also without being a Member. `members` never names these people. */
  readonly signedIn: boolean;
  readonly members: readonly {
    readonly id: string;
    readonly name: string;
    /** `person`, or what else it is, such as `place` or `repo`. null: kitshn does not show it to the caller. */
    readonly kind: string | null;
    readonly grants: readonly Grant[];
  }[];
}

const rank = (level: string) => LEVELS.findIndex((each) => each === level);
const plain = (grant: Grant) =>
  grant.only === null && !grant.approval && !grant.passkey && grant.until === null;

function grantOf(value: Record<string, unknown>): Grant {
  const { level, ops, asks, needsPasskey, endsAt, requirements } = value;
  const kinds = Array.isArray(requirements) ? requirements.map((row) => isRecord(row) && row["kind"]) : [];
  return {
    level: String(level),
    only: Array.isArray(ops) ? ops.map(String) : null,
    approval: typeof asks === "string" || kinds.includes("approval"),
    passkey: needsPasskey === true || kinds.includes("verification"),
    until: typeof endsAt === "number" ? utc(endsAt) : null,
  };
}

/** Whether one of these Wires opens the card to a kernel set for no more than its login. */
const opensTo = (wires: unknown, who: string) =>
  Array.isArray(wires) &&
  wires.some((wire: unknown) => {
    if (!isRecord(wire) || wire["who"] !== who) return false;
    const { only, approval, passkey } = grantOf(wire);
    const ended = typeof wire["endsAt"] === "number" && wire["endsAt"] <= Date.now();
    return only === null && !approval && !passkey && !ended;
  });

/** Why nobody can say who has access: the caller may not see it, or this kitshn did not answer it. */
type NoAccessFacts = "hidden" | "unknown";

/** Who has access to a card, as `state.access` shows it to this caller. */
export async function accessFacts(
  client: OpClient,
  card: CardRef,
  members: State["members"],
): Promise<AccessFacts | NoAccessFacts> {
  const input = { _passive: true, cardId: card.id };
  const answer = await client.call("state.access", input, { noAsk: true }).catch(() => null);
  if (answer === null) return "unknown";
  const data: unknown = answer.ok ? answer.data : null;
  if (!isRecord(data) || data["kind"] !== "card" || !Array.isArray(data["grants"])) return "hidden";
  const by = new Map<string, Grant[]>();
  for (const each of data["grants"].filter(isRecord)) {
    const id = String(each["leafId"]);
    by.set(id, [...(by.get(id) ?? []), grantOf(each)]);
  }
  const found = [...by].flatMap(([id, grants]) => {
    if (id === EVERYONE_MEMBER_ID) return [];
    const member = members.find((each) => each.id === id);
    // A grant that another one of the same Member covers says nothing new.
    const best = Math.max(...grants.filter(plain).map(({ level }) => rank(level)));
    const shown = grants.filter((grant) =>
      plain(grant) ? rank(grant.level) === best : rank(grant.level) > best,
    );
    const own = shown.filter(
      (grant, index) => shown.findIndex((other) => JSON.stringify(other) === JSON.stringify(grant)) === index,
    );
    const highest = Math.max(...own.map(({ level }) => rank(level)));
    return [{ id, name: member?.name || id, kind: member?.kind ?? null, grants: own, highest }];
  });
  return {
    complete: data["partial"] === false,
    // An older kitshn says it only in the Wires. A Room passes its Wires on to its cards.
    everyone:
      card.public ||
      opensTo(data["wires"], EVERYONE_MEMBER_ID) ||
      opensTo(data["inheritedWires"], EVERYONE_MEMBER_ID),
    // Only a Wire on the Site itself counts: no Room can hold one (`signedInWireProblem`).
    signedIn: opensTo(data["wires"], KERNEL_SETS.signedIn.id),
    members: found
      .toSorted((a, b) => b.highest - a.highest || a.name.localeCompare(b.name))
      .map(({ id, name, kind, grants }) => ({ id, name, kind, grants })),
  };
}

const grantText = ({ level, only, approval, passkey, until }: Grant) =>
  [
    level,
    only === null ? "" : ` only ${only.join(", ")}`,
    approval ? ", with an approval" : "",
    passkey ? ", with a passkey" : "",
    until === null ? "" : `, until ${minute(until)}`,
  ].join("");

const SHOWN_MEMBERS = 10;
const countText = (count: number, one: string, many: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];

/** The lines about who has access. A part is always called a part, so nobody reads it as "nobody else". */
function accessLines({ access, hidden }: CardFacts, cardId: string): string[] {
  const all = `kitshn access ${cardId}`;
  if (access === null)
    return [`${hidden.includes("access") ? "hidden from you here" : "not known here"}. Try: ${all}`];
  const { complete, everyone, signedIn, members } = access;
  const people = members.filter(({ kind }) => kind === "person").length;
  const unseen = members.filter(({ kind }) => kind === null).length;
  const counts = new Intl.ListFormat("en", { type: "conjunction" }).format([
    ...countText(people, "person", "people"),
    ...countText(members.length - people - unseen, "machine, app or agent", "machines, apps or agents"),
    ...countText(unseen, "other", "others"),
  ]);
  const open = [
    ...(everyone ? ["everyone on the internet can view it"] : []),
    ...(signedIn ? ["anyone who signs in can open it"] : []),
  ].join("; ");
  const known = complete
    ? counts || (open ? "" : "nobody")
    : "you see only a part. Others can have access too";
  const lines = [[open, known].filter((part) => part !== "").join("; ")];
  for (const { id, name, grants } of members.slice(0, SHOWN_MEMBERS))
    lines.push(`  ${nameWithId(name, id)}  ${safeText(grants.map(grantText).join("; "))}`);
  if (members.length > SHOWN_MEMBERS) lines.push(`  and ${members.length - SHOWN_MEMBERS} more: ${all}`);
  return lines;
}

// ── A card ──────────────────────────────────────────────────────────────────

/** The facts of `kitshn show <card> --json`, which the help of `show` lists by these names. */
export interface CardFacts {
  /** What it does now, in a few words. null: kitshn does not know it. */
  readonly status: string | null;
  /** The machine that it runs on, or that it is. null: none, or `hidden` names it. */
  readonly machine: ({ readonly id: string; readonly name: string } & MachineFacts) | null;
  /** The live version. `at`: since when. null: kitshn does not know it. */
  readonly version: {
    readonly id: string;
    readonly at: string | null;
    readonly commit: string | null;
  } | null;
  readonly addresses: readonly string[];
  /** The GitHub repository that the card names, and the refs that deploy. null: it names none. */
  readonly repository: {
    readonly name: string;
    /** null: the link has no number of the repository, so nothing on the card counts. */
    readonly deploysFrom: readonly string[] | null;
    /** Its cards say different things. */
    readonly differ: boolean;
  } | null;
  /** null: kitshn did not say it, or `hidden` names it. */
  readonly access: AccessFacts | null;
  /** How much people who are no Members can write to an Active Site. null: another card, or its settings are hidden. */
  readonly visitorLimits: VisitorLimits | null;
  /** The facts that the caller may not see, or only in part. */
  readonly hidden: readonly ("room" | "machine" | "access")[];
}

/** The time that the name of a Site version starts with. */
function releaseTime(release: string): string | null {
  const time = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(release);
  const iso = time && `${time.slice(1, 4).join("-")}T${time.slice(4).join(":")}.000Z`;
  return iso && !Number.isNaN(Date.parse(iso)) ? iso : null;
}

function versionOf(card: CardRef, machine: CardFacts["machine"]): CardFacts["version"] {
  if (card.release) return { id: card.release, at: releaseTime(card.release), commit: null };
  if (card.look === "place") return machine?.version ? { id: machine.version, at: null, commit: null } : null;
  const workload = card.configs["workload"];
  const deploy = isRecord(workload) ? workload["deploy"] : null;
  if (!isRecord(deploy) || typeof deploy["activeRelease"] !== "string") return null;
  const { activeRelease: id, at, commit } = deploy;
  return {
    id,
    at: typeof at === "number" ? utc(at) : null,
    commit: typeof commit === "string" ? commit : null,
  };
}

function statusOf(card: CardRef, machine: CardFacts["machine"], hidesMachine: boolean): string | null {
  const online = machine && machineText({ ...machine, version: null });
  if (card.look === "place") return online;
  if (card.status?.problem !== undefined) return `its settings are broken: ${card.status.problem}`;
  if (card.empty) return NO_FILE;
  // What the card says is from the time when its machine was there.
  if (machine && !machine.online) return `its machine is ${online}`;
  const said = card.status?.status;
  const known = said && said !== "unknown" ? said : null;
  const state = known ?? (card.release ? "live" : null);
  const buts = [
    ...(known && hidesMachine ? ["this may be old, because you cannot see its machine"] : []),
    ...(card.connecting === undefined
      ? []
      : [card.connecting === "failed" ? "its address does not connect" : "its address still connects"]),
  ].join(", and ");
  if (state === null || buts === "") return state ?? (buts || null);
  return `${state}, but ${buts}`;
}

function activeOf(card: CardRef): ActiveConfig | null {
  const active = card.configs["data"] as ActiveConfig | undefined;
  return hasActiveFeatures(active) ? active : null;
}

export function cardFacts(state: State, card: CardRef, said: AccessFacts | NoAccessFacts): CardFacts {
  const access = typeof said === "string" ? null : said;
  const placeId = card.look === "place" ? card.id : card.placeId;
  const place = state.places.find((each) => each.placeId === placeId);
  const machine = place ? { id: place.placeId, name: place.name, ...machineFacts(place) } : null;
  const active = activeOf(card);
  const names = card.look === "port" ? "" : "https://";
  const elsewhere = card.look !== "place" && placeId !== null && placeId !== PLACE_EDGE_ID && !place;
  const repo = card.configs["repo"];
  const hidesMachine = elsewhere || placeId === HIDDEN_PLACE_ID;
  return {
    status: statusOf(card, machine, hidesMachine),
    machine,
    version: versionOf(card, machine),
    addresses: hostsOf(card).map((host) => names + host),
    repository:
      isRecord(repo) && typeof repo["repo"] === "string"
        ? {
            name: repo["repo"],
            deploysFrom: typeof repo["repoId"] === "string" ? deployRefs(repo as JsonObject) : null,
            differ: repo["differ"] === true,
          }
        : null,
    access,
    visitorLimits: active && visitorLimitsOf(active),
    hidden: [
      ...(state.rooms.some((room) => room.id === card.roomId) ? [] : (["room"] as const)),
      ...(hidesMachine ? (["machine"] as const) : []),
      ...(said === "hidden" || access?.complete === false ? (["access"] as const) : []),
    ],
  };
}

/** What `kitshn ls --json` says about each card, all from the one read of the map that `ls` makes anyway. */
export function listFacts(state: State, card: CardRef) {
  const { status, version, addresses } = cardFacts(state, card, "unknown");
  return {
    status,
    /** The name alone, as a machine has it here. `show` also has its time and commit. */
    version: version?.id ?? null,
    addresses,
    everyone: card.public,
  };
}

/** The lines of `kitshn show <card>`, each fact under its name. */
export function cardLines(state: State, card: CardRef, facts: CardFacts): string[] {
  const { status, machine, version, addresses, repository, hidden } = facts;
  const room = state.rooms.find((each) => each.id === card.roomId);
  const hides = (fact: CardFacts["hidden"][number]) => hidden.includes(fact);
  const isPlace = card.look === "place";
  /** Something runs or answers behind it. A vault or a domain has no version and no machine to miss. */
  const runs = card.configs["workload"] !== undefined || card.look === "file";
  const lines: [string, string, ...string[]][] = [];
  if (status !== null || runs) lines.push(["Status", status ?? "not known"]);
  if (!isPlace && (runs || machine || hides("machine")))
    lines.push([
      "Machine",
      hides("machine")
        ? "hidden: you may not see the machine that it runs on"
        : machine
          ? `${nameWithId(machine.name, machine.id)}  ${machineText(machine)}`
          : card.placeId === PLACE_EDGE_ID
            ? "none, it runs on the Cloudflare edge"
            : "none",
    ]);
  // A port is a way to something else, which kitshn does not deploy.
  if (version || (isPlace ? machine : runs && card.look !== "port"))
    lines.push([
      isPlace ? "Version" : "Live version",
      version === null
        ? "not known"
        : [
            (isPlace ? "kitshn " : "") + version.id,
            ...(version.at === null ? [] : [`of ${minute(version.at)}`]),
            ...(version.commit === null ? [] : [`commit ${version.commit.slice(0, 7)}`]),
          ].join("  "),
    ]);
  if (runs || addresses.length > 0) {
    const [first = "none", ...more] = addresses;
    lines.push(["Address", first, ...more]);
  }
  if (repository)
    lines.push([
      "Repository",
      repository.name,
      ...(repository.deploysFrom === null
        ? ["This link has no number of the repository, so nothing here counts. Link it again"]
        : [`${DEPLOY_REFS}: ${refNames(repository.deploysFrom)}`]),
      ...(repository.differ
        ? ["Its cards differ, so only what all of them allow counts until somebody sets it once"]
        : []),
      "Change them on its card on the map, or with github.link_repo",
    ]);
  lines.push([
    "Room",
    hides("room") ? "hidden from you" : room ? nameWithId(room.name, room.id) : safeText(card.roomId),
  ]);
  const [who = "", ...members] = accessLines(facts, card.id);
  lines.push(["Access", who, ...members]);
  const active = activeOf(card);
  const [limit = "", ...limits] = active ? visitorLimitLines(active) : [];
  if (active) lines.push(["Visitors", `write at most ${limit}`, ...limits]);
  const width = 14;
  return lines.flatMap(([name, first, ...more]) => [
    `  ${name.padEnd(width)}${safeText(first)}`,
    ...more.map((line) => `  ${"".padEnd(width)}${safeText(line)}`),
  ]);
}
