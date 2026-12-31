import { currentProjection, type Projection } from "./external-projection.ts";
// A proposal carries display metadata only. The app keeps OAuth, its browser binding and its credentials.
import {
  CONNECTION_MARK,
  isMachineConnection,
  canonicalJson,
  cardTarget,
  daemonGrants,
  externalCapability,
  hasCapability,
  holdsGrant,
  isActive,
  kernelRequirements,
  machinePlace,
  showValue,
  type AskId,
  type CardId,
  type ClientGrant,
  type Graph,
  type MemberId,
  type OpInput,
  line,
  type OpName,
  type OpOutput,
  type WireId,
  refusalSentence,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { changesOver } from "./identity-move.ts";
import { identitySwitchState } from "./identity-switch.ts";
import * as store from "../db/store.ts";
import { askAudience, askUrl, decodeSpec, fingerprint, grantOrigin, type AskSpec } from "./asks.ts";
import { askState } from "./ask-state.ts";
import { Writer } from "./changes.ts";
import { findLeaf, nameOf, reviewMember } from "./graph.ts";
import { pluginOwnsTunnel } from "./hosts.ts";
import { shownGraph } from "./shown-members.ts";
import {
  commit,
  NO_ASK_MESSAGE,
  OpFailure,
  pickApprover,
  recordChange,
  severalOf,
  type Caller,
  type OpOutcome,
  type PluginRun,
} from "./op.ts";

type Request = OpInput<"client.propose">;
type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
type ClientOp = Extract<OpName, `client.${string}`>;
type Call = { [K in ClientOp]: { op: K; input: OpInput<K> } }[ClientOp];
type Connection = {
  request: Request;
  plugin: string;
  entryPlaceId: CardId;
  expiresAt: number;
  state: "pending" | "waiting" | "approved" | "denied" | "revoked";
  /** Who ended it on the page of this connection or through the app. */
  endedBy?: OpOutput<"client.review">["endedBy"];
  askId: AskId | null;
  selection: null | {
    memberId: MemberId;
    labels: string;
    op: string;
    endsAt: number | null;
    targets: { cardId: CardId; placeId: CardId; wireId: WireId }[];
  };
};
const lifetime = { "1d": 86400000, "7d": 7 * 86400000, "30d": 30 * 86400000, forever: null };
const consentWindow = 10 * 60_000;
const missing = () => new OpFailure("not-found", "No matching connection.");
const refused = (reason: string) => new OpFailure("refused", reason);
const idOf = (c: Connection) => c.request.connectionId;
// A plugin attestation subject cannot contain a slash. A client Member cannot double as a machine login.
const identity = (c: Connection) => c.entryPlaceId + "/" + c.plugin + CONNECTION_MARK + idOf(c);
const urlOf = (host: string | null | undefined, id: string) => askUrl(host ?? null, "client-" + id);
const changed = { event: { type: "graph.changed", changeId: null }, to: "all" } as const;
function read(sql: SqlStorage, id: string): Connection | null {
  const row = sql.exec<{ body: string }>("SELECT body FROM client_connections WHERE id=?", id).toArray()[0];
  return row ? (JSON.parse(row.body) as Connection) : null;
}

function save(sql: SqlStorage, c: Connection) {
  const expiry = c.state === "approved" ? (c.selection?.endsAt ?? Number.MAX_SAFE_INTEGER) : c.expiresAt;
  sql.exec(
    "UPDATE client_connections SET state=?, expires_at=?, body=? WHERE id=?",
    c.state,
    expiry,
    JSON.stringify(c),
    idOf(c),
  );
}

function owns(graph: Graph, c: Connection, cardId: CardId, placeId: CardId) {
  const card = graph.cards.get(cardId);
  return (
    card !== undefined && machinePlace(card) === placeId && hasCapability(card, externalCapability(c.plugin))
  );
}

function callback(sql: SqlStorage, graph: Graph, c: Connection) {
  const r = c.request;
  if (
    !owns(graph, c, r.cardId, c.entryPlaceId) ||
    !pluginOwnsTunnel(sql, graph, r.returnHost, r.cardId, c.entryPlaceId, c.plugin)
  )
    return null;
  return "https://" + r.returnHost + r.returnPath + "?connectionId=" + idOf(c);
}

function person(graph: Graph, id: MemberId) {
  const leaf = graph.members.get(id);
  return leaf?.kind === "leaf" && leaf.verifier === "person";
}

function canEnter(graph: Graph, c: Connection, now: number) {
  return (
    person(graph, c.request.initiatorId) &&
    owns(graph, c, c.request.cardId, c.entryPlaceId) &&
    daemonGrants(graph, c.request.cardId, now).rows.some((r) => r.leafId === c.request.initiatorId)
  );
}

function proposal(sql: SqlStorage, graph: Graph, caller: Caller, request: Request, now: number) {
  const plugin = caller.plugin;
  if (!plugin) throw missing();
  const c: Connection = {
    request,
    plugin: plugin.name,
    entryPlaceId: plugin.placeId,
    expiresAt: now + consentWindow,
    selection: null,
    state: "pending",
    askId: null,
  };
  const { modes, returnHost, redirectHost, returnPath } = request;
  const validHost = (host: string) =>
    URL.canParse("https://" + host) && new URL("https://" + host).hostname === host;
  if (
    !validHost(returnHost) ||
    !validHost(redirectHost) ||
    !/^\/[a-zA-Z0-9_/-]+$/.test(returnPath) ||
    returnPath.includes("//") ||
    new Set(modes.map((m) => m.op)).size !== modes.length ||
    modes.some(
      (m) => !m.op.startsWith(plugin.name + ".") || m.op.includes("*") || m.op.split(".").length !== 3,
    )
  )
    throw new OpFailure(
      "invalid",
      "Use an accepted host, an absolute callback path and distinct operations of this plugin.",
    );
  if (!canEnter(graph, c, now) || !callback(sql, graph, c))
    throw refused("This request needs a signed-in visitor and the app’s own tunnel.");
  const prior = read(sql, idOf(c));
  if (prior) {
    if (
      prior.entryPlaceId !== c.entryPlaceId ||
      prior.plugin !== c.plugin ||
      canonicalJson(prior.request) !== canonicalJson(request)
    )
      throw refused("This connection id is already taken.");
    return;
  }
  sql.exec("DELETE FROM client_connections WHERE expires_at < ?", now - 86400000);
  // A kitshn that never had combined approvals has no table of their requests.
  const open = store.identityEnabled(sql)
    ? " AND NOT EXISTS (SELECT 1 FROM request_parents p WHERE p.id=json_extract(body,'$.askId') AND p.closed IS NOT NULL)"
    : "";
  const count = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM client_connections WHERE initiator=? AND entry=? AND state IN ('pending','waiting') AND expires_at>?" +
        open,
      request.initiatorId,
      request.cardId,
      now,
    )
    .one().n;
  if (count >= store.PENDING_ASKS_PER_CALLER)
    throw refused("Too many pending connections. Finish or cancel one first.");
  sql.exec(
    "INSERT INTO client_connections (id,entry,initiator,expires_at,state,body) VALUES (?,?,?,?,?,?)",
    idOf(c),
    request.cardId,
    request.initiatorId,
    c.expiresAt,
    c.state,
    JSON.stringify(c),
  );
}

