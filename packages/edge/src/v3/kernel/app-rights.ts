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
import { computerOf } from "./same-computer.ts";

const RUN = "app.run.";
const KEYS = "app.keys.";
/**
 * The right of one app to run its code on a machine names the computer that the machine was then, so another one that
 * takes over the card gets none of it (`same-computer.ts`).
 */
const runOp = (graph: Graph, on: CardId, app: CardId) => {
  const client = computerOf(graph, on)?.client;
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

/** What the start of a service needs on its machine: the right of this one app, or to run any command there. */
export function startNeed(graph: Graph, who: MemberId, place: CardId, app: CardId, now: number): Requirement {
  const any: Requirement = { ...cardTarget(place), level: "control", op: "exec.run" };
  return !runs(graph, who, [any], now) && has(graph, who, RUN, place, app, now)
    ? need(graph, RUN, place, app)
    : any;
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
  graph: Graph,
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
    const right = ops?.length === 1 && ([RUN, KEYS] as const).find((each) => op.startsWith(each));
    if (!right) continue;
    const app = op.slice(right.length).split(AT)[0] as CardId;
    const deploys = { ...cardTarget(app), level: "control", op: "app.deploy" } as const;
    const same = op === need(graph, right, targetId as CardId, app).op;
    if (same && graph.cards.has(app) && runs(graph, who, [deploys], now)) continue;
    deleteWire(sql, id);
    dropped = true;
  }
  return dropped;
}

/** The shares of this app outside of its card that `left`, the map without one of its shares, makes useless. */
export function lostRights<W extends Pick<Wire, "who" | "ops" | "targetKind" | "targetId">>(
  left: Graph,
  who: MemberId,
  app: CardId,
  wires: readonly W[],
  now: number,
): Readonly<Record<"runs" | "keys", readonly W[]>> {
  const may = (on: CardId, op: string) =>
    left.cards.has(on) && runs(left, who, [{ ...cardTarget(on), level: "control", op }], now);
  const lost = (right: "runs" | "keys", other: readonly string[]) =>
    may(app, "app.deploy")
      ? []
      : wires.filter(
          (wire) =>
            wire.who === who &&
            appRight(wire, app) === right &&
            // They can do it there without the app too.
            !other.some((op) => may(wire.targetId as CardId, op)),
        );
  return { runs: lost("runs", ["exec.run", "events.run"]), keys: lost("keys", ["secrets.read.*"]) };
}
