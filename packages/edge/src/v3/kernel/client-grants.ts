// A proposal carries display metadata only. The app keeps OAuth, its browser binding and its credentials.
import {
  canonicalJson,
  cardTarget,
  daemonGrants,
  evaluateRule,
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
  type OpName,
  type OpOutput,
  type WireId,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { askAudience, askState, askUrl, fingerprint, grantOrigin, type AskSpec } from "./asks.ts";
import { Writer } from "./changes.ts";
import { findLeaf, nameOf, reviewMember } from "./graph.ts";
import { pluginOwnsTunnel } from "./hosts.ts";
import {
  commit,
  createAsk,
  NO_ASK_MESSAGE,
  OpFailure,
  pickApprover,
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
  askId: AskId | null;
  selection: null | {
    memberId: MemberId;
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
const identity = (c: Connection) => c.entryPlaceId + "/" + c.plugin + ":client/" + idOf(c);
const urlOf = (host: string | null | undefined, id: string) => askUrl(host ?? null, "client-" + id);
const changed = { event: { type: "graph.changed", changeId: null }, to: "all" } as const;
function read(sql: SqlStorage, id: string): Connection | null {
  const row = sql.exec<{ body: string }>("SELECT body FROM client_connections WHERE id=?", id).toArray()[0];
  return row ? (JSON.parse(row.body) as Connection) : null;
}

function save(sql: SqlStorage, c: Connection) {
  sql.exec("UPDATE client_connections SET state=?, body=? WHERE id=?", c.state, JSON.stringify(c), idOf(c));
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
  sql.exec("DELETE FROM client_connections WHERE state <> 'approved' AND expires_at < ?", now - 86400000);
  const count = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM client_connections WHERE initiator=? AND entry=? AND state IN ('pending','waiting') AND expires_at>?",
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
    result.push({ cardId: card.id, name: card.name + " · " + graph.cards.get(placeId)?.name, local });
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
    if (!ask || askState(ask, now) === "expired") return "expired";
    if (ask.state !== "pending") return "denied";
  }
  return c.state;
}

// The graph identity changes on Wire and Member writes. Only approved connections can enter the lease.
const approvedByGraph = new WeakMap<Graph, Connection[]>();
export function clientGrants(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  at: number,
): ReadonlyMap<string, readonly ClientGrant[]> {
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
function apply(sql: SqlStorage, graph: Graph, c: Connection, writer: Writer, now: number) {
  const s = c.selection;
  if (
    !s ||
    c.expiresAt <= now ||
    (s.endsAt !== null && s.endsAt <= now) ||
    !callback(sql, graph, c) ||
    !canEnter(graph, c, now)
  )
    throw refused("This proposal is no longer valid.");
  const available = eligible(graph, c, now);
  if (
    s.targets.some(
      (t) => !owns(graph, c, t.cardId, t.placeId) || !available.some((a) => a.cardId === t.cardId),
    )
  )
    throw refused("A destination changed. Start a new request.");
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
  return created.map(grantOrigin);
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
  hash: string,
  now: number,
): OpOutcome {
  const { sql } = storage;
  const { input } = call;
  if (c.state !== "pending" || c.expiresAt <= now || !callback(sql, graph, c))
    throw refused("This request closed. Reload its current status.");
  const mode = c.request.modes.find((m) => m.op === input.op);
  const choices = eligible(graph, c, now);
  if (!mode || input.cardIds.some((id) => !choices.some((t) => t.cardId === id)))
    throw refused("Choose an available mode and destination.");
  const window = lifetime[input.duration];
  const endsAt = window === null ? null : now + window;
  const requirements = kernelRequirements(graph, {
    op: "client.grant",
    input: { ...input, review: "" },
  });
  c.selection = {
    op: mode.op,
    memberId: crypto.randomUUID() as MemberId,
    endsAt,
    targets: input.cardIds.map((cardId) => ({
      cardId,
      placeId: machinePlace(graph.cards.get(cardId)!)!,
      wireId: crypto.randomUUID() as WireId,
    })),
  };
  const proposed = wires(c);
  const check = (passkey: boolean) => {
    const verdict = evaluateRule(graph, { caller: caller.memberId, passkey, requirements }, now);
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
      ? "Your Wires do not cover this mode and duration."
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
          entry: graph.cards.get(c.request.cardId)?.name,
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
    approver: answerer ? nameOf(graph, answerer) : null,
  };
  const result = { ok: true, data } as const;
  if (call.op === "client.preview") return { result, events: [] };
  if (verdict.verdict === "refuse") throw refused(reason);
  if (call.input.review !== review)
    throw refused("The request or approval rules changed. Review your choices again.");
  if (needsPasskey && !caller.passkey) throw new OpFailure("passkey", reason);
  if (verdict.verdict === "ask") {
    if (caller.ask.noAsk) throw refused(NO_ASK_MESSAGE);
    const text =
      "Connect " +
      showValue(c.request.clientName) +
      " (" +
      c.request.redirectHost +
      ") via " +
      showValue(graph.cards.get(c.request.cardId)!.name) +
      " until " +
      (endsAt === null ? "revoked" : new Date(endsAt).toISOString()) +
      ".";
    const effects = [
      mode.label + " · " + mode.level + " limited to " + mode.op + ". " + mode.description,
      ...choices
        .filter((t) => input.cardIds.includes(t.cardId))
        .map((t) => "Give this connection access to " + showValue(t.name) + "."),
    ];
    const outcome = createAsk(
      storage,
      graph,
      caller,
      {
        op: "client.grant",
        text,
        hash,
        requirements,
        pending: verdict.pending,
        oneUse: true,
        effects,
        client: { id: idOf(c), expiresAt: c.expiresAt, wires: proposed },
      },
      now,
    );
    if (outcome.result.ok || !("askId" in outcome.result)) throw refused("No approval was recorded.");
    c.state = "waiting";
    c.askId = outcome.result.askId;
    save(sql, c);
    return { result, events: outcome.events };
  }
  const writer = new Writer(sql);
  apply(sql, graph, c, writer, now);
  commit(
    sql,
    writer,
    caller.memberId,
    "client.grant " + idOf(c) + " " + mode.op,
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
  now: number,
): OpOutcome {
  const writer = new Writer(sql);
  const selected = c.selection;
  const result = { ok: true, data: { ok: true } } as const;
  if (c.state === "denied" || c.state === "revoked") return { result, events: [] };
  if (c.state !== "approved" || !selected) {
    if (cardId !== null) throw refused("Cancel the entire pending request.");
    const ask = c.askId && store.getAsk(sql, c.askId);
    const events: OpOutcome["events"] =
      ask && ask.state === "pending" && store.decideAsk(sql, ask.id, "denied")
        ? [
            {
              event: { type: "ask.answered", askId: ask.id as AskId, state: "denied" },
              to: askAudience(graph, ask, now),
            },
          ]
        : [];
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
      "client.revoke " + idOf(c),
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
    return decide(storage, graph, c, caller, call, hash, now);
  if (call.op === "client.disconnect" || call.op === "client.revoke")
    return disconnect(sql, graph, c, caller, call.op === "client.revoke" ? call.input.cardId : null, now);
  const state = stateOf(sql, graph, c, now);
  const active = state === "approved" ? live(graph, c, now).map((w) => w.targetId as CardId) : [];
  const selection = {
    op: c.selection?.op ?? null,
    endsAt: c.selection?.endsAt ?? null,
    cardIds: state === "waiting" ? c.selection!.targets.map((t) => t.cardId) : active,
  };
  if (call.op === "client.status") {
    const data: OpOutput<"client.status"> = {
      ...selection,
      url,
      state: state === "waiting" ? "pending" : state,
      memberId: state === "approved" ? c.selection!.memberId : null,
    };
    return { result: { ok: true, data }, events: [] };
  }
  const data: OpOutput<"client.review"> = {
    ...selection,
    connectionId: id,
    clientName: r.clientName,
    redirectHost: r.redirectHost,
    entryName: graph.cards.get(r.cardId)?.name ?? r.cardId,
    modes: r.modes,
    targets: eligible(graph, c, now),
    state,
    expiresAt: c.expiresAt,
    askId: c.askId,
    paused,
    returnUrl: c.expiresAt > now ? callback(sql, graph, c) : null,
  };
  return { result: { ok: true, data }, events: [] };
}
