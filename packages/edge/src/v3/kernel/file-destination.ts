import { createHmac } from "node:crypto";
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
} from "@kitshn/core";
import { PluginError, type PluginCaller } from "../plugins/contract.ts";
import { loadGraph } from "./graph.ts";
import { hasLibrary, libraryUpload } from "./library.ts";

/** A caller-scoped read. Only the opaque binding leaves the authority, never the audience or its identities. */
export function fileDestination(sql: SqlStorage, host: string | null, secret: string | null) {
  return (cardId: CardId, caller: PluginCaller, now: number) => {
    const graph = loadGraph(sql);
    const card = graph.cards.get(cardId);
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
    if (!card || caller.memberId === EVERYONE_MEMBER_ID || caller.preview || decision.verdict === "refuse")
      throw new PluginError("refused", "File destination unavailable for this caller.");
    const upload = libraryUpload(sql, cardId, host);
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
    if (!secret || !upload.address)
      return unsupported("This installation cannot verify the imported file address.");
    const aliases = sql
      .exec("SELECT name FROM library_addresses WHERE kind='file' AND item_id=? ORDER BY rowid", cardId)
      .toArray()
      .map((row) => row["name"]);
    const binding = createHmac("sha256", secret)
      .update("kitshn:file-destination:v1\n")
      .update(
        canonicalJson({
          cardId,
          caller: caller.memberId,
          address: upload.address,
          aliases,
          revision: upload.revision,
          roomId: card.roomId,
          placeId: card.placeId,
          workload: card.capabilities.workload,
          grants: effectiveAudience(graph, target, now).grants,
        }),
      )
      .digest("hex");
    return { kind: "imported" as const, cardId, address: upload.address, revision: upload.revision, binding };
  };
}