function cardLabel(graph: Graph, cardId: CardId, placeId: CardId) {
  return (graph.cards.get(cardId)?.name ?? cardId) + " · " + (graph.cards.get(placeId)?.name ?? placeId);
}

function consentLabels(graph: Graph, c: Connection, ids: readonly CardId[]) {
  return fingerprint(
    idOf(c),
    [c.request.cardId, ...ids].map((id) => {
      const card = graph.cards.get(id);
      const place = card && machinePlace(card);
      return [id, card?.name, place, place && graph.cards.get(place)?.name];
    }),
  );
}

function eligible(graph: Graph, c: Connection, now: number) {
  const result: OpOutput<"client.review">["targets"][number][] = [];
  if (!canEnter(graph, c, now)) return result;
  const machine = findLeaf(graph, "place", c.entryPlaceId);
  for (const card of graph.cards.values()) {
    const placeId = machinePlace(card);
    if (!placeId || !hasCapability(card, externalCapability(c.plugin))) continue;
    const local = card.id === c.request.cardId;
    if (
      !local &&
      (!machine ||
        placeId === c.entryPlaceId ||
        !daemonGrants(graph, card.id, now).rows.some((g) => g.leafId === machine))
    )
      continue;
    const requirements = [{ ...cardTarget(card.id), op: "client.grant", level: "control" as const }];
    if (
      evaluateRule(graph, { caller: c.request.initiatorId, passkey: true, requirements }, now).verdict ===
      "refuse"
    )
      continue;
    result.push({ cardId: card.id, name: cardLabel(graph, card.id, placeId), local });
  }
  return result;
}

