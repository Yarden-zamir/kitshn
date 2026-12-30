// The life of a connected app: the request that a person looks at, one code, tokens that renew, and the end. OAuth
// says here which Member calls. What this Member may do stands in its Wires, and `runOp` asks the one rule.
import type { ChangeSummary } from "@kitshn/core/history";
import { Buffer } from "node:buffer";
import { ACCESS_WINDOW_MS } from "@kitshn/core/client";
import { canonicalJson, type ChangeId, type Graph, leavesOf, type MemberId, principalOf } from "@kitshn/core";
import * as store from "../db/store.ts";
import type { CONNECTION_STATES, REQUEST_STATES } from "../db/oauth-schema.ts";
import { Writer } from "../kernel/changes.ts";
import { loadGraph } from "../kernel/graph.ts";
import { opened, type Opener, type SignedOut } from "../kernel/openers.ts";
import { commit, deleteMemberRows, OpFailure, pauseModeOf } from "../kernel/op.ts";
import type { AuthorizationRequest } from "./authorization.ts";
import { answerUrl } from "./authorization.ts";
import { appWires, mayGive, type AppChoice } from "./consent.ts";
import { APP_SCOPE, appResource } from "./discovery.ts";
import { sealToken, tokenDigest, type Claim } from "./tokens.ts";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

export const CONSENT_MS = 10 * 60_000;
export const CODE_MS = 2 * 60_000;
export const ACCESS_MS = 10 * 60_000;
/** An answer can get lost on its way. The same renewal gets it again for this long, from memory only. */
export const REPEAT_MS = 30_000;
/** Open requests of one person. A newer one takes the place of the oldest. */
const OPEN_REQUESTS = 10;
/** Undo would take the cards and leave the app connected. */
const CONNECTED = "Disconnect the app instead, in Settings under Connected apps.";
/** Connected apps of one person. */
export const MAX_APPS = 50;
/** Every use writes a row, so the list says to the hour when an app was here last. */
const USE_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** An app connects for 30 days at most, and History names it for as long as it goes back. */
const nameMs = (sql: SqlStorage) => (30 + store.historyKept(sql).days) * DAY_MS;

export const APPS_KEY = "oauth_apps";
/** Apps can connect until an owner turns that off, and only the "off" is stored. */
export const appsOn = (sql: SqlStorage) => store.getMeta(sql, APPS_KEY) !== "off";

export type RequestRow = {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  state_param: string | null;
  allows_refresh: number;
  code_challenge: string;
  initiator_id: MemberId;
  status: (typeof REQUEST_STATES)[number];
  choice: string | null;
  proved_at: number | null;
  /** The login that said yes, as an `Opener`. */
  opened_by: string | null;
  code_hash: string | null;
  connection_id: string | null;
  created_at: number;
  expires_at: number;
};
export type ConnectionRow = {
  id: string;
  client_id: string;
  client_name: string;
  redirect_host: string;
  member_id: MemberId | null;
  granted_by: MemberId;
  state: (typeof CONNECTION_STATES)[number];
  generation: number;
  refresh_hash: string | null;
  renewed_at: number;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  ended_at: number | null;
  ended_reason: string | null;
  /** The login that connected it, as an `Opener`. */
  opened_by: string | null;
};

/** An answer of the token address, in the words of OAuth. */
export interface TokenAnswer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}
const refuse = (error: string, error_description: string, status = 400): TokenAnswer => ({
  status,
  body: { error, error_description },
});
const again = (why: string) => refuse("temporarily_unavailable", why, 503);
const ended = () => refuse("invalid_grant", "This connection ended. Connect the app to kitshn again.");

export const requestOf = (sql: SqlStorage, id: string) =>
  sql.exec<RequestRow>("SELECT * FROM oauth_auth_requests WHERE id = ?", id).toArray()[0] ?? null;
const connectionOf = (sql: SqlStorage, id: string) =>
  sql.exec<ConnectionRow>("SELECT * FROM oauth_connections WHERE id = ?", id).toArray()[0] ?? null;
export const connectionOfMember = (sql: SqlStorage, memberId: MemberId) =>
  sql.exec<ConnectionRow>("SELECT * FROM oauth_connections WHERE member_id = ?", memberId).toArray()[0] ??
  null;

