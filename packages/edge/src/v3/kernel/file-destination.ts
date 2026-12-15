import { createHmac, hkdfSync } from "node:crypto";
import {
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  workloadDriver,
  siteFile,
  canonicalJson,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  type CardId,
  type Graph,
  type Card,
} from "@kitshn/core";
import { PluginError, type PluginCaller } from "../plugins/contract.ts";
import { loadGraph } from "./graph.ts";
import { hasLibrary, libraryAliases, libraryUpload } from "./library.ts";

import { cardHostnames } from "./hosts.ts";

// Client bindings and approval rechecks must cover the same changeable destination facts.
export function fileSnapshot(
  sql: SqlStorage,
  graph: Graph,
  card: Card,
  file: NonNullable<ReturnType<typeof libraryUpload>>,
  now: number,
) {
  return {
    cardId: card.id,
    roomId: card.roomId,
    placeId: card.placeId,
    workload: card.capabilities.workload,
    revision: file.revision,
    key: file.key,
    fileName: file.fileName,
    aliases: libraryAliases(sql, card.id),
    hosts: cardHostnames(card),
    grants: effectiveAudience(graph, cardTarget(card.id), now).grants,
  };
}

/** A caller-scoped read. Only the opaque binding leaves the authority, never the audience or its identities. */
export function fileDestination(sql: SqlStorage, host: string | null, secret: string | null) {
  const key = secret ? new Uint8Array(hkdfSync("sha256", secret, "", "kitshn file destination", 32)) : null;
  return (cardId: CardId, caller: PluginCaller, now: number) => {
    const graph = loadGraph(sql);
    const card = graph.cards.get(cardId);
    const denied = () => new PluginError("refused", "File destination unavailable for this caller.");
    if (
      !card ||
      caller.memberId === EVERYONE_MEMBER_ID ||
      caller.preview ||
      graph.members.get(caller.memberId)?.kind !== "leaf"
    )
      throw denied();
    const target = cardTarget(cardId);
    const decision = evaluateRule(
      graph,
      {
        caller: caller.memberId,
        passkey: caller.passkey === true,
        requirements: [{ ...target, op: "files.publish", level: "control" }],
      },
      now,
    );
    if (decision.verdict === "refuse" && (decision.reason !== "missing" || !decision.passkeyHelps))
      throw denied();
    const upload = libraryUpload(sql, cardId, host);
    if (decision.verdict === "refuse") {
      const proved = evaluateRule(
        graph,
        {
          caller: caller.memberId,
          passkey: true,
          requirements: [{ ...target, op: "files.publish", level: "control" }],
        },
        now,
      );
      if (proved.verdict === "ask" && (!upload?.address || !key)) throw denied();
      throw new PluginError("passkey", "Sign in with a passkey before reviewing this file destination.");
    }
    const unsupported = (reason: string) => ({ kind: "unsupported" as const, cardId, reason });
    if (!upload) {
      if (
        hasLibrary(sql) &&
        sql.exec("SELECT 1 FROM library WHERE id=? AND kind='page'", cardId).toArray().length
      )
        return unsupported("Imported pages cannot be replaced through file uploads.");
      if (card.placeId !== PLACE_EDGE_ID || workloadDriver(card) !== "site")
        return unsupported("Use the target's deployment workflow. Machine Sites use release.deploy.");
      if (siteFile(card) === null)
        return unsupported("A mutable Site requires an object path. Immutable Sites use release.deploy.");
      return { kind: "ordinary" as const, cardId };
    }
    if (
      card.placeId !== PLACE_EDGE_ID ||
      workloadDriver(card) !== "site" ||
      siteFile(card) !== upload.fileName
    )
      return unsupported("The imported file no longer matches the Site.");
    if (!key || !upload.address)
      return unsupported("This installation cannot verify the imported file address.");

    const binding = createHmac("sha256", key)
      .update("kitshn:file-destination:v1\n")
      .update(
        canonicalJson({
          ...fileSnapshot(sql, graph, card, upload, now),
          caller: caller.memberId,
          address: upload.address,
        }),
      )
      .digest("hex");
    return { kind: "imported" as const, cardId, address: upload.address, revision: upload.revision, binding };
  };
}