function wires(c: Connection): NonNullable<AskSpec["client"]>["wires"] {
  const s = c.selection;
  if (!s) return [];
  const mode = c.request.modes.find((m) => m.op === s.op)!;
  return s.targets.map((t) => ({
    id: t.wireId,
    targetKind: "card" as const,
    targetId: t.cardId,
    who: s.memberId,
    level: mode.level,
    ops: [mode.op],
    asks: null,
    needsPasskey: false,
    endsAt: s.endsAt,
  }));
}

function live(graph: Graph, c: Connection, now: number) {
  const s = c.selection;
  if (
    !s ||
    c.state !== "approved" ||
    !owns(graph, c, c.request.cardId, c.entryPlaceId) ||
    findLeaf(graph, "place", identity(c)) !== s.memberId
  )
    return [];
  return wires(c).filter((w, i) => {
    const target = s.targets[i]!;
    const current = graph.wires.get(w.id);
    return (
      current &&
      isActive(current, now) &&
      owns(graph, c, target.cardId, target.placeId) &&
      canonicalJson(current) === canonicalJson(w)
    );
  });
}

function stateOf(
  sql: SqlStorage,
  graph: Graph,
  c: Connection,
  now: number,
): OpOutput<"client.review">["state"] {
  if (c.state === "denied" || c.state === "revoked") return c.state;
  if (c.state === "approved") {
    if (c.selection?.endsAt != null && c.selection.endsAt <= now) return "expired";
    return live(graph, c, now).length ? "approved" : "revoked";
  }
  if (c.expiresAt <= now) return "expired";
  if (c.askId) {
    const ask = store.getAsk(sql, c.askId);
    // One of combined approvals. The next look at it closes one that can connect nothing any more, and the app hears it now.
    if (!ask)
      return closedAs(sql, c.askId) ?? (proposalProblem(sql, graph, c, now) === null ? c.state : "expired");
    if (askState(sql, graph, ask, now) === "expired") return "expired";
    if (ask.state !== "pending") return "denied";
  }
  return c.state;
}

/** How a request of combined approvals ended without a connection, in the words that the app knows. null: it is open. */
function closedAs(sql: SqlStorage, id: string): "denied" | "expired" | null {
  const [row] = sql
    .exec<{ closed: string | null }>("SELECT closed FROM request_parents WHERE id=?", id)
    .toArray();
  if (!row) return "expired";
  return row.closed === null ? null : ["denied", "cancelled"].includes(row.closed) ? "denied" : "expired";
}

/** Who ended a denied request. Its page tells nobody else's name, so somebody else is just missing here. */
function endedBy(sql: SqlStorage, c: Connection): Connection["endedBy"] {
  if (c.endedBy || !c.askId) return c.endedBy;
  const ask = store.getAsk(sql, c.askId);
  // Only its caller can end one without an answer.
  if (ask) return ask.state === "denied" && decodeSpec(ask.spec).answer === null ? "you" : undefined;
  const [row] = sql
    .exec<{ by: string | null }>(
      `SELECT json_extract(r.projection,'$.takenBackBy') AS by FROM request_parents p
       JOIN request_operation_refs r ON r.parent=p.id WHERE p.id=? AND p.closed='cancelled'`,
      c.askId,
    )
    .toArray();
  return row?.by === c.request.initiatorId ? "you" : undefined;
}

// The graph identity changes on Wire and Member writes. Only approved connections can enter the lease.
const approvedByGraph = new WeakMap<Graph, Connection[]>();
/**
 * The client grants of each card of `placeId` at `at`: its approved OAuth connections. The caller sets `paused` and sends none during Lockdown.
 */
