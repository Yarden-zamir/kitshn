import { allOf } from "./passes.ts";
import {
  cardTarget,
  roomTarget,
  PLACE_EDGE_ID,
  type AskId,
  type CardId,
  type ReleaseProgress,
  type Requirement,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { PluginError, type PluginCaller } from "../plugins/contract.ts";
import type { DeployPluginConfig } from "./deploy.ts";
import { pauseModeOf, askableVerdict, reusable } from "./op.ts";
import { pageConsent } from "./page.ts";
import { loadGraph } from "./graph.ts";
import {
  PLAN_JSON,
  activeSiteRevision,
  keepsRoute,
  startEnds,
  storedPlan,
  type ReleaseRow,
} from "./release-store.ts";
import { getAsk } from "../db/store.ts";
import { decodeSpec } from "./asks.ts";
import { endOf } from "./ask-state.ts";
import { dropMatches, requestOfDrop, releasePrincipal, type Draft, type DropRow } from "./site-drop.ts";

type Query = { cardId?: CardId; requestId?: string };
export function inspectReleases(
  sql: SqlStorage,
  caller: PluginCaller,
  input: Query,
  reference: string | null,
  askKey: Uint8Array,
  config: Pick<DeployPluginConfig, "validateHostnames" | "zoneRequirements" | "combined">,
) {
  if (caller.cause || caller.preview) return [];
  const graph = loadGraph(sql);
  const result: ReleaseProgress[] = [];
  const endedByPause = (id: AskId) => {
    const ask = getAsk(sql, id);
    return ask !== null && endOf(sql, graph, ask, decodeSpec(ask.spec), Date.now()) === "paused";
  };
  /** How the request that makes a page ended, or null while it is open or its approvals still count. */
  const endOfRequest = (id: string): ReleaseProgress["state"] | "anew" | null => {
    const [row] = sql
      .exec<{ closed: string | null; ends: number }>(
        "SELECT closed, expires_at AS ends FROM request_parents WHERE id=?",
        id,
      )
      .toArray();
    if (!row || (row.closed === null && row.ends <= Date.now()) || row.closed === "expired") return "expired";
    // A Pause ends it, also before anybody looked at it.
    if (row.closed === null) return pauseModeOf(sql) === "off" ? null : "anew";
    if (row.closed === "consumed") return config.combined?.()?.holds(allOf(id)) ? null : "changed";
    // Something that it rests on changed, or kitshn paused. The same drop asks again.
    return row.closed === "denied" ? "denied" : row.closed === "stale" ? "anew" : "changed";
  };
  /** `accepted`: a release already runs on this approval (`spendApproval`). */
  function approvalState(
    id: AskId,
    fallback: ReleaseProgress["state"],
    accepted: boolean,
  ): ReleaseProgress["state"] {
    const ask = getAsk(sql, id);
    if (!ask) return "expired";
    if (ask.state === "denied") return "denied";
    const spec = decodeSpec(ask.spec);
    if ((!accepted && spec.usedAt !== null) || spec.revoked || spec.superseded) return "changed";
    const now = Date.now();
    if (!accepted && ask.expiresAt <= now) return "expired";
    if (ask.state === "expired" || (ask.state === "pending" && endOf(sql, graph, ask, spec, now) !== null))
      return "changed";
    if (
      ask.state === "approved" &&
      !reusable(graph, ask, spec.requirements, now, { callerProvedAt: now, accepted, started: accepted })
    )
      return "changed";
    return fallback;
  }
  const member = caller.memberId;
  const canSee = (card: CardId) =>
    graph.cards.has(card) &&
    evaluateRule(
      graph,
      {
        caller: member,
        passkey: caller.passkey ?? false,
        requirements: [{ ...cardTarget(card), level: "control", op: "release.deploy" }],
      },
      Date.now(),
    ).verdict !== "refuse";
  const matches = (card: CardId | null, id: string) =>
    (!input.cardId || card === input.cardId) && (!input.requestId || id === input.requestId);
  const seen = new Set<string>();
  function add(row: ReleaseRow | undefined, drop: DropRow | undefined) {
    const cardId = row?.card_id ?? drop?.card_id ?? null;
    const requestId = row?.request_id ?? drop!.request_id;
    if (!matches(cardId, requestId)) return;
    if (drop && drop.principal !== releasePrincipal(graph, member, drop.binding)) return;
    const draft = drop?.draft ? (JSON.parse(drop.draft) as Draft) : null;
    const card = cardId ? graph.cards.get(cardId) : null;
    if (cardId ? !card : !draft || !graph.rooms.has(draft.roomId)) return;
    const plan = row
      ? (storedPlan(row) as {
          retire?: unknown;
          finishes?: boolean;
          principal?: string;
          preview: boolean;
          repoId: string | null;
          placeId: CardId;
          approvalId: AskId | null;
          combinedId?: string;

          consentId?: AskId;
          addresses?: string[];
          requirements: Requirement[];
          askable?: Requirement[];
          /** `ended`: by the clean-up (site-prune.ts), else by its caller. */
          cancelled?: boolean | number | "ended";
          roomId: string;
        })
      : null;
    if (
      plan &&
      (plan.preview !== caller.preview ||
        plan.repoId !== (caller.oidcRepoId ?? null) ||
        (plan.cancelled && !(plan.cancelled === "ended" && input.requestId)))
    )
      return;
    if (plan?.principal && row && plan.principal !== releasePrincipal(graph, member, row.manifest)) return;
    if (!plan && caller.oidcRepoId) return;
    if (!input.requestId && row?.state === "confirmed") return;
    const key = JSON.stringify([cardId, requestId]);
    if (seen.has(key)) return;
    seen.add(key);
    const target = cardId
      ? { ...cardTarget(cardId), op: "release.deploy" }
      : { ...roomTarget(draft!.roomId), op: "card.create" };
    const verdict = evaluateRule(
      graph,
      { caller: member, passkey: caller.passkey ?? false, requirements: [{ ...target, level: "control" }] },
      Date.now(),
    );
    // The ordinary rule leaves out the share that this release runs on.
    const asksSeveral = drop && !row ? requestOfDrop(sql, drop) : null;
    const requests = plan?.combinedId || asksSeveral ? config.combined?.() : null;
    const holds = !!(row?.current
      ? requests?.readers(member, plan!.requirements)
      : asksSeveral
        ? requests?.readers(member, [{ ...target, level: "control" }])
        : requests?.holds(allOf(plan!.combinedId!)));
    if (verdict.verdict === "refuse" && !holds) {
      if (verdict.reason === "missing" && verdict.passkeyHelps) {
        if (input.requestId)
          throw new PluginError("passkey", "Confirm with your passkey to continue.", [
            { ...target, level: "control" },
          ]);
        result.push({
          requestId,
          cardId: null,
          revision: null,
          state: "locked",
          askId: null,
          source: "client",
          name: "Site deployment",
          total: 0,
          routedAt: null,
          manifestDigest: null,
        });
      }
      return;
    }
    let state: ReleaseProgress["state"] = row?.state ?? (cardId ? "deploy" : "create");
    const asked = (row ? plan?.approvalId : drop?.ask_id) as AskId | null;
    // Nothing started, so the same call with the same files asks anew.
    const ended = asksSeveral && endOfRequest(asksSeveral);
    const askId = asked && !row && (endedByPause(asked) || ended === "anew") ? null : asked;
    if (plan?.cancelled) state = "changed";
    else if (row && !row.current && row.state !== "staging" && row.state !== "activating")
      state = "superseded";
    else if (row?.current && card && row.state !== "confirmed" && !keepsRoute(sql, graph, row, Date.now()))
      state = "changed";
    else if (card && card.roomId !== (drop?.room ?? plan?.roomId)) state = "changed";
    else if (draft && cardId && !row?.current && activeSiteRevision(sql, cardId) !== "") state = "superseded";
    else if (drop && draft && !dropMatches(graph, drop, draft, askKey, card)) state = "changed";
    else if (
      row &&
      !row.current &&
      (plan!.approvalId || plan!.combinedId) &&
      startEnds(row.revision) <= Date.now()
    )
      state = "expired";
    else if (askId && !row?.current)
      state = asksSeveral
        ? ((ended as typeof state | null) ?? state)
        : approvalState(askId, state, row !== undefined);
    else if (
      cardId &&
      plan?.consentId &&
      !row?.current &&
      !pageConsent(
        sql,
        graph,
        { memberId: member, passkey: caller.passkey ?? false },
        { ...plan, consent: getAsk(sql, plan.consentId), cardId, requestId },
        Date.now(),
      )
    )
      state = "changed";
    if (draft?.siteDrop.hostname && cardId && state !== "superseded") {
      const hostnames = [draft.siteDrop.hostname];
      const zones = config.zoneRequirements?.({ cardId, hostnames }, "release.deploy") ?? [];
      const zone = askableVerdict(
        graph,
        { caller: member, passkey: caller.passkey ?? false },
        [{ ...cardTarget(cardId), level: "control", op: "release.deploy" }, ...zones],
        zones,
        Date.now(),
      );
      if (zone.verdict === "refuse" && !(zone.reason === "missing" && zone.passkeyHelps)) state = "changed";
      try {
        config.validateHostnames?.(cardId, hostnames);
      } catch (error) {
        if (!(error instanceof PluginError)) throw error;
        state = "changed";
      }
    }
    if (!input.requestId && (state === "confirmed" || state === "superseded")) return;
    result.push({
      cardId,
      requestId,
      revision: row?.revision ?? null,
      state,
      // The page is there, so nobody waits for its request any more.
      askId: asksSeveral && cardId ? null : askId,
      source:
        draft?.siteDrop.source ??
        (plan?.repoId ? "workflow" : plan?.placeId === PLACE_EDGE_ID ? "client" : "machine"),
      name: card?.name ?? draft!.name,
      total: draft?.siteDrop.files.length ?? 0,
      routedAt: row?.routed_at ?? null,
      manifestDigest: row?.manifest ?? null,
      ...(input.requestId && draft ? { draft } : {}),
    });
  }
  // Keep equality filters visible to SQLite. An exact request can use the receipt key,
  // while listing unfinished work skips the caller's entire confirmed history.
  const filters = ["caller=?"];
  const args: string[] = [member];
  if (input.requestId != null) {
    filters.push("request_id=?");
    args.push(input.requestId);
  }
  if (input.cardId != null) {
    filters.push("card_id=?");
    args.push(input.cardId);
  }
  const where = filters.join(" AND ");
  for (const drop of sql.exec<DropRow>(
    `SELECT * FROM site_drops WHERE ${where} AND draft IS NOT NULL ORDER BY created DESC LIMIT 50`,
    ...args,
  )) {
    const row = sql
      .exec<ReleaseRow>(
        "SELECT revision,card_id,caller,request_id,manifest,state,current,plan,routed_at,activated FROM site_releases WHERE caller=? AND card_id=? AND request_id=?",
        member,
        drop.card_id,
        drop.request_id,
      )
      .toArray()[0];
    add(row, drop);
  }
  // A listing omits superseded releases. Match site_visible before LIMIT.
  // Exact receipts can still describe a superseded or expired release.
  const pending =
    input.requestId == null
      ? ` AND (current=1 OR state IN ('staging','activating')) AND state!='confirmed' AND json_extract(${PLAN_JSON},'$.cancelled') IS NULL`
      : "";
  // Without a Card, SQLite would read every confirmed release of the caller to find the few unfinished ones.
  const from = args.length === 1 ? "site_releases INDEXED BY site_visible" : "site_releases";
  for (const row of sql.exec<ReleaseRow>(
    `SELECT revision,card_id,caller,request_id,manifest,state,current,plan,routed_at,activated FROM ${from} WHERE ${where}${pending} ORDER BY revision DESC LIMIT 50`,
    ...args,
  ))
    add(row, undefined);
  // Releases take precedence. The Ask may still be unused until activation.
  if (
    !result.length &&
    reference &&
    input.cardId &&
    input.requestId &&
    !sql.exec("SELECT 1 FROM site_drops WHERE caller=? AND request_id=?", member, input.requestId).toArray()
      .length &&
    canSee(input.cardId)
  ) {
    const ask = sql
      .exec<{ id: AskId }>(
        "SELECT id FROM asks WHERE caller=? AND shape='release.deploy' AND json_extract(spec,'$.releaseRequest')=? ORDER BY created_at DESC LIMIT 1",
        member,
        reference,
      )
      .toArray()[0];
    if (ask)
      result.push({
        cardId: input.cardId,
        requestId: input.requestId,
        revision: null,
        state: approvalState(ask.id, "deploy", false),
        askId: ask.id,
        source: caller.oidcRepoId ? "workflow" : "client",
        name: graph.cards.get(input.cardId)!.name,
        total: 0,
        routedAt: null,
        manifestDigest: null,
      });
  }
  return result;
}
