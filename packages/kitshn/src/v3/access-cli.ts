import { decodeOpInput } from "@kitshn/core";
import {
  canonicalJson,
  parseWireRequirements,
  type BuiltinOutput,
  type CardId,
  type Wire,
} from "@kitshn/core/client";
import { fail } from "../cli-error.ts";
import {
  executeAccess,
  parseAccess,
  type AccessFlags,
  type AccessMutation,
  type AccessReview,
} from "./access.ts";
import { askLink, type OpClient } from "./client.ts";
import { EXIT, callData, dataOf, isRecord, safeText, type CliIo } from "./common.ts";
import { discoverySupport, passiveState, supportsPassive } from "./discover.ts";
import type { McpTarget } from "./tool.ts";

type Access = BuiltinOutput<"state.access">;
type Card = Extract<Access, { kind: "card" }>;
type Impact = Exclude<Access, Card | { kind: "room" }>;
type Audience = Pick<Card, "grants" | "site">;

function wireRecord(view: Record<string, unknown>): Wire {
  if ("requirements" in view) return fail("Review this Wire’s requirements on the map before editing it.");
  // Decode only the Wire fields. Display names and future view fields never enter a reviewed write.
  try {
    const { wireId, ...fields } = decodeOpInput("wire.set", { ...view, wireId: view["id"] });
    if (wireId) return { id: wireId, ...fields };
  } catch {
    /* No partial predecessor can be used for a replacement. */
  }
  return fail("The visible Wire is incomplete.");
}