export function clientGrants(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  at: number,
  projection?: Projection,
): ReadonlyMap<string, readonly ClientGrant[]> {
  projection ??= currentProjection(sql);
  if (projection)
    return projection.compileOffline((index) => compileClients(sql, index, placeId, at, projection));
  return compileClients(sql, graph, placeId, at);
}
function compileClients(sql: SqlStorage, graph: Graph, placeId: CardId, at: number, projection?: Projection) {
  const map = new Map<string, ClientGrant[]>();
  let approved = approvedByGraph.get(graph);
  if (!approved) {
    approved = sql
      .exec<{ body: string }>("SELECT body FROM client_connections WHERE state='approved'")
      .toArray()
      .map((row) => JSON.parse(row.body) as Connection);
    approvedByGraph.set(graph, approved);
  }
  for (const c of approved) {
    const s = c.selection;
    if (!s) continue;
    for (const wire of live(graph, c, at)) {
      if (projection && !projection.unconditional(wire.id)) continue;
      const t = s.targets.find((row) => row.wireId === wire.id)!;
      const local = placeId === c.entryPlaceId ? c.request.cardId : placeId === t.placeId ? t.cardId : null;
      if (!local) continue;
      const rows = map.get(local) ?? [];
      rows.push({
        memberId: s.memberId,
        entryPlaceId: c.entryPlaceId,
        connectionId: idOf(c),
        cardId: t.cardId,
        placeId: t.placeId,
        level: wire.level,
        op: s.op,
        endsAt: s.endsAt,
      });
      map.set(local, rows);
    }
  }
  return map;
}

// The transaction writes the Member only after the final authority check. No plugin gets member.set or wire.set.
function proposalProblem(sql: SqlStorage, graph: Graph, c: Connection, now: number): string | null {
  const s = c.selection;
  if (
    !s ||
    c.expiresAt <= now ||
    (s.endsAt !== null && s.endsAt <= now) ||
    !callback(sql, graph, c) ||
    !canEnter(graph, c, now)
  )
    return "This proposal is no longer valid.";
  const available = eligible(graph, c, now);
  return s.targets.some(
    (t) => !owns(graph, c, t.cardId, t.placeId) || !available.some((a) => a.cardId === t.cardId),
  )
    ? "A destination changed. Start a new request."
    : null;
}

/** The names of what somebody chose, as they are now. */
const namedNow = (graph: Graph, c: Connection) =>
  consentLabels(
    graph,
    c,
    (c.selection?.targets ?? []).map((t) => t.cardId),
  );

/** Whether an approval of this request could still connect the client. */
export function clientStands(sql: SqlStorage, graph: Graph, id: string, now: number): boolean {
  const c = read(sql, id);
  return (
    c !== null &&
    proposalProblem(sql, graph, c, now) === null &&
    // The page names these cards and machines, and the connection is refused under another name.
    namedNow(graph, c) === c.selection!.labels
  );
}

function apply(sql: SqlStorage, graph: Graph, c: Connection, writer: Writer, now: number) {
  const problem = proposalProblem(sql, graph, c, now);
  if (problem !== null) throw refused(problem);
  const s = c.selection!;
  if (
    graph.members.has(s.memberId) ||
    findLeaf(graph, "place", identity(c)) ||
    s.targets.some((t) => graph.wires.has(t.wireId))
  )
    throw refused("This connection already exists.");
  writer.member(s.memberId, {
    member: {
      id: s.memberId,
      kind: "leaf",
      verifier: "place",
      externalId: identity(c),
      body: {
        name: c.request.clientName + " · " + c.request.redirectHost,
        parentPlaceId: c.entryPlaceId,
      },
    },
    memberIds: [],
  });
  const created = wires(c);
  for (const w of created) writer.wire(w.id, w);
  c.state = "approved";
  save(sql, c);
  return created.map((wire) => grantOrigin(wire));
}

/** Whether this Wire is what somebody agreed to for an app that is still connected. Nobody brings it back but the app. */
export function connectsApp(sql: SqlStorage, graph: Graph, wireId: string): boolean {
  const who = graph.wires.get(wireId)?.who;
  const member = who && graph.members.get(who);
  if (!member || !isMachineConnection(member)) return false;
  const c = read(sql, member.externalId.split(CONNECTION_MARK)[1]!);
  return c?.state === "approved" && c.selection?.targets.some((target) => target.wireId === wireId) === true;
}
/** What a page says before such a Wire goes. */
export const connectionEnds = (name: string) =>
  line.final(`This ends the connection of ${name} here. Only the app can make it again.`);

