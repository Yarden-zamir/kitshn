// Temporary cutover bridge for v2 daemons (protocol 2, such as `89dd96f350c3`) and v2 agent keys. It serves the v2
// `/agent/*` reads that they call today (`kitshn logs`, `kitshn state --json`) and the `state` ask of a legacy `/connect`
// socket (`kitshn status`). Remove this file, and its wiring in worker.ts, do.ts and connect.ts, when every machine runs
// a v3 daemon (K-627) and agents call `/op` (.claude/skills/kitshn-migrate-v3/SKILL.md).
// Every route fails closed: only a verified service token, only the cards that `effectiveAudience` gives its Member,
// and nothing while the Pause mode is on. Answers keep the v2 shape `{ error: string }`, which the v2 CLI prints.
import {
  PLACE_KIND,
  PRIVATE_ROOM_ID,
  atLeast,
  cardTarget,
  effectiveAudience,
  higherLevel,
  isActive,
  isPublic,
  leavesOf,
  roomTarget,
  targetKey,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type RoomId,
  type Target,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import type { LogAnswer, LogSearch } from "../../core/logs.ts";
import type { AskOutcome } from "../../core/machine.ts";
import { RESOURCE_KINDS, type ResourceKind } from "../../core/model.ts";
import { CF_APP_KIND } from "../../core/kinds.ts";
import { CfAppData } from "../plugins/cf-app.ts";
import { searchWorker } from "../plugins/worker-logs.ts";
import { COMPOSE_APP_KIND, latestWorkerScript } from "../migrate/import.ts";
import type { AccountApi } from "./cloudflare.ts";
import { cardTitle } from "./graph.ts";
import { pauseModeOf } from "./op.ts";
import type { MachineStatus } from "./parity.ts";
import { forwardCaller, type Verify } from "./router.ts";

export const AGENT_PREFIX = "/agent/";

/** The v2 error answer. */
const v2Error = (status: number, error: string) => Response.json({ error }, { status });

/**
 * The Worker side: v2 let only service tokens on `/agent/*` (K-718), so a person session is refused here too. The
 * Access app of `/agent` is `ACCESS_AGENT_AUD`, which the v3 verifier accepts.
 */
export async function routeAgent(
  request: Request,
  stub: { fetch(request: Request): Promise<Response> },
  verify: Verify,
): Promise<Response> {
  const identity = await verify(request);
  if (identity === null)
    return v2Error(401, "Sign in first: send the service token of an agent or a machine.");
  if (identity.verifier !== "token") return v2Error(403, "The agent path takes a service token only.");
  return forwardCaller(request, stub, {
    verifier: identity.verifier,
    externalId: identity.externalId,
    passkey: false,
    preview: identity.preview,
  });
}

export interface AgentContext {
  readonly sql: SqlStorage;
  readonly graph: Graph;
  /** The Member of the verified service token: an agent key's token leaf, or the place leaf of a machine (K-1714). */
  readonly caller: MemberId | null;
  readonly now: number;
  readonly machineStatus: (placeId: CardId) => MachineStatus;
  /** Every op name of this kitshn: the kernel ops, then the plugin ops. */
  readonly opNames: () => readonly string[];
  /** null: no Cloudflare API token, so no Worker logs. */
  readonly logs: AccountApi | null;
  /** The Compose log search of the legacy daemon of a place (`ConnectBridge.legacyLogs`). null: no `/connect`. */
  readonly composeLogs: ((placeId: CardId, project: string, search: LogSearch) => Promise<LogAnswer>) | null;
}

/** Routes one v2 `/agent/*` request in the Durable Object. */
export async function agentRoute(request: Request, path: string, context: AgentContext): Promise<Response> {
  if (context.caller === null) return v2Error(403, "No member holds this service token.");
  if (pauseModeOf(context.sql) !== "off") return v2Error(423, "kitshn is paused, so it answers no agent.");
  const method = request.method;
  if (path === "/agent/state" && method === "GET")
    return Response.json(agentState(context.graph, context.caller, context.now, context.machineStatus));
  if (path === "/agent/ops" && method === "GET") return Response.json({ ops: context.opNames() });
  if (path === "/agent/logs" && method === "POST") return agentLogs(request, context.caller, context);
  return v2Error(
    404,
    `kitshn v3 does not serve ${method} ${path}. Update kitshn on this machine, then use the v3 commands (K-627).`,
  );
}

/** The highest level that the grants of `memberId` give on `target`, or null when none does. */
function levelOf(graph: Graph, memberId: MemberId, target: Target, now: number): Level | null {
  let level: Level | null = null;
  for (const grant of effectiveAudience(graph, target, now).grants)
    if (grant.leafId === memberId) level = level === null ? grant.level : higherLevel(level, grant.level);
  return level;
}

/**
 * The face that the in-place importer writes on a card body (`faceOf`), and the v2 resource that it keeps in `v2`. A
 * Durable Object that was imported before `faceOf` wrote `status` and `address` has only the `v2` copy.
 */
const CardFace = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  address: Schema.optionalKey(Schema.String),
  v2: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.String),
      addresses: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});
