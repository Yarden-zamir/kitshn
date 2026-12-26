// What `kitshn show` and `kitshn ls --kind machine` say about a card or a machine. All of it comes from passive reads,
// which never open a request. What the caller may not see is said as hidden, and never as missing or as nobody.
import {
  EVERYONE_MEMBER_ID,
  HIDDEN_PLACE_ID,
  LEVELS,
  PLACE_EDGE_ID,
  type MachineConnection,
} from "@kitshn/core/client";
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
  /** Everybody on the internet can open it. */
  readonly everyone: boolean;
  readonly members: readonly {
    readonly id: string;
    readonly name: string;
    /** `person`, or what else it is, such as `machine` or `repo`. null: the caller does not see it. */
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

/** Who has access to a card, as `state.access` shows it to this caller. null: it shows nothing here. */
export async function accessFacts(
  client: OpClient,
  card: CardRef,
  members: State["members"],
): Promise<AccessFacts | null> {
  const input = { _passive: true, cardId: card.id };
  const answer = await client.call("state.access", input, { noAsk: true }).catch(() => null);
  const data: unknown = answer?.ok ? answer.data : null;
  if (!isRecord(data) || data["kind"] !== "card" || !Array.isArray(data["grants"])) return null;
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
    everyone: card.public,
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
/** The lines about who has access. A part is always called a part, so nobody reads it as "nobody else". */
export function accessLines(access: AccessFacts | null, cardId: string): string[] {
  const all = `kitshn access ${cardId}`;
  if (access === null) return [`hidden from you here. Try: ${all}`];
  const { complete, everyone, members } = access;
  const people = members.filter(({ kind }) => kind === "person").length;
  const others = members.length - people;
  const counts = [
    ...(people > 0 ? [`${people} ${people === 1 ? "person" : "people"}`] : []),
    ...(others > 0
      ? [`${others} ${others === 1 ? "machine, app or agent" : "machines, apps or agents"}`]
      : []),
  ].join(" and ");
  const open = everyone ? "anyone on the internet can view it" : "";
  const known = complete
    ? counts || (everyone ? "" : "nobody")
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
  readonly access: AccessFacts | null;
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

function statusOf(card: CardRef, machine: CardFacts["machine"]): string | null {
  const online = machine && machineText({ ...machine, version: null });
  if (card.look === "place") return online;
  if (card.status?.problem !== undefined) return `its settings are broken: ${card.status.problem}`;
  if (card.empty) return NO_FILE;
  // What the card says is from the time when its machine was there.
  if (machine && !machine.online) return `its machine is ${online}`;
  const said = card.status?.status;
  const state = said && said !== "unknown" ? said : card.release ? "live" : null;
  if (!card.connecting) return state;
  const address =
    card.connecting === "failed" ? "its address does not connect" : "its address still connects";
  return state === null ? address : `${state}, but ${address}`;
}

export function cardFacts(state: State, card: CardRef, access: AccessFacts | null): CardFacts {
  const placeId = card.look === "place" ? card.id : card.placeId;
  const place = state.places.find((each) => each.placeId === placeId);
  const machine = place ? { id: place.placeId, name: place.name, ...machineFacts(place) } : null;
  const names = card.look === "port" ? "" : "https://";
  const elsewhere = card.look !== "place" && placeId !== null && placeId !== PLACE_EDGE_ID && !place;
  return {
    status: statusOf(card, machine),
    machine,
    version: versionOf(card, machine),
    addresses: hostsOf(card).map((host) => names + host),
    access,
    hidden: [
      ...(state.rooms.some((room) => room.id === card.roomId) ? [] : (["room"] as const)),
      ...(elsewhere || placeId === HIDDEN_PLACE_ID ? (["machine"] as const) : []),
      ...(access?.complete ? [] : (["access"] as const)),
    ],
  };
}

/** The lines of `kitshn show <card>`, each fact under its name. */
export function cardLines(state: State, card: CardRef, facts: CardFacts): string[] {
  const { status, machine, version, addresses, access, hidden } = facts;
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
  lines.push([
    "Room",
    hides("room") ? "hidden from you" : room ? nameWithId(room.name, room.id) : safeText(card.roomId),
  ]);
  const [who = "", ...members] = accessLines(access, card.id);
  lines.push(["Access", who, ...members]);
  const width = 14;
  return lines.flatMap(([name, first, ...more]) => [
    `  ${name.padEnd(width)}${safeText(first)}`,
    ...more.map((line) => `  ${"".padEnd(width)}${safeText(line)}`),
  ]);
}