/** Why an Undo brings no connection back. */
export const RECONNECT = "Reconnect the app to grant access again.";

/**
 * The connections whose time is over leave with their last Wire. The names of `holders` are in the change of kitshn, so
 * Activity still tells them.
 */
export function endConnections(sql: SqlStorage, holders: Iterable<string>, now: number): void {
  for (const id of store.connectionsWithoutShare(sql, holders)) {
    const writer = new Writer(sql);
    writer.member(id, null);
    recordChange(sql, writer, "kitshn" as MemberId, "client.expire", now, null, RECONNECT);
  }
}

// A map edit can remove a consent Wire or its Member independently of client.revoke.
// Only inspect the connections touched by this patch. Restoring a row must never restore consent.
// Whoever deletes such a Member cannot take it back, whatever it held: the page says so before. One that only followed a
// share that somebody gave it comes back with that share, or nobody could undo that a card was deleted.
export function retireChangedGrants(sql: SqlStorage, graph: Graph, writer: Writer) {
  const affected = new Set<string>();
  let retired = false;
  for (const row of writer.patch) {
    const member =
      row.table === "members"
        ? row.before?.member
        : row.table === "wires" && row.before
          ? graph.members.get(row.before.who)
          : null;
    if (member?.kind !== "leaf" || member.verifier !== "place") continue;
    const id = member.externalId.split(CONNECTION_MARK)[1];
    if (!id) continue;
    affected.add(id);
    retired ||= !graph.members.has(member.id) && !writer.followed.has(member.id);
  }
  for (const id of affected) {
    const c = read(sql, id);
    if (c?.state !== "approved" || !c.selection) continue;
    const present = findLeaf(graph, "place", identity(c)) === c.selection.memberId;
    const keep = new Set(
      wires(c)
        .filter((w) => present && canonicalJson(graph.wires.get(w.id) ?? null) === canonicalJson(w))
        .map((w) => w.id),
    );
    if (keep.size === c.selection.targets.length) continue;
    c.selection.targets = c.selection.targets.filter((t) => keep.has(t.wireId));
    if (!keep.size) c.state = "revoked";
    save(sql, c);
    approvedByGraph.delete(graph);
    retired = true;
  }
  return retired;
}

export function closeClientAsk(sql: SqlStorage, ask: store.Ask, state: "denied" | "revoked") {
  const spec = decodeSpec(ask.spec);
  if (!spec.client) return;
  const c = read(sql, spec.client.id);
  if (c?.askId !== ask.id) return;
  c.state = state;
  save(sql, c);
}

export function approveClient(
  sql: SqlStorage,
  graph: Graph,
  writer: Writer,
  askId: AskId,
  bound: NonNullable<AskSpec["client"]>,
  now: number,
) {
  const c = read(sql, bound.id);
  if (
    !c ||
    c.askId !== askId ||
    c.state !== "waiting" ||
    !c.selection ||
    c.selection.labels !== namedNow(graph, c) ||
    canonicalJson(wires(c)) !== canonicalJson(bound.wires)
  )
    throw refused("This connection no longer matches the request.");
  return apply(sql, graph, c, writer, now);
}

