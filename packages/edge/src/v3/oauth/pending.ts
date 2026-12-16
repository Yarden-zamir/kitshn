import type { MemberId } from "@kitshn/core";
import { PENDING_ASKS_PER_CALLER } from "../db/store.ts";
import { loadGraph } from "../kernel/graph.ts";
import { pauseModeOf } from "../kernel/op.ts";
import type { ConsentRequest } from "./authorization.ts";
import { consentCards, stageRead } from "./consent.ts";
import { readResource, READ_SCOPE } from "./discovery.ts";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
export const CONSENT_WINDOW_MS = 10 * 60_000;

// The caller authenticates the person and derives the digest from a per-request
// browser cookie. Neither value is accepted from a submitted Card selection.
export interface ConsentContext {
  readonly personId: MemberId;
  readonly issuer: string;
  readonly browserHash: string;
  readonly now: number;
  readonly enabled: boolean;
}

function current(sql: SqlStorage, context: ConsentContext) {
  if (
    !context.enabled ||
    !Number.isSafeInteger(context.now) ||
    context.now < 0 ||
    !/^[0-9a-f]{64}$/.test(context.browserHash) ||
    pauseModeOf(sql) !== "off"
  )
    return null;
  const graph = loadGraph(sql);
  const person = graph.members.get(context.personId);
  return person?.kind === "leaf" && person.verifier === "person" ? graph : null;
}

/** Store only after prepareConsent succeeds. No graph changes occur until code exchange. */
export function startConsent(storage: Storage, context: ConsentContext, proposal: ConsentRequest) {
  const { sql } = storage;
  const { personId, issuer, browserHash, now } = context;
  if (
    personId !== proposal.initiatorId ||
    proposal.resource !== readResource(issuer) ||
    !current(sql, context)
  )
    return null;
  return storage.transactionSync(() => {
    const count = sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM oauth_auth_requests WHERE initiator_id=? AND status IN ('proposed','waiting','approved_awaiting_return','code_issued') AND expires_at>?",
        personId,
        now,
      )
      .one().n;
    if (count >= PENDING_ASKS_PER_CALLER) return null;
    const requestId = crypto.randomUUID();
    const expiresAt = now + CONSENT_WINDOW_MS;
    const refresh = proposal.allowsRefresh ? 1 : 0;
    const callback = new URL(proposal.redirectUri);
    sql.exec(
      `INSERT INTO oauth_clients
 (client_id,kind,client_name,redirect_uris,token_endpoint_auth_method,allows_refresh,metadata,created_at,last_used_at)
 VALUES (?,'dcr',?,?,'none',?,'{}',?,?)
 ON CONFLICT(client_id) DO UPDATE SET last_used_at=excluded.last_used_at`,
      proposal.clientId,
      proposal.clientName,
      JSON.stringify(proposal.redirectUris),
      refresh,
      now,
      now,
    );
    sql.exec(
      `INSERT INTO oauth_auth_requests
 (id,client_id,redirect_uri,redirect_host,state_param,browser_hash,issuer,resource,scope,allows_refresh,
 code_challenge,code_challenge_method,initiator_id,status,created_at,expires_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,'S256',?,'proposed',?,?)`,
      requestId,
      proposal.clientId,
      proposal.redirectUri,
      callback.host,
      proposal.state,
      browserHash,
      issuer,
      proposal.resource,
      READ_SCOPE,
      refresh,
      proposal.challenge,
      personId,
      now,
      expiresAt,
    );
    return { requestId, expiresAt };
  });
}

function pending(sql: SqlStorage, context: ConsentContext, id: string) {
  const graph = current(sql, context);
  if (!graph) return null;
  const row = sql
    .exec<{
      initiator_id: MemberId;
      client_name: string;
      redirect_uri: string;
      allows_refresh: number;
      expires_at: number;
    }>(
      `SELECT c.client_name,r.initiator_id,r.redirect_uri,r.allows_refresh,r.expires_at
 FROM oauth_auth_requests r JOIN oauth_clients c ON r.client_id=c.client_id
 WHERE r.id=? AND r.initiator_id=? AND r.browser_hash=? AND r.issuer=? AND r.status='proposed'
 AND r.created_at<=? AND r.expires_at>?`,
      id,
      context.personId,
      context.browserHash,
      context.issuer,
      context.now,
      context.now,
    )
    .toArray()[0];
  return row ? { graph, row } : null;
}

export function consentView(sql: SqlStorage, context: ConsentContext, requestId: string) {
  const value = pending(sql, context, requestId);
  if (!value) return null;
  const { row, graph } = value;
  return {
    requestId,
    expiresAt: row.expires_at,
    returnOrigin: new URL(row.redirect_uri).origin,
    clientName: row.client_name,
    allowsRefresh: row.allows_refresh === 1,
    cards: consentCards(graph, context.personId, context.now),
  };
}

export function decideConsent(
  storage: Storage,
  context: ConsentContext,
  id: string,
  decision: { type: "deny" } | { type: "approve"; selection: unknown },
) {
  const { sql } = storage;
  return storage.transactionSync(() => {
    const value = pending(sql, context, id);
    if (!value) return null;
    if (decision.type === "deny") {
      sql.exec("UPDATE oauth_auth_requests SET status='denied',state_param=NULL WHERE id=?", id);
      return "denied" as const;
    }
    if (decision.type !== "approve") return null;
    const stage = stageRead(
      value.graph,
      { initiatorId: value.row.initiator_id },
      context.personId,
      decision.selection,
      context.now,
    );
    if (!stage) return null;
    sql.exec(
      `UPDATE oauth_auth_requests SET status='approved_awaiting_return',card_ids=?,grant_expires_at=?,approver_id=? WHERE id=?`,
      JSON.stringify(stage.cardIds),
      stage.expiresAt,
      stage.grantorId,
      id,
    );
    return "approved_awaiting_return" as const;
  });
}
