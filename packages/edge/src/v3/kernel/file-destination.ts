import { createHmac, hkdfSync } from "node:crypto";
import {
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  workloadDriver,
  siteFile,
  canonicalJson,
  capabilityConfig,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  type CardId,
  type Graph,
  type Card,
} from "@kitshn/core";
import { PluginError, type PluginCaller } from "../plugins/contract.ts";
import { loadGraph } from "./graph.ts";
import { hasLibrary, libraryAliases, libraryUpload, singleFileKey } from "./library.ts";
import { objectExists, siteFileState } from "./site-file.ts";
import { FilesData, siteHostnames } from "../plugins/files.ts";
import { Option, Schema } from "effect";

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

function isImportedPage(sql: SqlStorage, cardId: string) {
  return (
    hasLibrary(sql) &&
    sql.exec("SELECT 1 FROM library WHERE id=? AND kind='page'", cardId).toArray().length > 0
  );
}

/** An ordinary single-file edge Site. Its revision counts the writes through this Worker. */
function ordinarySnapshot(sql: SqlStorage, graph: Graph, card: Card, now: number) {
  const fileName = siteFile(card);
  if (
    fileName === null ||
    card.placeId !== PLACE_EDGE_ID ||
    workloadDriver(card) !== "site" ||
    isImportedPage(sql, card.id)
  )
    return null;
  return {
    kind: "ordinary",
    cardId: card.id,
    roomId: card.roomId,
    placeId: card.placeId,
    workload: card.capabilities.workload,
    revision: siteFileState(sql, card.id).revision,
    key: singleFileKey(sql, card.id, fileName),
    fileName,
    hosts: cardHostnames(card),
    grants: effectiveAudience(graph, cardTarget(card.id), now).grants,
  };
}

/** The reviewed facts of a verified upload destination, or null when the card supports none. */
export function destinationSnapshot(sql: SqlStorage, graph: Graph, card: Card, now: number) {
  const file = libraryUpload(sql, card.id, null);
  return file ? fileSnapshot(sql, graph, card, file, now) : ordinarySnapshot(sql, graph, card, now);
}

const EXISTING_ORDINARY =
  "This file already has content. A one-time approval can publish only a file's first version, and cannot replace it. Request temporary control limited to files.publish on this card.";

type BucketList = Parameters<typeof objectExists>[0];

/** A caller-scoped read. Only the opaque binding leaves the authority, never the audience or its identities. */
export function fileDestination(
  sql: SqlStorage,
  host: string | null,
  secret: string | null,
  files: () => BucketList | null = () => null,
) {
  const key = secret ? new Uint8Array(hkdfSync("sha256", secret, "", "kitshn file destination", 32)) : null;
  const sign = (facts: object) =>
    createHmac("sha256", key!)
      .update("kitshn:file-destination:v1\n")
      .update(canonicalJson(facts))
      .digest("hex");
  // A read of R2 between two synchronous evaluations. The second one decides with the presence it observed.
  return async (cardId: CardId, caller: PluginCaller, now: number) => {
    const first = evaluate(cardId, caller, now, undefined);
    if (first.kind !== "probe") return first;
    const settled = evaluate(cardId, caller, now, await objectExists(first.bucket, first.key));
    if (settled.kind === "probe") throw new PluginError("refused", "File destination changed. Retry.");
    return settled;
  };
  function evaluate(cardId: CardId, caller: PluginCaller, now: number, present: boolean | undefined) {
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
      if (proved.verdict === "ask" && (!key || (upload && !upload.address))) throw denied();
      throw new PluginError("passkey", "Sign in with a passkey before reviewing this file destination.");
    }
    const unsupported = (reason: string) => ({ kind: "unsupported" as const, cardId, reason });
    if (!upload) {
      if (isImportedPage(sql, cardId))
        return unsupported("Imported pages cannot be replaced through file uploads.");
      if (card.placeId !== PLACE_EDGE_ID || workloadDriver(card) !== "site")
        return unsupported("Use the target's deployment workflow. Machine Sites use release.deploy.");
      const fileName = siteFile(card);
      if (fileName === null)
        return unsupported("A mutable Site requires an object path. Immutable Sites use release.deploy.");
      const snapshot = ordinarySnapshot(sql, graph, card, now)!;
      // Direct access keeps the unbound path that older clients use.
      const plain = { kind: "ordinary" as const, cardId };
      const bucket = files();
      if (!key || !bucket)
        return decision.verdict === "run"
          ? plain
          : unsupported(
              "This installation cannot verify uploaded bytes. Ask an approver to upload the file.",
            );
      // An active pointer is never a new file, even after a rename. Do not treat a failed storage read as absence.
      if (siteFileState(sql, cardId).active !== null)
        return decision.verdict === "run" ? plain : unsupported(EXISTING_ORDINARY);
      if (present === undefined) return { kind: "probe" as const, key: snapshot.key, bucket };
      if (present) return decision.verdict === "run" ? plain : unsupported(EXISTING_ORDINARY);
      const data = Option.getOrNull(
        Schema.decodeUnknownOption(FilesData)(capabilityConfig(card, "workload")),
      );
      const [hostname] = data ? siteHostnames(data) : [];
      const address = hostname ? `https://${hostname}/${encodeURIComponent(fileName)}` : undefined;
      const binding = sign({ ...snapshot, caller: caller.memberId, ...(address ? { address } : {}) });
      return {
        kind: "ordinary" as const,
        cardId,
        revision: snapshot.revision,
        binding,
        ...(address ? { address } : {}),
      };
    }
    if (
      card.placeId !== PLACE_EDGE_ID ||
      workloadDriver(card) !== "site" ||
      siteFile(card) !== upload.fileName
    )
      return unsupported("The imported file no longer matches the Site.");
    if (!key || !upload.address)
      return unsupported("This installation cannot verify the imported file address.");

    const binding = sign({
      ...fileSnapshot(sql, graph, card, upload, now),
      caller: caller.memberId,
      address: upload.address,
    });
    return { kind: "imported" as const, cardId, address: upload.address, revision: upload.revision, binding };
  }
}