function decide(
  storage: Storage,
  graph: Graph,
  c: Connection,
  caller: Caller,
  call: Extract<Call, { op: "client.preview" | "client.grant" }>,
  plugins: PluginRun,
  hash: string,
  now: number,
): OpOutcome {
  const { sql } = storage;
  const { input } = call;
  // kitshn sends the stored call after the last approval, for exactly this request.
  const goesOn = c.state === "waiting" && caller.onlyOn !== undefined && caller.onlyOn === c.askId;
  if ((c.state !== "pending" && !goesOn) || c.expiresAt <= now || !callback(sql, graph, c))
    throw refused("This request closed. Reload its current status.");
  const mode = c.request.modes.find((m) => m.op === input.op);
  const choices = eligible(graph, c, now);
  if (!mode || input.cardIds.some((id) => !choices.some((t) => t.cardId === id)))
    throw refused(
      "Choose an available mode and destination. A share that needs several approvals connects no app. An owner can connect it, or somebody whose share asks one person at most.",
    );
  const window = lifetime[input.duration];
  let endsAt = window === null ? null : now + window;
  const requirements = kernelRequirements(graph, {
    op: "client.grant",
    input: { ...input, review: "" },
  });
  const chosen = c.selection;
  c.selection = {
    op: mode.op,
    memberId: crypto.randomUUID() as MemberId,
    labels: consentLabels(graph, c, input.cardIds),
    endsAt,
    targets: input.cardIds.map((cardId) => ({
      cardId,
      placeId: machinePlace(graph.cards.get(cardId)!)!,
      wireId: crypto.randomUUID() as WireId,
    })),
  };
  // The people approved these, with this end.
  if (goesOn && chosen) {
    if (chosen.labels !== c.selection.labels) throw refused("This connection no longer matches the request.");
    c.selection = chosen;
    endsAt = chosen.endsAt;
  }
  const proposed = wires(c);
  const check = (passkey: boolean) => {
    const verdict = evaluateRule(graph, { caller: caller.memberId, passkey, requirements }, now);
    if (verdict.verdict === "ask" && !pickApprover(verdict.pending))
      return { verdict: "refuse", reason: "no-common-approver" } as const;
    if (
      verdict.verdict !== "refuse" &&
      proposed.some((w) => {
        // An Ask on a second Card cannot substitute for missing authority on a direct grant.
        if (verdict.verdict === "ask" && verdict.pending.some((p) => p.requirement.targetId === w.targetId))
          return false;
        return !holdsGrant(graph, caller.memberId, passkey, w, now);
      })
    )
      return { verdict: "refuse" } as const;
    return verdict;
  };
  const plain = check(false);
  // A stronger browser session must not turn “Send request” into direct consent.
  const verdict = plain.verdict === "refuse" ? check(true) : plain;
  const needsPasskey = plain.verdict === "refuse" && verdict.verdict !== "refuse";
  const answerer = verdict.verdict === "ask" ? pickApprover(verdict.pending) : null;
  const reason =
    verdict.verdict === "refuse"
      ? "reason" in verdict && verdict.reason === "no-common-approver"
        ? "No common approver covers these Cards. Select fewer Cards."
        : "Your Wires do not cover this mode and duration."
      : needsPasskey
        ? "Your Wire requires a passkey."
        : answerer
          ? "A Member must approve this request."
          : "Your Wires cover every selected Card.";
  // Bind the displayed route and destinations, leaving out the random IDs and rolling end time.
  // Approval still checks the live graph and the actual proof in this transaction.
  const review =
    verdict.verdict === "refuse"
      ? null
      : fingerprint(idOf(c), {
          request: c.request,
          labels: c.selection.labels,
          initiator: reviewMember(graph.members.get(c.request.initiatorId)),
          targets: c.selection.targets.map(({ cardId, placeId }) => [
            cardId,
            placeId,
            choices.find((t) => t.cardId === cardId)?.name,
          ]),
          mode,
          duration: input.duration,
          needsPasskey,
          verdict,
          approver: answerer && [
            nameOf(graph, answerer),
            [...(graph.leavesOf.get(answerer) ?? [])].map((id) => reviewMember(graph.members.get(id))),
          ],
        });
  const data: OpOutput<"client.grant"> = {
    review,
    decision: verdict.verdict,
    needsPasskey,
    reason,
    approver: answerer ? nameOf(shownGraph(graph, caller.memberId, now), answerer) : null,
  };
  const result = { ok: true, data } as const;
  if (call.op === "client.preview") return { result, events: [] };
  if (verdict.verdict === "refuse") throw refused(reason);
  if (call.input.review !== review)
    throw refused("The request or approval rules changed. Review your choices again.");
  // A login verifies in the request, together with the approval.
  const verifies = verdict.verdict === "ask" && !!plugins.identityRequest;
  if (needsPasskey && !caller.passkey && !verifies) throw new OpFailure("passkey", reason, "in person");
  if (verdict.verdict === "ask") {
    if (caller.ask.noAsk) throw new OpFailure("approval", NO_ASK_MESSAGE);
    const headline =
      "Connect " +
      showValue(c.request.clientName) +
      " (" +
      c.request.redirectHost +
      ") via " +
      showValue(cardLabel(graph, c.request.cardId, c.entryPlaceId));
    const text =
      headline +
      " until " +
      (endsAt === null ? "revoked" : new Date(endsAt).toISOString().slice(0, 16).replace("T", " ") + " UTC") +
      ".";
    const lines = [
      mode.label + " · " + mode.level + " limited to " + mode.op + ". " + mode.description,
      ...choices
        .filter((t) => input.cardIds.includes(t.cardId))
        .map((t) => "Give this connection access to " + showValue(t.name) + "."),
    ].map(line.change);
    const after = { undo: "call", access: endsAt === null ? "forever" : { until: endsAt } } as const;
    const client = { id: idOf(c), expiresAt: c.expiresAt, wires: proposed };
    // Only a login can verify in the request, for a share that needs a passkey besides.
    if (needsPasskey && !verifies)
      throw refused(refusalSentence({ reason: "no-login-to-verify", from: caller.from ?? "program" }));
    const several = severalOf(sql, "client.grant", graph, caller, plugins);
    // The request looks at what is chosen, from its first moment (`clientStands`).
    if (several) save(sql, c);
    const gated = several?.(
      {
        op: "client.grant",
        text,
        hash,
        requirements,
        lines: [
          ...lines,
          line.decides(
            `The app waits until ${new Date(c.expiresAt).toISOString().slice(11, 16)} UTC. After that, it has to ask again.`,
          ),
        ],
        headline,
        after,
        client,
        starts: { op: "client.grant", input },
      },
      verdict,
    );
    if (gated?.kind === "ask") {
      const asked = gated.outcome.result;
      if (asked.ok || !("askId" in asked)) throw refused("No approval was recorded.");
      c.state = "waiting";
      c.askId = asked.askId;
      save(sql, c);
      return { result, events: gated.outcome.events };
    }
    if (gated) {
      if (gated.id !== caller.onlyOn) throw refused("This connection no longer matches the request.");
      gated.use(now);
      return connect(storage, graph, c, caller, mode.op, now, result);
    }
    throw refused(
      refusalSentence(
        identitySwitchState(sql) === "on"
          ? { reason: "approvals-missing" }
          : { reason: "not-changed-over", starting: changesOver(sql, now) },
      ),
    );
  }
  return connect(storage, graph, c, caller, mode.op, now, result);
}

