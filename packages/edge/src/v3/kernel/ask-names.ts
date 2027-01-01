// What a request says about the inputs of its call (`shows` of the op). The places live in the contract; this file adds
// what only the Worker knows: names, who may open an app, and which release or backup the call means.
import {
  UNSEEN,
  CardDeployStateSchema,
  HIDDEN_RUN,
  capabilityConfig,
  atLeast,
  cardTarget,
  EVERYONE_MEMBER_ID,
  isFullGrant,
  signedInLevel,
  effectiveAudience,
  everyoneViews,
  inputLines,
  leavesOf,
  line,
  machineNames,
  deployingRepo,
  machinePlace,
  repoIdOf,
  previewOf,
  roomTarget,
  said,
  startSaid,
  strangersStart,
  limitsSaid,
  unlimitedSaid,
  workloadIngress,
  type AnyShows,
  type AskLine,
  type InputLine,
  type AskNames,
  type AskTemplate,
  type CardId,
  type CapabilityKey,
  type Graph,
  type MemberId,
  type Said,
  type StartChange,
  type Target,
  type UploadHandler,
  workloadDriver,
  releaseTime,
  type Card,
  hostnamesElsewhere,
} from "@kitshn/core";
import { activeConfigOf } from "@kitshn/core/active-site";
import { Option, Schema } from "effect";
import type { RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { PLACEMENT_JOBS } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { restorePoints } from "./backup.ts";
import { iconProblem } from "./card-icons.ts";
import { authorOf, cardTitle, reviewGraph } from "./graph.ts";
import { linkedRepos, settingsOf, type LinkedRepo } from "./repo-settings.ts";
import { actionsOf } from "./exec.ts";
import {
  approvedOf,
  authorizedPlaces,
  codeHandlers,
  isSubject,
  manages,
  readsCommand,
  visitorHandlers,
  type Subscription,
} from "./pubsub.ts";
import { definerHolds, stampActions } from "./schedules.ts";
import { keptHostnames } from "../plugins/cf-app.ts";
import { workflowOf } from "./recipes.ts";
import { shownGraph } from "./shown-members.ts";
import { type Looked, lookedAt } from "./request-impact.ts";
import { trustSettings } from "../db/identity-store.ts";
import { READ_MAP, holdsTopRoom, seesKey, seesTarget, visibleGraph } from "./state.ts";
import { overrideKey } from "../plugins/stores.ts";

/** The lines of what a call sends. `titled`: a title of its own takes the place of the `ask` text. */
export type Inputs = (
  names: AskNames,
  titled: boolean,
  /** Whether everybody who reads the lines may see this. */
  sees: (target: Target) => boolean,
) => readonly AskLine[];
/** Each thing that the lines read by name, such as `["open","shop"]`, with the answer. */
export type Asked = Map<string, unknown>;
export const inputsOf =
  (contract: { readonly shows: AnyShows; readonly ask?: AskTemplate | undefined }, input: unknown) =>
  (names: AskNames, titled: boolean): readonly InputLine[] =>
    inputLines(contract, input, names, titled);

const LOOKED = "looked";
type Readers = MemberId | readonly MemberId[];
/** The shares that each of these readers sees on the map. undefined: all of them. */
export function sharesSeen(graph: Graph, readers: Readers, now: number) {
  const all = reviewGraph(graph);
  const leaves = [readers].flat().flatMap((id) => [...leavesOf(all, id)]);
  if (leaves.length > 0 && leaves.every((leaf) => holdsTopRoom(graph, leaf, READ_MAP, now))) return undefined;
  const seen = leaves.map(
    (leaf) => new Set<string>(visibleGraph(all, leaf, now, graph).wires.map(({ id }) => id)),
  );
  return (id: string) => seen.length > 0 && seen.every((wires) => wires.has(id));
}
const readAt = (sql: SqlStorage, graph: Graph, looked: Looked, readers: Readers, now: number) =>
  lookedAt(graph, looked, trustSettings(sql).defaultAgeMs, now, sharesSeen(graph, readers, now));
/** Keeps what the lines about people looked at with what the others read by name. */
export function keepLook(
  sql: SqlStorage,
  graph: Graph,
  looked: Looked,
  readers: Readers,
  now: number,
  asked: Asked,
) {
  asked.set(JSON.stringify([LOOKED, JSON.stringify(looked)]), readAt(sql, graph, looked, readers, now));
}

/** The answers that the lines of a request would read now. The request itself does not keep what the call sends. */
export function heardNow(
  sql: SqlStorage,
  graph: Graph,
  approver: MemberId | readonly MemberId[],
  now: number,
  caller: MemberId,
  asked: readonly string[],
): readonly unknown[] {
  const again: Asked = new Map();
  const names = askNames(sql, graph, approver, now, caller, again);
  return asked.map((key) => {
    const [name, ...ids] = JSON.parse(key) as [keyof AskNames | typeof LOOKED, ...string[]];
    if (name === LOOKED) return readAt(sql, graph, JSON.parse(ids[0]!) as Looked, approver, now);
    // A newer version asked this. Nobody can tell whether the answer is still the same, so it is another one.
    if (!Object.hasOwn(names, name)) return { unknown: key };
    (names[name] as (...args: unknown[]) => unknown)(...ids, ...(name === "storedActions" ? [{}] : []));
    return again.get(key);
  });
}

const deployState = Schema.decodeUnknownOption(CardDeployStateSchema);
const ReleaseProgress = Schema.Struct({ release: Schema.String });
const rollbackRelease = Schema.decodeUnknownOption(ReleaseProgress);

/** The releases of a Site on its machine, newest first, and the one that runs. null: kitshn cannot tell which. */
function siteReleases(sql: SqlStorage, card: Card) {
  const live = sql
    .exec<{ revision: string; current: number; routed_at: number | null }>(
      "SELECT revision, current, routed_at FROM site_releases WHERE card_id=? AND activated IS NOT NULL AND json_extract(plan, '$.placeId')=? ORDER BY revision DESC",
      card.id,
      card.placeId,
    )
    .toArray();
  const deployed = live.find((each) => each.current === 1);
  // A rollback on the machine changes no row here, so its Job says which release runs since.
  const back = store.jobsOfCard(sql, card.id, ["rollback"]).find((job) => job.state !== "failed");
  const since = deployed && back !== undefined && back.createdAt > (deployed.routed_at ?? 0);
  const current = since
    ? (Option.getOrNull(rollbackRelease(back.progress))?.release ?? null)
    : (deployed?.revision ?? null);
  return { live, current };
}

/**
 * The release that a rollback without one starts. A Compose app: the kept release before the active one, as the machine
 * picks it. A site on a machine: the newest release that went live, besides the current one. null: kitshn cannot tell.
 */
export function previousRelease(sql: SqlStorage, graph: Graph, cardId: CardId): string | null {
  const card = graph.cards.get(cardId);
  const workload = card === undefined ? null : capabilityConfig(card, "workload");
  if (workload === null) return null;
  if (workload["driver"] === "compose") {
    const deploy = Option.getOrNull(deployState(workload["deploy"]));
    if (deploy === null) return null;
    const at = deploy.retainedReleases.indexOf(deploy.activeRelease);
    return deploy.retainedReleases[at < 0 ? 1 : at + 1] ?? null;
  }
  if (workload["driver"] !== "site") return null;
  const { live, current } = siteReleases(sql, card!);
  return current === null ? null : (live.find((each) => each.revision !== current)?.revision ?? null);
}

/** When the version that runs now came: for a Site the release itself, else what the last finished Job did. */
export function versionAt(sql: SqlStorage, card: Card): number | null {
  const release = workloadDriver(card) === "site" ? siteReleases(sql, card).current : null;
  if (release !== null) return releaseTime(release);
  const [last] = sql
    .exec<{ kind: string; at: number }>(
      `SELECT kind, COALESCE(ended_at,created_at) AS at FROM jobs WHERE card_id=? AND ${PLACEMENT_JOBS}
        AND state='succeeded' ORDER BY at DESC LIMIT 1`,
      card.id,
    )
    .toArray();
  return last === undefined || last.kind === "teardown" ? null : last.at;
}

/** Why this rollback of a Compose app starts nothing, as far as kitshn knows its releases, or null. */
export function noSuchRelease(
  sql: SqlStorage,
  graph: Graph,
  cardId: CardId,
  tag: string | undefined,
): string | null {
  const card = graph.cards.get(cardId);
  const known = card && Option.getOrNull(deployState(capabilityConfig(card, "workload")?.["deploy"]));
  if (!known) return null;
  const kept = known.retainedReleases;
  const found =
    tag === undefined ? previousRelease(sql, graph, cardId) !== null : kept.some((each) => each === tag);
  return found
    ? null
    : `${cardId} keeps no release ${tag === undefined ? "before the current one" : tag}. Kept: ${kept.join(", ") || "none"}.`;
}

const RELEASE_FIELDS: Readonly<Record<string, string>> = {
  "compose.rollback": "releaseTag",
  "site.rollback": "release",
};
/** The release that the page of a rollback named, for a call that names none itself. */
export function chosenRelease(
  sql: SqlStorage,
  graph: Graph,
  cardId: CardId,
  op: string,
  input: unknown,
): Readonly<Record<string, string>> {
  const field = Object.hasOwn(RELEASE_FIELDS, op) ? RELEASE_FIELDS[op]! : null;
  if (field === null || (typeof input === "object" && input !== null && Object.hasOwn(input, field)))
    return {};
  const release = previousRelease(sql, graph, cardId);
  return release === null ? {} : { [field]: release };
}

/**
 * Names for the lines of a request. The name of a card or Room shows only when everybody who can answer for the approver
 * may see it, and else the id stays. Two with one name show their ids too. Whoever decides reads the name of each Member.
 * If whoever asks reads the lines too, because they have to confirm it, `UNSEEN` stands for whom one of them does not see.
 */
export function askNames(
  sql: SqlStorage,
  graph: Graph,
  approver: MemberId | readonly MemberId[],
  now: number,
  caller: MemberId,
  asked?: Asked,
  unseen?: (id: string) => Said,
): AskNames {
  const names = plainNames(sql, graph, approver, now, caller, unseen);
  if (asked === undefined) return names;
  const card = (id: string) => graph.cards.get(id);
  /** What an answer depends on, where the answer holds more or takes a part of the call. */
  const basis: Readonly<Record<string, (id: string, other: string, last: string) => unknown>> = {
    storedActions: (id) => {
      const found = card(id);
      return found && [actionsOf(found), definerHolds(graph, found, now)];
    },
    // Whoever is unseen counts by their ID.
    member: (id) => plainNames(sql, graph, approver, now, caller, (id) => said`${id}`).member(id),
    // The page may not say it to everybody, and the call still depends on it.
    // A removal and a stop leave the same words behind as no version at all.
    versionAt: (id) => {
      const found = card(id);
      return found && versionAt(sql, found);
    },
    setAt: (id, key, use) => {
      const row = valueOf(sql, id, key, use as "app" | "previews");
      return row && [row.setAt];
    },
    // Of a workload the lines say the driver and the rights on the host. Each deploy writes the rest.
    config: (id, capability) => {
      const config = names.config(id, capability);
      return capability === "workload" ? [config?.["driver"], config?.["hostAccess"]] : config;
    },
  };
  return Object.fromEntries(
    Object.entries(names).map(([name, read]: [string, (...args: never[]) => unknown]) => [
      name,
      (...args: never[]) => {
        const answer = read(...args);
        const ids = args.filter((arg) => typeof arg === "string") as readonly string[];
        const held = basis[name];
        asked.set(JSON.stringify([name, ...ids]), held ? held(ids[0]!, ids[1]!, ids[2]!) : answer);
        return answer;
      },
    ]),
  ) as unknown as AskNames;
}

/** What strangers can start once `finished` is the map, as `starts` says it for one share. */
export const startsOnceFinished = (
  sql: SqlStorage,
  graph: Graph,
  finished: Graph,
  approver: MemberId | readonly MemberId[],
  now: number,
  caller: MemberId,
): readonly AskLine[] =>
  [
    ...new Set(
      plainNames(sql, graph, approver, now, caller)
        .starts(finished)
        .map(({ text }) => text),
    ),
  ].map(line.open);

const valueOf = (sql: SqlStorage, cardId: string, key: string, use: "app" | "previews") =>
  store.getValue(sql, cardId, use === "app" ? key : overrideKey(key));

/**
 * When nobody can answer, nobody reads it, and nothing shows. Nobody sees a place that is not on the map, such as a card
 * that an Undo brings back.
 */
export const allSee =
  (graph: Graph, approver: MemberId | readonly MemberId[], now: number) =>
  (target: Target): boolean => {
    const readers = [approver].flat().flatMap((each) => [...leavesOf(graph, each)]);
    const there =
      target.targetKind === "card" ? graph.cards.has(target.targetId) : graph.rooms.has(target.targetId);
    return there && readers.length > 0 && readers.every((leaf) => seesTarget(graph, leaf, target, now));
  };

function plainNames(
  sql: SqlStorage,
  graph: Graph,
  approver: MemberId | readonly MemberId[],
  now: number,
  caller: MemberId,
  /** For somebody whom one of the readers does not see. Whoever decides alone reads each name. */
  unseen?: (id: string) => Said,
): AskNames & { starts(change: string | Graph): readonly Said[] } {
  const readers = [approver].flat().flatMap((each) => [...leavesOf(graph, each)]);
  const hidden = unseen ?? (readers.length === 0 || readers.includes(caller) ? () => UNSEEN : null);
  /** Whether everybody who reads this passes. When nobody can answer, nobody reads it, and nothing shows. */
  const all = (test: (leaf: MemberId) => boolean) => readers.length > 0 && readers.every(test);
  /** undefined: not everybody who reads the page may know. */
  const valueRow = (cardId: string, key: string, use: "app" | "previews") =>
    all((leaf) => seesKey(graph, leaf, cardId as CardId, key, now, true))
      ? valueOf(sql, cardId, key, use)
      : undefined;
  const sees = allSee(graph, approver, now);
  const named = (name: string, id: string, all: Iterable<{ readonly name: string }>): Said => {
    let same = 0;
    for (const each of all) if (each.name === name) same += 1;
    return same > 1 ? said`${name} (${id})` : said`${name}`;
  };
  /** A name can hold an address, which not everybody who reads this may know. */
  let told: Graph["members"] | undefined;
  const people = () => (told ??= shownGraph(graph, readers, now).members);
  const members = new Map<MemberId, ReadonlySet<string>>();
  const seesMember = (id: string) =>
    all((leaf) => {
      if (!members.has(leaf))
        members.set(
          leaf,
          new Set(
            holdsTopRoom(graph, leaf, READ_MAP, now)
              ? graph.members.keys()
              : visibleGraph(reviewGraph(graph), leaf, now, graph).members.map((member) => member.id),
          ),
        );
      return members.get(leaf)!.has(id);
    });
  const card = (id: string) => {
    const card = graph.cards.get(id);
    return card === undefined || !sees(cardTarget(card.id))
      ? null
      : named(cardTitle(card), id, graph.cards.values());
  };
  const machine = machineNames(graph, card, (id) =>
    seesMember(id) ? named(people().get(id)!.name, id, people().values()) : null,
  );
  /** The handler as everybody who reads the request may read it (K-2111). Without a machine it names nothing. */
  const shown = (sub: Subscription): UploadHandler => {
    const { on, where } = sub.spec;
    const hidden = { kind: "command", run: HIDDEN_RUN } as const;
    if (all((reader) => readsCommand(graph, reader, sub, now, approvedOf(sql, sub)))) return sub.spec;
    if (!all((reader) => manages(graph, { memberId: reader, passkey: true }, sub, "subscriptions.list", now)))
      return { on, where, handler: hidden };
    return sub.spec.handler.kind === "command" ? { ...sub.spec, handler: hidden } : sub.spec;
  };
  return {
    card: (id) => card(id) ?? said`${id}`,
    machineOf(id) {
      const found = graph.cards.get(id);
      const place = found && machinePlace(found);
      return place ? (card(place) ?? said`${place}`) : null;
    },
    room(id) {
      const room = graph.rooms.get(id);
      return room === undefined || !sees(roomTarget(room.id))
        ? said`${id}`
        : named(room.name, id, graph.rooms.values());
    },
    member(id) {
      const member = graph.members.get(id);
      if (member === undefined) return said`${id}`;
      return hidden && !seesMember(id)
        ? hidden(id)
        : named(people().get(member.id)!.name, id, people().values());
    },
    starts(json) {
      const change = typeof json === "string" ? (JSON.parse(json) as StartChange) : json;
      const finished = "cards" in change ? change : null;
      const inRoom = finished !== null || ("grant" in change && change.grant.targetKind === "room");
      const siteOf = (id: CardId) => {
        if (!inRoom) return null;
        const fresh = graph.cards.has(id) ? undefined : finished?.cards.get(id);
        return fresh ? said`${cardTitle(fresh)}` : (card(id) ?? said`${id}`);
      };
      return [
        // The page of a new app says itself what its visitors start (`recipeStartSaid`).
        ...("newSite" in change
          ? []
          : strangersStart(graph, now, () => visitorHandlers(sql).map(shown), change).map((start) =>
              startSaid(start, machine, siteOf(start.cardId)),
            )),
        ...unlimitedSaid(graph, now, change, siteOf),
        ...limitsSaid(graph, now, change, siteOf),
      ];
    },
    machine,
    author: () => authorOf(graph, caller),
    caller: () => caller,
    storedActions<A extends object>(cardId: string, actions: Readonly<Record<string, A>>) {
      const card = graph.cards.get(cardId);
      if (card === undefined) return actions;
      const after = stampActions(
        actions as Readonly<Record<string, RecipeAction>>,
        caller,
        actionsOf(card),
        definerHolds(graph, card, now),
      );
      return after as Readonly<Record<string, A>>;
    },
    open(id) {
      const card = graph.cards.get(id);
      return card !== undefined && everyoneViews(effectiveAudience(graph, cardTarget(card.id), now));
    },
    uses(id) {
      const card = graph.cards.get(id);
      if (card === undefined) return false;
      const { grants } = effectiveAudience(graph, cardTarget(card.id), now);
      return (
        signedInLevel(graph, card.id, now) === "use" ||
        grants.some(
          (grant) => grant.leafId === EVERYONE_MEMBER_ID && isFullGrant(grant) && atLeast(grant.level, "use"),
        )
      );
    },
    icon: (cardId, icon) => iconProblem(sql, cardId as CardId, icon),
    features(cardId) {
      const card = graph.cards.get(cardId);
      return (card && activeConfigOf(card)) ?? {};
    },
    onMachine(cardId) {
      const card = graph.cards.get(cardId);
      return card !== undefined && machinePlace(card) !== null && workloadIngress(graph, card) !== "lan";
    },
    config(cardId, capability) {
      const card = graph.cards.get(cardId);
      return card === undefined ? null : capabilityConfig(card, capability as CapabilityKey);
    },
    hostnames(cardId) {
      const card = graph.cards.get(cardId);
      return card === undefined ? [] : keptHostnames(card);
    },
    hostnamesElsewhere(cardId, capability) {
      const card = graph.cards.get(cardId);
      return card === undefined ? [] : hostnamesElsewhere(card, capability);
    },
    preview(cardId) {
      const card = graph.cards.get(cardId);
      return card !== undefined && previewOf(card) !== null;
    },
    builds(cardId) {
      const from = graph.cards.get(cardId);
      const repoId = from ? repoIdOf(from) : null;
      if (repoId === null) return [];
      const cards = [...graph.cards.values()].filter((each) =>
        [repoIdOf(each), deployingRepo(each)].includes(repoId),
      );
      const places = new Set<CardId>();
      for (const sub of codeHandlers(sql)) {
        if (!cards.some(({ id }) => isSubject(graph, sub.spec, id))) continue;
        const found = authorizedPlaces(graph, sub.owner, sub.spec, now, approvedOf(sql, sub));
        for (const place of "places" in found ? found.places : []) places.add(place);
      }
      const seen = [...places].flatMap((id) => card(id) ?? []);
      const hidden = places.size - seen.length;
      return hidden === 0
        ? seen
        : [...seen, said`${hidden} ${hidden === 1 ? "machine" : "machines"} that you do not see`];
    },
    repository(cardId, repo) {
      const linked = linkedRepos(graph.cards.values());
      const own = (each: LinkedRepo) =>
        repo === "" ? each.cardId === cardId : each.repo.toLowerCase() === repo;
      const repoId = linked.find(own)?.repoId;
      const cards = linked.filter((each) => each.repoId === repoId);
      const others = cards.filter((each) => each.cardId !== cardId);
      const also = others.flatMap((each) => card(each.cardId) ?? []);
      return {
        settings: cards.length === 0 ? null : { ...settingsOf(cards.map(({ policy }) => policy)).policy },
        also,
        hidden: others.length - also.length,
      };
    },
    previousRelease: (cardId) => previousRelease(sql, graph, cardId as CardId),
    held(cardId, key, use) {
      const row = valueRow(cardId, key, use);
      return row && (row.encrypted ? "secret" : "value");
    },
    versionAt(cardId) {
      const card = graph.cards.get(cardId);
      return card === undefined ? null : versionAt(sql, card);
    },
    branch: (cardId) => workflowOf(sql, cardId as CardId).branch,
    backedUp: (cardId) => restorePoints(sql, cardId as CardId).some(({ state }) => state === "succeeded"),
    setAt: (cardId, key, use) => valueRow(cardId, key, use)?.setAt ?? null,
    backupTime: (cardId, runId) =>
      restorePoints(sql, cardId as CardId).find((point) => point.runId === runId)?.at ?? null,
  };
}