const decodeFace = Schema.decodeUnknownOption(CardFace);

/** The v2 Everyone circle id, which the v2 CLI reads as "public" (`reachText`). */
const EVERYONE = { id: "everyone", name: "Everyone" };

type CircleRef = { readonly id: string; readonly name: string };

/**
 * The circles of a card, as `reachText` of the v2 CLI reads them: its Room, the Member sets of its active card Wires
 * (the importer gives a v2 circle set the id of its Room), and Everyone when it is public. The Private Room is the v2
 * tray, so it is no circle. A public Room reads as Everyone only, so the v2 Everyone circle (`circle:everyone`) reads
 * as public. A Member set shows only to a viewer in it, or to one who controls the card in full, as on the map.
 */
function cardCircles(graph: Graph, cardId: CardId, viewer: MemberId, now: number): CircleRef[] {
  const card = graph.cards.get(cardId);
  if (card === undefined) return [];
  const circles = new Map<string, CircleRef>();
  const room = graph.rooms.get(card.roomId);
  if (card.roomId !== PRIVATE_ROOM_ID && room?.public !== true)
    circles.set(card.roomId, { id: card.roomId, name: room?.name ?? card.roomId });
  const controls = effectiveAudience(graph, cardTarget(cardId), now).grants.some(
    (grant) =>
      grant.leafId === viewer && grant.level === "control" && grant.ops === null && grant.asks === null,
  );
  for (const wire of graph.wiresOn.get(targetKey(cardTarget(cardId))) ?? []) {
    const who = graph.members.get(wire.who);
    if (who?.kind !== "set" || !isActive(wire, now) || circles.has(who.id)) continue;
    if (controls || leavesOf(graph, who.id).has(viewer)) circles.set(who.id, { id: who.id, name: who.name });
  }
  if (isPublic(graph, cardTarget(cardId))) circles.set(EVERYONE.id, EVERYONE);
  return [...circles.values()];
}

/**
 * The v2 `AgentState` that `parseState` of the v2 CLI reads: the Rooms and cards that `effectiveAudience` gives the
 * Member, a Room as a circle. v3 has no effect modes (Asks replace them), so `rights` is empty.
 */
export function agentState(
  graph: Graph,
  memberId: MemberId,
  now: number,
  machineStatus: (placeId: CardId) => MachineStatus,
) {
  const roomRef = (id: RoomId) => ({ id: id as string, name: graph.rooms.get(id)?.name ?? id });
  const circles = [...graph.rooms.values()].flatMap((room) => {
    const level = levelOf(graph, memberId, roomTarget(room.id), now);
    return level === null ? [] : [{ ...roomRef(room.id), level }];
  });
  const cards = [...graph.cards.values()].flatMap((card) => {
    if (levelOf(graph, memberId, cardTarget(card.id), now) === null) return [];
    const face: typeof CardFace.Type = Option.getOrElse(decodeFace(card.body), () => ({}));
    // The same mapping as `faceOf` of the importer.
    const v2Status = face.v2?.status === "running" ? "online" : face.v2?.status;
    const status =
      card.kind === PLACE_KIND
        ? machineStatus(card.id).online
          ? "online"
          : "offline"
        : (face.status ?? v2Status ?? "unknown");
    return [
      {
        id: card.id,
        kind: card.kind,
        name: cardTitle(card),
        addresses: face.address !== undefined ? [face.address] : (face.v2?.addresses ?? []),
        status,
        endsAt: null,
        circles: cardCircles(graph, card.id, memberId, now),
      },
    ];
  });
  return { rights: [], circles, cards };
}

/** The body that `kitshn logs` of the v2 CLI sends. */
const LogsBody = Schema.Struct({
  card: Schema.String,
  tab: Schema.optionalKey(Schema.Literals(["app", "deploys"])),
  text: Schema.String.check(Schema.isMaxLength(200)),
  from: Schema.Int,
  to: Schema.Int,
});

/**
 * The level that a log read needs: `use`, the level of `cf-app.logs`, so the bridge gives no more than v3 itself. A v2
 * kind with no `use` level (a `site.*` card that the import kept) had its shares clamped to the top level of the kind
 * by an older import, so the top level is enough there, as in v2 (K-1810).
 */
function logsLevel(kind: string): Level {
  const v2Levels: readonly Level[] = Object.hasOwn(RESOURCE_KINDS, kind)
    ? RESOURCE_KINDS[kind as ResourceKind]
    : [];
  const top = v2Levels.at(-1);
  return top === undefined || atLeast(top, "use") ? "use" : top;
}

/**
 * K-1810: the Worker logs of a card that the Member uses, and the Compose logs of a card whose machine runs a legacy
 * daemon. Known limits: no rate limit per key (v2 had 30 a minute) and no deploy runs. Revisit only if machines stay
 * on v2.
 */