function connect(
  { sql }: Storage,
  graph: Graph,
  c: Connection,
  caller: Caller,
  op: string,
  now: number,
  result: OpOutcome["result"],
): OpOutcome {
  const writer = new Writer(sql);
  apply(sql, graph, c, writer, now);
  commit(
    sql,
    writer,
    { memberId: caller.memberId, gives: "client.grant" },
    `client.grant ${idOf(c)} ${op}`,
    now,
    null,
    "Withdraw the connection from its access page.",
  );
  return { result, events: [changed] };
}

function disconnect(
  sql: SqlStorage,
  graph: Graph,
  c: Connection,
  caller: Caller,
  cardId: CardId | null,
  plugins: PluginRun,
  now: number,
): OpOutcome {
  const writer = new Writer(sql);
  const selected = c.selection;
  const result = { ok: true, data: { ok: true } } as const;
  if (c.state === "denied" || c.state === "revoked") return { result, events: [] };
  if (c.state !== "approved" || !selected) {
    if (cardId !== null) throw refused("Cancel the entire pending request.");
    // Somebody else can have said no a moment before.
    const denied = stateOf(sql, graph, c, now) === "denied";
    const ask = c.askId && store.getAsk(sql, c.askId);
    if (c.askId && !ask && closedAs(sql, c.askId) === null) {
      const who = caller.plugin ? "The app no longer waits for it" : "Whoever asked cancelled the connection";
      plugins.combined?.()?.end(c.askId, `${who}, so nothing happened.`);
    }
    const events: OpOutcome["events"] =
      ask && ask.state === "pending" && store.decideAsk(sql, ask.id, "denied")
        ? [
            {
              event: { type: "ask.answered", askId: ask.id as AskId, state: "denied" },
              to: askAudience(graph, ask, now),
            },
          ]
        : [];
    if (!denied) c.endedBy = caller.plugin ? "app" : "you";
    c.state = "denied";
    save(sql, c);
    return { result, events };
  }
  const ids = selected.targets.filter((t) => cardId === null || t.cardId === cardId);
  if (!ids.length) return { result, events: [] };
  // Deleting a connection cannot delete a Wire an administrator has repurposed.
  for (const w of wires(c)) {
    if (
      ids.some((t) => t.wireId === w.id) &&
      canonicalJson(graph.wires.get(w.id) ?? null) === canonicalJson(w)
    )
      writer.wire(w.id, null);
  }
  selected.targets = selected.targets.filter((t) => !ids.includes(t));
  if (!selected.targets.length) c.state = "revoked";
  save(sql, c);
  approvedByGraph.delete(graph);
  if (writer.patch.length)
    commit(
      sql,
      writer,
      caller.memberId,
      `client.revoke ${idOf(c)}`,
      now,
      null,
      "Reconnect to grant access again.",
    );
  return { result, events: [changed] };
}

