// What a yes that lasts gives a new app outside of its own card: its code runs on a machine, and its builds get the keys of
// a card. Each is a share on that machine or card with one operation that names the app, so it is much less than
// `exec.run`, `events.run` or `secrets.read.*` there. It counts only while whoever deploys controls the app too. So
// whoever takes the app away from them, on its own card, takes all of it back.
import {
  cardTarget,
  workloadDriver,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type SubscriptionSpec,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { deleteWire, getWire, identityEnabled, putWire, type Wire } from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { ownRepoId } from "./placement.ts";
import { clientOf } from "./machine-client.ts";

const RUN = "app.run.";
/** It had the right there, on the computer that the machine was then. It starts nothing. The deployer still sees the machine. */
const BEFORE = "app.before.";
const KEYS = "app.keys.";
/**
 * The right of one app to run its code on a machine names the computer that the machine was then, so another one that
 * takes over the card gets none of it (`same-computer.ts`).
 */
const runOp = (graph: Graph, on: CardId, app: CardId) => {
  const client = clientOf(graph, on);
  // A dot would start another part of the operation.
  return RUN + app + (client === undefined ? "" : AT + client.replaceAll(".", "_"));
};
const AT = "@";
/** Whether an operation is the right of this app to run its code, on any computer. */
export const isAppRun = (op: string, app: string) => op === RUN + app || op.startsWith(RUN + app + AT);
type Right = typeof RUN | typeof KEYS;
const need = (graph: Graph, right: Right, on: CardId, app: CardId): Requirement => ({
  ...cardTarget(on),
  level: "control",
  op: right === RUN ? runOp(graph, on, app) : right + app,
});
const wireId = (right: Right, on: CardId, app: CardId) => `w:${on}:${right}${app}`;

const runs = (graph: Graph, caller: MemberId, requirements: readonly Requirement[], now: number) =>
  evaluateRule(graph, { caller, passkey: false, requirements }, now).verdict === "run";
/** Whether this app of the Member has this right there, and they control the app. */
const has = (graph: Graph, who: MemberId, right: Right, on: CardId, app: CardId, now: number) =>
  graph.cards.has(on) &&
  graph.cards.has(app) &&
  runs(
    graph,
    who,
    [need(graph, right, on, app), { ...cardTarget(app), level: "control", op: "app.deploy" }],
    now,
  );

/**
 * The right that this app had on this machine for good, before somebody connected the machine again. Only this lets its
 * deployer ask for it: nobody else may ask an owner for a machine. null: it has it, or never had it.
 */
export function lostComputer(graph: Graph, who: MemberId, place: CardId, app: CardId, now: number) {
  const wire = graph.wires.get(wireId(RUN, place, app) as never);
  const right = need(graph, RUN, place, app);
  const control = { ...cardTarget(app), level: "control", op: "app.deploy" } as const;
  const any = { ...cardTarget(place), level: "control", op: "exec.run" } as const;
  return wire?.who === who &&
    wire.endsAt === null &&
    wire.ops?.length === 1 &&
    // Somebody can have made another share of it since.
    (isAppRun(wire.ops[0]!, app) || wire.ops[0] === BEFORE + app) &&
    wire.ops[0] !== right.op &&
    runs(graph, who, [control], now) &&
    !runs(graph, who, [any], now) &&
    !has(graph, who, RUN, place, app, now)
    ? right
    : null;
}

/** What the start of a service needs on its machine: the right of this one app, or to run any command there. */
export function startNeed(graph: Graph, who: MemberId, place: CardId, app: CardId, now: number): Requirement {
  const any: Requirement = { ...cardTarget(place), level: "control", op: "exec.run" };
  return !runs(graph, who, [any], now) && has(graph, who, RUN, place, app, now)
    ? need(graph, RUN, place, app)
    : any;
}

/**
 * What a button that runs a command on the machine of its card needs of whoever set it up: to run any command there, or
 * the right of its own service. The code of that service can do there all that such a command can.
 */
export const buttonNeed = (
  graph: Graph,
  who: MemberId,
  place: CardId,
  app: Pick<Card, "id">,
  now: number,
) => {
  const card = graph.cards.get(app.id);
  return card && workloadDriver(card) === "service"
    ? startNeed(graph, who, place, card.id, now)
    : ({ ...cardTarget(place), level: "control", op: "exec.run" } as const);
};
/** Whether such a button rests on the right of its service. Where whoever sets it up has no such right, it never does. */
export const isOfApp = (graph: Graph, who: MemberId, place: CardId, app: Pick<Card, "id">, now: number) =>
  buttonNeed(graph, who, place, app, now).op !== "exec.run";

/** The app that a build belongs to: a command or a function of a repository, which an event of its own app starts. */
export function appOfBuild(
  graph: Graph,
  owner: MemberId,
  { handler, where: { subject } }: SubscriptionSpec,
): CardId | null {
  const own = (id: unknown) => typeof id === "string" && ownRepoId(graph, owner, id) !== null;
  return handler.kind !== "op" && own(subject) && (handler.kind !== "recipe" || own(handler.repo))
    ? (subject as CardId)
    : null;
}
/** Whether a build may run on this machine as a part of its app. */
export function buildRuns(graph: Graph, owner: MemberId, spec: SubscriptionSpec, place: CardId, now: number) {
  const app = appOfBuild(graph, owner, spec);
  return app !== null && has(graph, owner, RUN, place, app, now);
}
/** Whether a build gets all keys of this card as a part of its app. */
export function buildReads(graph: Graph, owner: MemberId, spec: SubscriptionSpec, keys: CardId, now: number) {
  const app = appOfBuild(graph, owner, spec);
  return app !== null && has(graph, owner, KEYS, keys, app, now);
}

/** The shares that give an app its machines and its keys. `endsAt`: null for good. */
export const appWires = (
  graph: Graph,
  who: MemberId,
  app: CardId,
  { machines, keys }: { readonly machines: readonly CardId[]; readonly keys: readonly CardId[] },
  endsAt: number | null,
): readonly Wire[] =>
  ([...machines.map((on) => [RUN, on] as const), ...keys.map((on) => [KEYS, on] as const)] as const).map(
    ([right, on]) => ({
      // One for a single deploy stands beside the one that says what this app had before.
      id: wireId(right, on, app) + (endsAt === null ? "" : ":once"),
      targetKind: "card",
      targetId: on,
      who,
      level: "control",
      ops: [need(graph, right, on, app).op!],
      needsPasskey: false,
      asks: null,
      endsAt,
    }),
  );

/** What this share gives this app outside of its card, or null for any other share. */
export const appRight = ({ ops }: { readonly ops: readonly string[] | null }, app: string) =>
  ops?.length !== 1 ? null : isAppRun(ops[0]!, app) ? "runs" : ops[0] === KEYS + app ? "keys" : null;

/** Removes what no longer counts, so that no later app with this ID finds it. Whether it removed something. */
export function dropAppRights(sql: SqlStorage, now: number): boolean {
  if (!identityEnabled(sql)) return false;
  const graph = loadGraph(sql);
  let dropped = false;
  for (const { id, who, ops, targetId } of graph.wires.values()) {
    const [op = ""] = ops ?? [];
    const right = ops?.length === 1 && ([RUN, BEFORE, KEYS] as const).find((each) => op.startsWith(each));
    if (!right) continue;
    const app = op.slice(right.length).split(AT)[0] as CardId;
    const deploys = { ...cardTarget(app), level: "control", op: "app.deploy" } as const;
    const same = right === BEFORE || op === need(graph, right, targetId as CardId, app).op;
    if (graph.cards.has(app) && runs(graph, who, [deploys], now)) {
      if (same) continue;
      const wire = getWire(sql, id);
      if (wire?.endsAt === null) {
        putWire(sql, { ...wire, ops: [BEFORE + app] });
        dropped = true;
        continue;
      }
    }
    deleteWire(sql, id);
    dropped = true;
  }
  return dropped;
}

/** What apps lose outside of their cards between two maps, because whoever deploys them controls them no more. */
export function lostRights<W extends Pick<Wire, "who" | "ops" | "targetKind" | "targetId">>(
  had: Graph,
  left: Graph,
  wires: readonly W[],
  now: number,
): readonly { readonly app: CardId; readonly right: "runs" | "keys"; readonly wire: W }[] {
  return wires.flatMap((wire) => {
    const [op = ""] = wire.ops?.length === 1 ? wire.ops : [];
    const right = ([RUN, KEYS] as const).find((each) => op.startsWith(each));
    if (!right) return [];
    const on = wire.targetId as CardId;
    const app = op.slice(right.length).split(AT)[0] as CardId;
    if (op !== need(had, right, on, app).op) return [];
    const may = (graph: Graph, target: CardId, name: string) =>
      graph.cards.has(target) &&
      runs(graph, wire.who as MemberId, [{ ...cardTarget(target), level: "control", op: name }], now);
    if (!may(had, app, "app.deploy") || may(left, app, "app.deploy")) return [];
    // They can do it there without the app too.
    const other = right === RUN ? ["exec.run", "events.run"] : ["secrets.read.*"];
    if (other.some((name) => may(left, on, name))) return [];
    return [{ app, right: right === RUN ? "runs" : "keys", wire }];
  });
}