async function agentLogs(request: Request, caller: MemberId, context: AgentContext): Promise<Response> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    raw = null;
  }
  const body = Schema.decodeUnknownOption(LogsBody)(raw);
  if (Option.isNone(body))
    return v2Error(400, 'Send {"card": <id>, "tab", "text" (at most 200 characters), "from", "to"}.');
  const { card: cardId, tab, text, from, to } = body.value;
  const card = context.graph.cards.get(cardId as CardId);
  // A missing card and a card out of reach answer the same, so a refusal does not tell whether a card exists.
  if (card === undefined || !usesCard(context.graph, caller, card.id, context.now))
    return v2Error(403, `This agent does not use the card "${cardId}" (K-1810).`);
  if (tab === "deploys")
    return v2Error(409, "kitshn v3 keeps no deploy runs for agents. Open the card on the map.");
  if (card.kind === COMPOSE_APP_KIND || card.kind === "site.compose")
    return Response.json({ answer: await composeLogs(card, context, { text, from, to }) });
  const script = workerScript(context.sql, card.kind, card.id, card.body);
  if (script === undefined) return v2Error(409, `The card "${cardId}" has no logs (K-1802).`);
  return Response.json({ answer: await searchLogs(context.logs, script, { text, from, to }) });
}

/**
 * K-1804: the v2 Compose project of a card is its id (`searchCompose` of v2), and only the home machine answers.
 * Known limit: a v3 daemon serves `compose.logs` itself, so this reads legacy daemons only.
 */
function composeLogs(
  card: { readonly id: CardId; readonly placeId: CardId | null },
  context: AgentContext,
  search: LogSearch,
): Promise<LogAnswer> | LogAnswer {
  if (card.placeId === null)
    return { state: "error", error: "The card has no machine, so it has no logs to read." };
  if (context.composeLogs === null)
    return { state: "error", error: "This kitshn takes no daemon connections, so it reads no Compose logs." };
  return context.composeLogs(card.placeId, card.id, search);
}

/**
 * Whether a grant of the Member gives the card at `logsLevel` with no op list, no Ask and no passkey: a service token
 * can answer neither an Ask nor a passkey check. A public card gives no grant, so it alone is not enough.
 */
function usesCard(graph: Graph, memberId: MemberId, cardId: CardId, now: number): boolean {
  const card = graph.cards.get(cardId);
  if (card === undefined) return false;
  const level = logsLevel(card.kind);
  return effectiveAudience(graph, cardTarget(cardId), now).grants.some(
    (grant) =>
      grant.leafId === memberId &&
      atLeast(grant.level, level) &&
      grant.ops === null &&
      grant.asks === null &&
      !grant.needsPasskey,
  );
}

const decodeApp = Schema.decodeUnknownOption(CfAppData);

/**
 * The Worker script of a card: a v3 `cf-app` names it in its body. A v2 `site.worker` that the import kept (no deploy,
 * or a store whose native upgrade failed) has it in the v2 `deploys` table. null: the card has no deployed script yet.
 * undefined: the card has no Worker logs.
 */
function workerScript(
  sql: SqlStorage,
  kind: string,
  cardId: CardId,
  body: unknown,
): string | null | undefined {
  if (kind === CF_APP_KIND)
    return Option.match(decodeApp(body), { onNone: () => null, onSome: (app) => app.script });
  return kind === "site.worker" ? latestWorkerScript(sql, cardId) : undefined;
}

async function searchLogs(
  logs: AccountApi | null,
  script: string | null,
  search: { readonly text: string; readonly from: number; readonly to: number },
): Promise<LogAnswer> {
  if (logs === null)
    return { state: "error", error: "This kitshn has no Cloudflare token, so it reads no Worker logs." };
  if (script === null)
    return { state: "error", error: "A deploy did not make this Worker yet, so it has no logs." };
  try {
    return await searchWorker(logs.call, logs.accountId, script, search);
  } catch (searchError) {
    return {
      state: "error",
      error: searchError instanceof Error ? searchError.message : String(searchError),
    };
  }
}

/**
 * K-1710: the answer to an ask of a legacy daemon. Only `state` (`kitshn status`, `kitshn state`) gets one; any other
 * ask is refused at once, so the daemon does not wait its 60 seconds.
 */
export function legacyAsk(
  sql: SqlStorage,
  graph: Graph,
  memberId: MemberId | null,
  action: string,
  now: number,
  machineStatus: (placeId: CardId) => MachineStatus,
): Extract<AskOutcome, { outcome: "done" | "refused" }> {
  const update = "Update the daemon of this machine (K-627).";
  if (action !== "state")
    return { outcome: "refused", reason: `kitshn v3 answers only the state ask of a v2 daemon. ${update}` };
  if (memberId === null) return { outcome: "refused", reason: "No member holds this machine." };
  if (pauseModeOf(sql) !== "off")
    return { outcome: "refused", reason: "kitshn is paused, so it answers no agent." };
  return { outcome: "done", result: agentState(graph, memberId, now, machineStatus) };
}