function asInput({ id, ...fields }: Card["wires"][number]) {
  return { ...fields, wireId: id };
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

function reviewOf(mutation: AccessMutation, impact: Impact, wires: readonly Wire[]): AccessReview<Impact> {
  const { kind } = impact;
  if (kind === "blocked" || kind === "unavailable") return { status: kind, impact };
  const proposal = mutation.op === "wire.set" ? mutation.input : null;
  const cardId = proposal?.targetId ?? mutation.before?.targetId;
  if (
    !["direct", "approval", "caller-proof"].includes(kind) ||
    !same(impact.previous, mutation.before) ||
    !same(impact.proposed, proposal) ||
    !Array.isArray(impact.targets) ||
    !impact.targets.some(({ target }) => target.targetKind === "card" && target.targetId === cardId) ||
    !impact.targets.every((t) => Array.isArray(t.current?.grants) && Array.isArray(t.resulting?.grants)) ||
    !Array.isArray(impact.effects) ||
    (proposal && !Array.isArray(impact.pendingProposals)) ||
    (kind === "approval" && !impact.approverId)
  )
    return fail("The server did not review this exact Wire change.");
  if (impact.pendingProposals?.length) return { status: "pending", impact };
  if (
    proposal &&
    wires.some(
      (w) =>
        same({ ...asInput(w), wireId: proposal.wireId }, proposal) &&
        (!proposal.wireId || w.id === proposal.wireId),
    )
  )
    return { status: "unchanged", impact };
  return { status: kind === "caller-proof" ? "proof" : kind, impact };
}

function conditions(w: Omit<Card["wires"][number], "id" | "targetKind" | "targetId">) {
  const conditions =
    "requirements" in w
      ? parseWireRequirements(w.requirements).map((row) => {
          switch (row.kind) {
            case "approval":
              return "approval by " + row.memberId;
            case "signed-check":
              return (
                "signed check " +
                row.predicate +
                " for " +
                row.subject +
                " by " +
                row.issuers.join(" or ") +
                " " +
                canonicalJson(row.parameters)
              );
            case "verification": {
              const age = row.maxAgeMs ?? ("defaultAgeMs" in w ? w.defaultAgeMs : undefined);
              const duration =
                age === 0
                  ? "every time"
                  : typeof age === "number"
                    ? "within " + age + " ms"
                    : "installation default";
              return "verify via " + row.methods.join(" or ") + " · " + duration;
            }
          }
        })
      : [
          w.asks ? "approval by " + w.asks : "no approver",
          w.needsPasskey ? "passkey required" : "no passkey required",
        ];
  return [
    w.who,
    w.level,
    w.ops?.join(", ") ?? "unrestricted",
    ...(conditions.length ? conditions : ["no requirements"]),
    w.endsAt === null ? "permanent" : "until " + new Date(w.endsAt).toISOString(),
  ].join(" · ");
}
function audience(view: Audience, line: (s: string) => void) {
  if (!view.grants.length) line("  No visible effective grants.");
  for (const g of view.grants)
    line(
      `  ${g.leafId} via ${g.inherited ? "inherited " : ""}${g.on.targetKind} ${g.on.targetId} (${g.wireId ?? "new Wire"}) · ${conditions(g)}`,
    );
  const site = view.site;
  if (!site) return;
  line(
    `  Site · ${site.public ? "public" : "restricted"} · plain login ${site.plainLogin.join(", ") || "none"} · passkey login ${site.passkeyLogin.join(", ") || "none"}`,
  );
  for (const c of site.collections)
    line(
      `  ${c.name} · public read ${c.publicRead ? "yes" : "no"} · ${Object.entries(c.rules)
        .map(([op, rule]) => op + " " + rule)
        .join(", ")}`,
    );
  if (site.queries === undefined) line("  This server did not report named query access.");
  for (const q of site.queries ?? [])
    line(
      `  Query ${q.name} · requires ${q.level} · public read ${q.publicRead ? "yes" : "no"} · collection rules do not filter named SQL`,
    );
}
function scope(view: Access, line: (s: string) => void) {
  if (view.partial) line("Partial view. Hidden Wires, group members and Site policy are omitted.");
}
function showCard(view: Card, line: (s: string) => void) {
  line(`${view.name} (${view.cardId})`);
  scope(view, line);
  for (const w of [...view.wires, ...view.inheritedWires])
    line(`${w.id} on ${w.targetKind} ${w.targetId} · ${conditions(w)}`);
  line("Effective access");
  audience(view, line);
}
const blockedReasons: Record<Extract<Impact, { kind: "blocked" }>["reason"], string> = {
  paused: "The server has paused this change.",
  "missing-access": "The caller lacks access to change this Wire.",
  "above-caller": "The grant exceeds the caller’s access. Narrow the level, operations or lifetime.",
  "no-approver": "No eligible approver can authorize this change.",
  "invalid-wire": "The proposed Wire is invalid. Check the target, Member and conditions.",
  "invalid-expiry": "Choose a future expiry or explicitly select permanent access.",
  stale: "The Wire changed. Review the card again before editing it.",
  "owner-lockout": "This change would remove required owner access.",
  "caller-proof": "The caller needs a passkey. Run kitshn login --passkey and repeat with --passkey.",
};
function showReview({ status, impact }: AccessReview<Impact>, line: (s: string) => void) {
  scope(impact, line);
  if (impact.kind === "unavailable") return line("Access review unavailable.");
  if (impact.kind === "blocked") return line("Blocked. " + (blockedReasons[impact.reason] ?? impact.reason));
  if (status === "unchanged") line("An identical Wire already exists. No change submitted.");
  if (status === "pending") line("This proposal already awaits approval.");
  if (impact.kind === "caller-proof")
    line("Caller proof required. Sign in with kitshn login --passkey and repeat with --passkey.");
  const gate = impact.kind === "caller-proof" ? impact.afterProof : impact;
  if (gate?.kind === "direct")
    line(
      impact.kind === "caller-proof"
        ? "After proof, the change can run directly."
        : "The caller can make this change directly.",
    );
  if (gate?.kind === "approval")
    line(
      `Approval required from ${gate.approverId}${gate.oneUse ? " for this proposal only" : ""}${gate.approverNeedsPasskey ? " with a passkey" : ""}.`,
    );
  if (impact.previous) line("Previous " + impact.previous.id + " · " + conditions(impact.previous));
  line(impact.proposed ? "Proposed · " + conditions(impact.proposed) : "Remove this Wire.");
  for (const effect of impact.effects) line(effect);
  for (const t of impact.targets) {
    line("Current access on " + t.target.targetId);
    audience(t.current, line);
    line("Projected access on " + t.target.targetId);
    audience(t.resulting, line);
  }
}

export async function access(
  client: OpClient,
  mcp: McpTarget,
  io: CliIo,
  args: readonly string[],
  flags: AccessFlags & { json?: boolean },
) {
  const command = parseAccess(args, flags);
  const support = await discoverySupport(mcp);
  if (!supportsPassive(support, "state.access"))
    return fail("This server does not advertise passive state.access.");
  const state = await passiveState(client, support);
  const wires = state.wireViews
    .filter((w) => (command.kind === "edit" || command.kind === "revoke") && w["id"] === command.wireId)
    .map(wireRecord);
  const line = (text: string) => {
    if (!flags.json) io.out(safeText(text));
  };
  async function read(input: object) {
    const view = await callData(client, "state.access", { _passive: true, ...input });
    if (!isRecord(view) || view["caller"] !== state.viewerId || typeof view["partial"] !== "boolean")
      return fail("The access response did not match the caller.");
    return view as Access;
  }
  async function lookup(cardId: CardId) {
    const view = await read({ cardId });
    if (
      view.kind !== "card" ||
      view.cardId !== cardId ||
      !Array.isArray(view.wires) ||
      !Array.isArray(view.inheritedWires) ||
      !Array.isArray(view.grants)
    )
      return fail("Access to this card is unavailable.");
    return view;
  }
  const result = await executeAccess(command, {
    client,
    state: { ...state, wires },
    lookup,
    async review(mutation) {
      const { op, input, before } = mutation;
      const impact = await read({ call: { op, input }, ...(before && { expectedWire: before }) });
      if (impact.kind === "card" || impact.kind === "room") return fail("Missing Wire review.");
      const relevant =
        mutation.op === "wire.set" && mutation.before === null
          ? state.wireViews.filter((w) => w["targetId"] === mutation.input.targetId).map(wireRecord)
          : wires;
      const review = reviewOf(mutation, impact, relevant);
      line(state.viewerId + " on " + new URL(client.server).origin);
      showReview(review, line);
      return review;
    },
  });
  const finish = (code: number, extra: object = {}) => {
    if (flags.json) io.out(JSON.stringify({ ...result, ...extra }, null, 2));
    return code;
  };
  if (result.kind === "lookup") {
    line(result.viewerId + " on " + result.server);
    showCard(result.view, line);
    return finish(EXIT.ok);
  }
  if (result.kind === "review") {
    const { status, impact } = result.review;
    if (status === "pending" && "pendingProposals" in impact) {
      const links = impact.pendingProposals!.map((id) => askLink(client.server, id));
      links.forEach(line);
      return finish(EXIT.asked, { links });
    }
    if (command.kind !== "lookup" && command.preview) line("Preview only. Nothing submitted.");
    return finish(
      status === "direct" || status === "approval" || status === "unchanged" ? EXIT.ok : EXIT.failed,
    );
  }
  line("Request " + result.requestId);
  if (result.kind === "unknown") {
    io.err(
      "Wire outcome unknown. Check command.status with request ID " + result.requestId + " before retrying.",
    );
    return finish(EXIT.failed);
  }
  const { answer, mutation } = result;
  if (!answer.ok) {
    if ("askId" in answer) {
      const { continuation: _, ...pending } = answer;
      finish(EXIT.asked, { answer: pending, link: askLink(client.server, answer.askId) });
    } else finish(EXIT.failed);
    dataOf(client, mutation.op, answer);
    return EXIT.failed;
  }
  const cardId = (mutation.op === "wire.set" ? mutation.input.targetId : mutation.before.targetId) as CardId;
  line("Wire change " + answer.data.changeId + " committed on " + cardId + ".");
  let observed: Card;
  try {
    observed = await lookup(cardId);
  } catch {
    io.err(
      "Wire change committed. Could not verify access. Check kitshn access " +
        safeText(cardId) +
        " before retrying.",
    );
    return finish(EXIT.failed, { verification: "unavailable" });
  }
  const wireId = "wireId" in answer.data ? answer.data.wireId : null;
  const complete = observed.directWiresComplete === true || !observed.partial;
  const wireConfirmed =
    mutation.op === "wire.delete"
      ? complete && !observed.wires.some((w) => w.id === mutation.input.wireId)
      : wireId !== null &&
        (mutation.input.wireId === null || mutation.input.wireId === wireId) &&
        observed.wires.some((w) => w.id === wireId && same(asInput(w), { ...mutation.input, wireId: w.id }));
  const { impact } = result.review;
  const projected =
    "targets" in impact &&
    impact.targets.find((t) => t.target.targetKind === "card" && t.target.targetId === cardId);
  const changedId = mutation.input.wireId ?? wireId;
  // A new grant has no ID until it commits. Compare only this Wire's effective grants,
  // so a concurrent change on an unrelated Wire does not invalidate the observation.
  const grants = (view: Audience, id: string | null) =>
    view.grants
      .filter((g) => g.wireId === id)
      .map((g) => canonicalJson({ ...g, wireId: changedId }))
      .sort();
  const verified =
    wireConfirmed &&
    projected &&
    same(grants(projected.resulting, mutation.input.wireId), grants(observed, changedId));
  line("Observed access");
  showCard(observed, line);
  if (!complete && changedId && !observed.wires.some((w) => w.id === changedId)) {
    io.err(
      "Wire change committed. Your view does not show all direct Wires. Ask a card controller to verify access before retrying.",
    );
    return finish(EXIT.failed, { verification: "partial", observed });
  }
  if (!verified) io.err("Wire change committed. The visible card does not confirm the projected access.");
  else line("Verified the Wire and its visible effective grants.");
  return finish(verified ? EXIT.ok : EXIT.failed, {
    verification: verified ? "verified" : "unconfirmed",
    observed,
  });
}