export function clientOperation(
  storage: Storage,
  graph: Graph,
  caller: Caller,
  call: Call,
  plugins: PluginRun,
  now: number,
  paused: boolean,
  hash: string,
): OpOutcome {
  const { sql } = storage;
  if (caller.preview || caller.siteButton || caller.cause) throw missing();
  const id = call.input.connectionId;
  const url = urlOf(plugins.host, id);
  if (call.op === "client.propose") {
    proposal(sql, graph, caller, call.input, now);
    return { result: { ok: true, data: { url } }, events: [] };
  }
  const c = read(sql, id);
  if (!c) throw missing();
  const r = c.request;
  if (call.op === "client.status" || call.op === "client.disconnect") {
    if (
      caller.plugin?.name !== c.plugin ||
      caller.plugin.placeId !== c.entryPlaceId ||
      call.input.cardId !== r.cardId
    )
      throw missing();
  } else if (caller.plugin || caller.memberId !== r.initiatorId || !person(graph, caller.memberId))
    throw missing();
  if (call.op === "client.preview" && paused)
    return {
      result: {
        ok: true,
        data: {
          review: null,
          decision: "refuse",
          needsPasskey: false,
          reason: "Kitshn is paused.",
          approver: null,
        },
      },
      events: [],
    };
  if (call.op === "client.preview" || call.op === "client.grant")
    return decide(storage, graph, c, caller, call, plugins, hash, now);
  if (call.op === "client.disconnect" || call.op === "client.revoke")
    return disconnect(
      sql,
      graph,
      c,
      caller,
      call.op === "client.revoke" ? call.input.cardId : null,
      plugins,
      now,
    );
  const state = stateOf(sql, graph, c, now);
  const active = state === "approved" ? live(graph, c, now).map((w) => w.targetId as CardId) : [];
  const selection = {
    op: c.selection?.op ?? null,
    endsAt: c.selection?.endsAt ?? null,
    cardIds: state === "waiting" ? c.selection!.targets.map((t) => t.cardId) : active,
  };
  if (call.op === "client.status") {
    const data: OpOutput<"client.status"> = {
      ...(state === "approved" ? selection : { op: null, endsAt: null, cardIds: [] }),
      url,
      state: state === "waiting" ? "pending" : state,
      memberId: state === "approved" ? c.selection!.memberId : null,
    };
    return { result: { ok: true, data }, events: [] };
  }
  const by = state === "denied" ? endedBy(sql, c) : undefined;
  const data: OpOutput<"client.review"> = {
    ...selection,
    connectionId: id,
    clientName: r.clientName,
    redirectHost: r.redirectHost,
    entryName: cardLabel(graph, r.cardId, c.entryPlaceId),
    modes: r.modes,
    targets: eligible(graph, c, now),
    state,
    expiresAt: c.expiresAt,
    askId: c.askId,
    paused,
    returnUrl: c.expiresAt > now && by !== "app" ? callback(sql, graph, c) : null,
    ...(by && { endedBy: by }),
  };
  return { result: { ok: true, data }, events: [] };
}