/**
 * Every login of the person whom this Member belongs to: of whom it is, who connected the app, or whose account holds the
 * device or the agent. null: it belongs to no person, such as a machine, a repository or an agent of nobody.
 */
export function loginsOfPerson(
  sql: SqlStorage,
  graph: Graph,
  memberId: MemberId,
): ReadonlySet<MemberId> | null {
  const member = graph.members.get(memberId);
  const own =
    member?.kind === "leaf" && member.verifier === "oauth"
      ? (connectionOfMember(sql, memberId)?.granted_by ?? memberId)
      : memberId;
  const logins = [...leavesOf(graph, principalOf(graph, own).id)].filter((id) => isPerson(graph, id));
  return logins.length === 0 ? null : new Set(logins);
}

/** The connection of the same app and person, while its Member is on the map. */
export const connectedBefore = (sql: SqlStorage, row: Pick<RequestRow, "client_id" | "initiator_id">) =>
  sql
    .exec<ConnectionRow>(
      `SELECT * FROM oauth_connections WHERE client_id = ? AND granted_by = ? AND member_id IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
      row.client_id,
      row.initiator_id,
    )
    .toArray()[0] ?? null;

const END = "state = 'revoked', refresh_hash = NULL, ended_at = ?, ended_reason = ?";
/** Ends the tokens of one connection. Its Member keeps its Wires until they end or somebody disconnects it. */
const endConnection = (sql: SqlStorage, id: string, reason: string, now: number) =>
  sql.exec(`UPDATE oauth_connections SET ${END} WHERE id = ? AND state = 'connected'`, now, reason, id);

/** Ends the tokens of every app, and every code that waits. "Sign out everywhere" and the switch do this. */
export function endAllConnections(sql: SqlStorage, reason: string, now: number): void {
  sql.exec(`UPDATE oauth_connections SET ${END} WHERE state = 'connected'`, now, reason);
  sql.exec(
    "UPDATE oauth_auth_requests SET status = 'expired', state_param = NULL WHERE status IN ('proposed', 'code_issued')",
  );
}

const NAMES = "app-name";
/** History names an app also after it is gone, and its Member is gone by then. */
const keepName = (sql: SqlStorage, memberId: MemberId, name: string, at: number) => {
  const { buffer } = new TextEncoder().encode(JSON.stringify({ name, at }));
  store.putPluginKv(sql, NAMES, memberId, buffer as ArrayBuffer);
};
/** The name that an app had whose Member is gone. null: it is here, was no app, or went longer ago than History. */
export function goneApp(sql: SqlStorage, graph: Graph, memberId: string): string | null {
  if (graph.members.has(memberId as MemberId)) return null;
  const blob = store.getPluginKv(sql, NAMES, memberId);
  return blob === null ? null : (JSON.parse(new TextDecoder().decode(blob)) as { name: string }).name;
}

/** The Members of the apps that this person connected. */
export const appsOf = (sql: SqlStorage, person: MemberId): ReadonlySet<string> =>
  new Set(
    sql
      .exec<{ id: string }>(
        "SELECT member_id AS id FROM oauth_connections WHERE granted_by = ? AND member_id IS NOT NULL",
        person,
      )
      .toArray()
      .map(({ id }) => id),
  );

/** Whoever asked for this person need not be them any more: every request of an app that waits for them ends. */
export const endRequestsOf = (sql: SqlStorage, person: string) =>
  sql.exec(
    "UPDATE oauth_auth_requests SET status = 'expired', state_param = NULL WHERE initiator_id = ? AND status IN ('proposed', 'code_issued')",
    person,
  );

/** When the next connection ends, for the alarm. */
export const nextConnectionEnd = (sql: SqlStorage) =>
  sql
    .exec<{ at: number | null }>(
      "SELECT min(expires_at) AS at FROM oauth_connections WHERE state = 'connected'",
    )
    .one().at;

/**
 * Ends what is over, and removes each app that has no connection, no Wire and no group any more: nothing on the map
 * would say why it is there. Runs after the expired Wires went. Returns whether a Member went.
 */
export function sweepConnections(sql: SqlStorage, now: number): boolean {
  sql.exec(
    `UPDATE oauth_connections SET state = 'expired', refresh_hash = NULL, ended_at = ?, ended_reason = 'time'
      WHERE state = 'connected' AND expires_at <= ?`,
    now,
    now,
  );
  const gone = sql
    .exec<{ id: string }>(
      `SELECT id FROM members m WHERE verifier = 'oauth'
         AND NOT EXISTS (SELECT 1 FROM oauth_connections c WHERE c.member_id = m.id AND c.state = 'connected')
         AND NOT EXISTS (SELECT 1 FROM wires w WHERE w.who = m.id)
         AND NOT EXISTS (SELECT 1 FROM member_edges e WHERE e.member_id = m.id)`,
    )
    .toArray();
  for (const { id } of gone) store.deleteMember(sql, id);
  sql.exec("DELETE FROM oauth_auth_requests WHERE expires_at < ?", now - DAY_MS);
  sql.exec(
    `DELETE FROM plugin_kv WHERE plugin_kind = ? AND scope_key NOT IN (SELECT id FROM members)
      AND json_extract(CAST(blob AS TEXT), '$.at') < ?`,
    NAMES,
    now - nameMs(sql),
  );
  sql.exec(
    "DELETE FROM oauth_connections WHERE state != 'connected' AND member_id IS NULL AND ended_at < ?",
    now - 30 * DAY_MS,
  );
  return gone.length > 0;
}

/** Disconnects an app for good: its tokens, its Wires and its Member go in one change. */
export function disconnectApp(storage: Storage, memberId: MemberId, by: MemberId, now: number): ChangeId {
  return storage.transactionSync(() => {
    const { sql } = storage;
    const writer = new Writer(sql);
    const done = (summary: ChangeSummary) => commit(sql, writer, by, summary, now, null);
    return deleteMemberRows(sql, writer, loadGraph(sql), memberId, now, done).changeId;
  });
}

/** Disconnects it. If its Member has to stay for now, its tokens end all the same. */
function endApp(storage: Storage, row: ConnectionRow, by: MemberId, now: number): ChangeId | null {
  try {
    if (row.member_id !== null) return disconnectApp(storage, row.member_id, by, now);
  } catch (error) {
    if (!(error instanceof OpFailure)) throw error;
  }
  endConnection(storage.sql, row.id, "disconnected", now);
  return null;
}

/** By the rule for everything that a login opened. One from before kitshn knew the logins names none, so it ends too. */
const openedBy = (row: Pick<ConnectionRow, "opened_by">, person: MemberId, who: SignedOut) =>
  opened(JSON.parse(row.opened_by ?? "{}") as Opener, person, who);
/** The apps that these logins connected, for whoever signs them out. */
export const appsOpenedBy = (sql: SqlStorage, who: SignedOut) =>
  sql
    .exec<ConnectionRow>(
      "SELECT * FROM oauth_connections WHERE granted_by = ? AND state = 'connected' ORDER BY created_at, id",
      who.member,
    )
    .toArray()
    .filter((row) => openedBy(row, row.granted_by, who));
/**
 * Disconnects them, and every code that waits for its app. An app acts for its person for weeks without the device, so
 * it would be the longest door that a stranger leaves open. Returns the names.
 */
export function endAppsOpenedBy(storage: Storage, who: SignedOut, now: number): readonly string[] {
  const { sql } = storage;
  const codes = sql
    .exec<RequestRow>(
      "SELECT * FROM oauth_auth_requests WHERE initiator_id = ? AND status = 'code_issued'",
      who.member,
    )
    .toArray();
  for (const row of codes)
    if (openedBy(row, row.initiator_id, who))
      sql.exec("UPDATE oauth_auth_requests SET status = 'expired', state_param = NULL WHERE id = ?", row.id);
  return appsOpenedBy(sql, who).map((row) => {
    endApp(storage, row, row.granted_by, now);
    return row.client_name;
  });
}

const isPerson = (graph: Graph, id: MemberId) => {
  const member = graph.members.get(id);
  return member?.kind === "leaf" && member.verifier === "person";
};

export interface ConnectionsHost {
  readonly storage: Storage;
  /** `https://<host>` of this kitshn. */
  issuer(): string;
  /** null: this kitshn has no `KITSHN_STORES_KEY`, so it seals nothing. */
  masterKey(): string | null;
  /** The map changed: tells the open maps and plans the alarm. */
  changed(changeId: ChangeId): void;
}

