import {
  cardTarget,
  roomTarget,
  evaluateRule,
  PLACE_EDGE_ID,
  type AskId,
  type CardId,
  type ReleaseProgress,
} from "@kitshn/core";
import { PluginError, type PluginCaller } from "../plugins/contract.ts";
import { loadGraph } from "./graph.ts";
import { activeSiteRevision, type ReleaseRow } from "./release-store.ts";
import { getAsk } from "../db/store.ts";
import { decodeSpec } from "./asks.ts";
import { releasePrincipal, type Draft, type DropRow } from "./site-drop.ts";

type Query = { cardId?: CardId; requestId?: string };
export function inspectReleases(
  sql: SqlStorage,
  caller: PluginCaller,
  input: Query,
  reference: string | null,
) {
  if (caller.cause || caller.preview) return [];
  const graph = loadGraph(sql);
  const result: ReleaseProgress[] = [];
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
      ? (JSON.parse(row.plan) as {
          principal?: string;
          mapDrop?: boolean;
          automatic?: { host: string };
          preview: boolean;
          repoId: string | null;
          placeId: CardId;
          approvalId: AskId | null;
          cancelled?: boolean;
          roomId: string;
        })
      : null;
    if (
      plan &&
      (plan.preview !== caller.preview || plan.repoId !== (caller.oidcRepoId ?? null) || plan.cancelled)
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
    if (verdict.verdict === "refuse") {
      if ((draft || plan?.mapDrop) && verdict.reason === "missing" && verdict.passkeyHelps) {
        if (input.requestId) throw new PluginError("passkey", "Confirm with your passkey to continue.");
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
    const askId = (row ? plan?.approvalId : drop?.ask_id) as AskId | null;
    if (row && !row.current && row.state !== "staging" && row.state !== "activating") state = "superseded";
    else if (card && card.roomId !== (drop?.room ?? plan?.roomId)) state = "changed";
    else if (draft && cardId && !row?.current && activeSiteRevision(sql, cardId) !== "") state = "superseded";
    else if (askId && !row?.current) {
      const ask = getAsk(sql, askId);
      if (ask?.state === "denied") state = "denied";
      else if (!ask || ask.expiresAt <= Date.now()) state = "expired";
      else if (decodeSpec(ask.spec).usedAt !== null) state = "changed";
    }
    if (!input.requestId && (state === "confirmed" || state === "superseded")) return;
    result.push({
      cardId,
      requestId,
      revision: row?.revision ?? null,
      state,
      askId,
      source:
        draft?.siteDrop.source ??
        (plan?.repoId ? "workflow" : plan?.placeId === PLACE_EDGE_ID ? "client" : "machine"),
      name: card?.name ?? draft!.name,
      total: draft?.siteDrop.files.length ?? 0,
      routedAt: row?.routed_at ?? null,
      manifestDigest: row?.manifest ?? null,
      ...(input.requestId && draft ? { draft } : {}),
      ...(draft?.siteDrop.addressReview
        ? {
            destination: {
              public: draft.siteDrop.addressReview.confirmedPublic,
              host: draft.siteDrop.addressReview.automatic ?? draft.siteDrop.hostname,
            },
          }
        : plan?.mapDrop && plan.automatic
          ? { destination: { public: true, host: plan.automatic.host } }
          : {}),
    });
  }
  for (const drop of sql.exec<DropRow>(
    "SELECT * FROM site_drops WHERE caller=? AND draft IS NOT NULL AND (? IS NULL OR request_id=?) AND (? IS NULL OR card_id=?) ORDER BY created DESC LIMIT 50",
    member,
    input.requestId ?? null,
    input.requestId ?? null,
    input.cardId ?? null,
    input.cardId ?? null,
  )) {
    const row = sql
      .exec<ReleaseRow>(
        "SELECT revision,card_id,caller,request_id,manifest,state,current,plan,routed_at FROM site_releases WHERE caller=? AND card_id=? AND request_id=?",
        member,
        drop.card_id,
        drop.request_id,
      )
      .toArray()[0];
    add(row, drop);
  }
  for (const row of sql.exec<ReleaseRow>(
    "SELECT revision,card_id,caller,request_id,manifest,state,current,plan,routed_at FROM site_releases WHERE caller=? AND (? IS NULL OR request_id=?) AND (? IS NULL OR card_id=?) AND (? IS NOT NULL OR state!='confirmed') ORDER BY revision DESC LIMIT 50",
    member,
    input.requestId ?? null,
    input.requestId ?? null,
    input.cardId ?? null,
    input.cardId ?? null,
    input.requestId ?? null,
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
      .exec<{ id: AskId; expires_at: number; state: string }>(
        "SELECT id,expires_at,state FROM asks WHERE caller=? AND shape='release.deploy' AND json_extract(spec,'$.releaseRequest')=? ORDER BY created_at DESC LIMIT 1",
        member,
        reference,
      )
      .toArray()[0];
    if (ask)
      result.push({
        cardId: input.cardId,
        requestId: input.requestId,
        revision: null,
        state: ask.state === "denied" ? "denied" : ask.expires_at <= Date.now() ? "expired" : "deploy",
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
