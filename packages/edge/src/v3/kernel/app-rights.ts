// What a yes that lasts gives a new app outside of its own card: its code runs on a machine, and its builds get the keys of
// a card. Each is a share on that machine or card with one operation that names the app, so it is much less than
// `exec.run`, `events.run` or `secrets.read.*` there. It counts only while whoever deploys controls the app too. So
// whoever takes the app away from them, on its own card, takes all of it back.
import {
  cardTarget,
  evaluateRule,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type SubscriptionSpec,
} from "@kitshn/core";
import { deleteWire, identityEnabled, type Wire } from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { ownRepoId } from "./placement.ts";

const RUN = "app.run.";
const KEYS = "app.keys.";
/** The right of one app to run its code on a machine. */
export const appRunOp = (app: CardId) => RUN + app;
type Right = typeof RUN | typeof KEYS;
const need = (right: Right, on: CardId, app: CardId): Requirement => ({
  ...cardTarget(on),
  level: "control",
  op: right + app,
});
const wireId = (right: Right, on: CardId, app: CardId) => `w:${on}:${right}${app}`;

const runs = (graph: Graph, caller: MemberId, requirements: readonly Requirement[], now: number) =>
  evaluateRule(graph, { caller, passkey: false, requirements }, now).verdict === "run";
/** Whether this app of the Member has this right there, and they control the app. */
const has = (graph: Graph, who: MemberId, right: Right, on: CardId, app: CardId, now: number) =>
  graph.cards.has(on) &&
  graph.cards.has(app) &&
  runs(graph, who, [need(right, on, app), { ...cardTarget(app), level: "control", op: "app.deploy" }], now);

/** What the start of a service needs on its machine: the right of this one app, or to run any command there. */
export function startNeed(graph: Graph, who: MemberId, place: CardId, app: CardId, now: number): Requirement {
  const any: Requirement = { ...cardTarget(place), level: "control", op: "exec.run" };
  return !runs(graph, who, [any], now) && has(graph, who, RUN, place, app, now) ? need(RUN, place, app) : any;
}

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
  who: MemberId,
  app: CardId,
  { machines, keys }: { readonly machines: readonly CardId[]; readonly keys: readonly CardId[] },
  endsAt: number | null,
): readonly Wire[] =>
  ([...machines.map((on) => [RUN, on] as const), ...keys.map((on) => [KEYS, on] as const)] as const).map(
    ([right, on]) => ({
      id: wireId(right, on, app),
      targetKind: "card",
      targetId: on,
      who,
      level: "control",
      ops: [right + app],
      needsPasskey: false,
      asks: null,
      endsAt,
    }),
  );

/** What this share gives this app outside of its card, or null for any other share. */
export const appRight = ({ ops }: { readonly ops: readonly string[] | null }, app: string) =>
  ops?.length !== 1 ? null : ops[0] === RUN + app ? "runs" : ops[0] === KEYS + app ? "keys" : null;

/** Removes what no longer counts, so that no later app with this ID finds it. Whether it removed something. */
export function dropAppRights(sql: SqlStorage, now: number): boolean {
  if (!identityEnabled(sql)) return false;
  const graph = loadGraph(sql);
  let dropped = false;
  for (const { id, who, ops } of graph.wires.values()) {
    const [op = ""] = ops ?? [];
    const right = ops?.length === 1 && [RUN, KEYS].find((each) => op.startsWith(each));
    if (!right) continue;
    const app = op.slice(right.length) as CardId;
    const deploys = { ...cardTarget(app), level: "control", op: "app.deploy" } as const;
    if (graph.cards.has(app) && runs(graph, who, [deploys], now)) continue;
    deleteWire(sql, id);
    dropped = true;
  }
  return dropped;
}