export class AppConnections {
  /** The last renewal of each connection. A restart forgets it, and nothing of it is ever stored. */
  readonly #renewals = new Map<string, { digest: string; at: number; answer: TokenAnswer }>();
  constructor(private readonly host: ConnectionsHost) {}

  private get sql() {
    return this.host.storage.sql;
  }
  private key(): string {
    const key = this.host.masterKey();
    if (key === null) throw new Error("Connected apps need KITSHN_STORES_KEY");
    return key;
  }

  /** What a person gives to an app, so that it finds the rest by itself. */
  address = () => appResource(this.host.issuer());

  /** Notes what an app asks for, so that the person can look at it. Nothing changes on the map. */
  start(request: AuthorizationRequest, person: MemberId, now: number): string {
    const id = crypto.randomUUID();
    this.host.storage.transactionSync(() => {
      this.sql.exec(
        `DELETE FROM oauth_auth_requests WHERE id IN (
           SELECT id FROM oauth_auth_requests WHERE initiator_id = ? AND status = 'proposed'
           ORDER BY created_at DESC, id LIMIT -1 OFFSET ?)`,
        person,
        OPEN_REQUESTS - 1,
      );
      this.sql.exec(
        `INSERT INTO oauth_auth_requests (id, client_id, client_name, redirect_uri, state_param, allows_refresh,
           code_challenge, initiator_id, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
        id,
        request.clientId,
        request.clientName,
        request.redirectUri,
        request.state,
        request.allowsRefresh ? 1 : 0,
        request.challenge,
        person,
        now,
        now + CONSENT_MS,
      );
    });
    return id;
  }

  /** The person said yes. `provedAt`: when they proved a passkey for it. Returns where the browser goes. */
  async approve(
    id: string,
    choice: AppChoice,
    provedAt: number | null,
    by: Opener,
    now: number,
    /** Throws if the login or the right of the person ended meanwhile. */
    stands: () => void,
  ): Promise<string | null> {
    const expiresAt = now + CODE_MS;
    const code = await sealToken("code", { id, generation: 1, expiresAt }, this.host.issuer(), this.key());
    const digest = await tokenDigest(code);
    // Nothing waits between this and the write.
    stands();
    const [row] = this.sql
      .exec<RequestRow>(
        `UPDATE oauth_auth_requests SET status = 'code_issued', choice = ?, proved_at = ?, opened_by = ?, code_hash = ?, expires_at = ?
          WHERE id = ? AND status = 'proposed' AND expires_at > ? RETURNING *`,
        JSON.stringify(choice),
        provedAt,
        JSON.stringify(by),
        digest,
        expiresAt,
        id,
        now,
      )
      .toArray();
    return row === undefined ? null : this.answer(row, { code });
  }

  deny(id: string, now: number): string | null {
    const row = requestOf(this.sql, id);
    if (row?.status !== "proposed" || row.expires_at <= now) return null;
    this.sql.exec("UPDATE oauth_auth_requests SET status = 'denied', state_param = NULL WHERE id = ?", id);
    return this.answer(row, { error: "access_denied" });
  }

  private answer(row: RequestRow, answer: { code: string } | { error: string }) {
    return answerUrl({ redirectUri: row.redirect_uri, state: row.state_param }, this.host.issuer(), answer);
  }

  private async tokens(
    id: string,
    generation: number,
    { endsAt, renews }: { readonly endsAt: number; readonly renews: boolean },
    now: number,
  ): Promise<{ readonly answer: TokenAnswer; readonly digest: string | null }> {
    const seal = (kind: "access" | "refresh", expiresAt: number) =>
      sealToken(kind, { id, generation, expiresAt }, this.host.issuer(), this.key());
    const until = Math.min(now + ACCESS_MS, endsAt);
    const access = await seal("access", until);
    // It ends with the connection, so a renewal never gives a longer one.
    const refresh = renews ? await seal("refresh", endsAt) : null;
    const body = {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor((until - now) / 1000)),
      scope: APP_SCOPE,
      ...(refresh === null ? {} : { refresh_token: refresh }),
    };
    return { answer: { status: 200, body }, digest: refresh === null ? null : await tokenDigest(refresh) };
  }

  /** The first token. The Member and its Wires come into being with it, so an app that never comes back leaves nothing. */
  async exchange(
    claim: Claim,
    code: string,
    sent: { readonly clientId: string; readonly redirectUri: string | null; readonly verifier: string },
    now: number,
  ): Promise<TokenAnswer> {
    const { sql } = this;
    const digest = await tokenDigest(code);
    const proof = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sent.verifier));
    const challenge = Buffer.from(proof).toString("base64url");
    const unknown = refuse("invalid_grant", "This code does not count any more. Connect the app again.");
    const read = () => {
      const row = requestOf(sql, claim.id);
      return row?.code_hash === digest && row.client_id === sent.clientId ? row : null;
    };
    const first = read();
    const choice = first?.choice ? (JSON.parse(first.choice) as AppChoice) : null;
    const connectionId = crypto.randomUUID();
    const renews = first?.allows_refresh === 1;
    const made = choice && (await this.tokens(connectionId, 1, { endsAt: choice.endsAt, renews }, now));
    const changes: ChangeId[] = [];
    const answer = this.host.storage.transactionSync((): TokenAnswer => {
      const row = read();
      if (row?.status === "completed") {
        // Somebody else has this code too, and one of the two is not the app.
        if (row.connection_id !== null) endConnection(sql, row.connection_id, "code twice", now);
        return unknown;
      }
      if (row?.status !== "code_issued" || !choice || !made || row.expires_at <= now) return unknown;
      if (pauseModeOf(sql) !== "off") return again("kitshn is paused, so no app connects now.");
      const close = (answer: TokenAnswer) => {
        sql.exec(
          "UPDATE oauth_auth_requests SET status = 'expired', state_param = NULL WHERE id = ?",
          row.id,
        );
        return answer;
      };
      if (
        (sent.redirectUri !== null && sent.redirectUri !== row.redirect_uri) ||
        challenge !== row.code_challenge
      )
        return close(unknown);
      const person = row.initiator_id;
      const graph = loadGraph(sql);
      const proved = row.proved_at !== null && now - row.proved_at <= ACCESS_WINDOW_MS;
      const wires = appWires(choice, person);
      if (!isPerson(graph, person) || mayGive(graph, person, wires, proved, now) !== "yes")
        return close(refuse("invalid_grant", "Your access changed meanwhile. Connect the app again."));

      // The same app of the same person signs in again, as a person does: its Member stays, with the Wires that it has.
      const known = connectedBefore(sql, row);
      const memberId = known?.member_id ?? (crypto.randomUUID() as MemberId);
      const writer = new Writer(sql);
      if (known === null)
        writer.member(memberId, {
          member: {
            id: memberId,
            kind: "leaf",
            verifier: "oauth",
            externalId: memberId,
            body: { name: row.client_name },
          },
          memberIds: [],
        });
      const has = [...graph.wires.values()].filter(({ who }) => who === memberId);
      for (const wire of wires) {
        const same = has.some((each) => canonicalJson({ ...each, ...wire }) === canonicalJson(each));
        const id = crypto.randomUUID();
        if (!same) writer.wire(id, { id, ...wire, ops: wire.ops && [...wire.ops], who: memberId });
      }
      keepName(sql, memberId, row.client_name, now);
      const summary: ChangeSummary = `oauth.connect ${memberId} ${choice.cardIds.length} ${row.client_name}`;
      if (writer.patch.length > 0)
        changes.push(
          commit(
            sql,
            writer,
            { memberId: person, gives: "oauth.connect" },
            summary,
            now,
            null,
            CONNECTED,
            memberId,
          ),
        );
      if (known !== null) {
        endConnection(sql, known.id, "signed in again", now);
        sql.exec("UPDATE oauth_connections SET member_id = NULL WHERE id = ?", known.id);
      }
      sql.exec(
        `INSERT INTO oauth_connections (id, client_id, client_name, redirect_host, member_id, granted_by, state,
           generation, refresh_hash, renewed_at, created_at, expires_at, opened_by)
         VALUES (?, ?, ?, ?, ?, ?, 'connected', 1, ?, ?, ?, ?, ?)`,
        connectionId,
        row.client_id,
        row.client_name,
        new URL(row.redirect_uri).host,
        memberId,
        person,
        made.digest,
        now,
        now,
        choice.endsAt,
        row.opened_by,
      );
      // The digest of the code stays until the sweep, so that a second one is recognized.
      sql.exec(
        "UPDATE oauth_auth_requests SET status = 'completed', connection_id = ?, state_param = NULL WHERE id = ?",
        connectionId,
        row.id,
      );
      return made.answer;
    });
    for (const changeId of changes) this.host.changed(changeId);
    return answer;
  }

  /**
   * A new pair of tokens for the old one. For `REPEAT_MS` the old one gets the same answer again, because an answer can
   * get lost and two parts of an app can renew at once. Later, two different programs hold it, and nobody can say which
   * one is the app. So the connection ends.
   */
  async renew(claim: Claim, token: string, clientId: string, now: number): Promise<TokenAnswer> {
    const { sql } = this;
    const digest = await tokenDigest(token);
    const current = () => {
      const row = connectionOf(sql, claim.id);
      return row?.state === "connected" && row.expires_at > now && row.client_id === clientId ? row : null;
    };
    const repeated = () => {
      const last = this.#renewals.get(claim.id);
      return last?.digest === digest && now - last.at <= REPEAT_MS ? last.answer : null;
    };
    const row = current();
    if (row === null) return ended();
    const known = repeated();
    if (known !== null) return known;
    // A restart forgot the answer, and nobody can say whether it arrived. So the app gets the next pair.
    const forgotten =
      claim.generation === row.generation - 1 &&
      now - row.renewed_at <= REPEAT_MS &&
      !this.#renewals.has(row.id);
    if (forgotten || (claim.generation === row.generation && row.refresh_hash === digest)) {
      const generation = row.generation + 1;
      const next = await this.tokens(row.id, generation, { endsAt: row.expires_at, renews: true }, now);
      const won = sql.exec(
        `UPDATE oauth_connections SET generation = ?, refresh_hash = ?, renewed_at = ?
          WHERE id = ? AND state = 'connected' AND generation = ? AND refresh_hash = ?`,
        generation,
        next.digest,
        now,
        row.id,
        row.generation,
        row.refresh_hash,
      );
      if (won.rowsWritten > 0) {
        for (const [id, { at }] of this.#renewals) if (now - at > REPEAT_MS) this.#renewals.delete(id);
        this.#renewals.set(row.id, { digest, at: now, answer: next.answer });
        return next.answer;
      }
    }
    // Another renewal with the same token was faster.
    const after = current();
    if (after === null) return ended();
    const faster = repeated();
    if (faster !== null) return faster;
    endConnection(sql, after.id, "renewal twice", now);
    return ended();
  }

  /** The Member that calls with this access token now, or null. It reads one row and no map. */
  caller(claim: Claim, now: number): { readonly memberId: MemberId; readonly current: () => boolean } | null {
    const { sql } = this;
    const stands = () => {
      const row = connectionOf(sql, claim.id);
      return row?.state === "connected" && row.member_id !== null && row.expires_at > Date.now() ? row : null;
    };
    const row = stands();
    // The token before the last renewal still counts until its end: calls that are on their way hold it.
    if (row === null || ![row.generation, row.generation - 1].includes(claim.generation)) return null;
    if (row.last_used_at === null || now - row.last_used_at >= USE_MS)
      sql.exec("UPDATE oauth_connections SET last_used_at = ? WHERE id = ?", now, row.id);
    const memberId = row.member_id!;
    return { memberId, current: () => stands()?.member_id === memberId };
  }

  /** The app disconnects itself (RFC 7009). Whatever it sends, the answer is the same. */
  revoke(claim: Claim, clientId: string | null, now: number): void {
    const row = connectionOf(this.sql, claim.id);
    if (row?.state !== "connected" || (clientId !== null && clientId !== row.client_id)) return;
    // Whoever holds a token that was spent long ago need not be the app.
    if (claim.generation < row.generation - 1) return;
    const changeId = endApp(this.host.storage, row, row.member_id ?? row.granted_by, now);
    if (changeId !== null) this.host.changed(changeId);
  }
}
