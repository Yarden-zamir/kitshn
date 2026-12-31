import { createHash } from "node:crypto";
import type { identityClient } from "./identity.ts";
import { decodeOpInput, EVERYONE_MEMBER_ID, isPlainWireSet } from "@kitshn/core";
import {
  canonicalJson,
  CHANGED_SINCE_READ,
  legacyConditions,
  approverText,
  normalizeWireRequirements,
  type PolicyWire,
  parseWireRequirements,
  UNSEEN_RECIPIENT,
  type BuiltinOutput,
  UNSEEN_APPROVER,
  UNSEEN_PERSON,
  isUnseenApprover,
  type CardId,
  type Wire,
  AT_PAGE,
  AT_PAGE_NAME,
} from "@kitshn/core/client";
import { fail } from "../cli-error.ts";
import {
  executeAccess,
  parseAccess,
  resolveAccess,
  type AccessCommand,
  type AccessFlags,
  type AccessMutation,
  type AccessReview,
} from "./access.ts";
import type { OpClient } from "./client.ts";
import { shareAccess } from "./access-share.ts";
import { AskedError, EXIT, askedError, callData, dataOf, isRecord, safeText, type CliIo } from "./common.ts";
import { againHint, repeatHint, exactUntil } from "./until.ts";
import { discoverySupport, passiveState, supportsPassive } from "./discover.ts";
import type { McpTarget } from "./tool.ts";

type Access = BuiltinOutput<"state.access">;
type Card = Extract<Access, { kind: "card" }>;
type Impact = Exclude<Access, Card | { kind: "room" }>;
type Audience = Pick<Card, "grants" | "site">;

function normalizedWire(w: PolicyWire | Card["wires"][number]) {
  const { id, targetId, targetKind, who, ops, level, endsAt } = w;
  const requirements =
    "requirements" in w
      ? parseWireRequirements(w.requirements)
      : normalizeWireRequirements(wireRecord({ ...w }));
  return { id, targetId, targetKind, who, ops, level, endsAt, requirements };
}

function wireRecord(view: Record<string, unknown>): Wire {
  if ("requirements" in view) return fail("Review this Wire’s requirements on the map before editing it.");
  // Decode only the Wire fields. Display names and future view fields never enter a reviewed write.
  try {
    const wire = decodeOpInput("wire.set", { ...view, wireId: view["id"] });
    if (!isPlainWireSet(wire)) return fail("Review this Wire’s requirements on the map before editing it.");
    const { wireId, ...fields } = wire;
    if (wireId) return { id: wireId, ...fields };
  } catch {
    /* No partial predecessor can be used for a replacement. */
  }
  return fail("The visible Wire is incomplete.");
}

const completeWires = (view: Card) => view.directWiresComplete === true || !view.partial;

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
              return (
                "approval by " +
                approverText(isUnseenApprover(row.memberId) ? UNSEEN_PERSON : row.memberId, row.self)
              );
            case "page":
              return "asks " + AT_PAGE_NAME;
            case "signed-check":
              return `signed check ${row.predicate} for ${row.subject} by ${row.issuers.join(" or ")} ${canonicalJson(row.parameters)}`;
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
          w.asks === AT_PAGE
            ? "asks " + AT_PAGE_NAME
            : w.asks
              ? "approval by " + approverText(w.asks, "self" in w && w.self === false ? false : undefined)
              : "no approver",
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
    `  Site · ${site.public ? "public" : "restricted"} · plain login ${site.anyLogin ? "anyone who signs in" : site.plainLogin.join(", ") || "none"} · passkey login ${site.passkeyLogin.join(", ") || "none"}`,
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
  "invalid-approver": "This Member cannot approve requests. A guest and a connected app have no such duty.",
  "invalid-expiry": "Choose a future expiry or explicitly select permanent access.",
  stale: "The Wire changed. Review the card again before editing it.",
  "owner-lockout": "This change would remove required owner access.",
  "caller-proof": "The caller needs a passkey. Run kitshn login --passkey and repeat with --passkey.",
};
function showReview(
  { status, impact }: AccessReview<Impact>,
  line: (s: string) => void,
  names: boolean | undefined,
) {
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
  if (!names) {
    const people = (view: Audience) => Map.groupBy(view.grants, ({ leafId }) => leafId);
    const strangers = ({ site }: Audience) =>
      [site?.public && "anyone on the internet", site?.anyLogin && "anyone who signs in"]
        .filter(Boolean)
        .join(" and ") || "nobody without a name";
    for (const { target, current, resulting } of impact.targets) {
      const [now, after] = [people(current), people(resulting)];
      const other = [...new Set([...now.keys(), ...after.keys()])].filter(
        (id) => !same(now.get(id) ?? [], after.get(id) ?? []),
      );
      line(
        `Who has access on ${target.targetId}: ${now.size} now, ${after.size} after. It changes for ${other.length}.`,
      );
      // A number never hides that something opens to strangers.
      if (other.includes(EVERYONE_MEMBER_ID))
        line(
          `Anyone on the internet ${after.has(EVERYONE_MEMBER_ID) ? "gets access" : "loses access"} on ${target.targetId}.`,
        );
      const [was, is] = [strangers(current), strangers(resulting)];
      if (was !== is) line(`The Site on ${target.targetId} opens to ${is}. Before: ${was}.`);
    }
    return line("Add --names to read who.");
  }
  for (const t of impact.targets) {
    line("Current access on " + t.target.targetId);
    audience(t.current, line);
    line("Projected access on " + t.target.targetId);
    audience(t.resulting, line);
  }
}

/** The command that a review was for. The server knows the review, and not which words somebody repeats it with. */
const commandKey = ({ preview: _preview, ...command }: PersonalCommand) =>
  createHash("sha256").update(canonicalJson(command)).digest("hex").slice(0, 16);

/** Whether approvals made the change of this request already, so that nothing has to go out again. */
async function isMade(client: OpClient, requestId: string): Promise<boolean> {
  const status = await client.call("command.status", { requestId });
  if (!status.ok || !isRecord(status.data)) return false;
  if (status.data["outcome"] !== "ask") return status.data["outcome"] === "confirmed";
  const asked = await callData(client, "ask.read", { askId: status.data["askId"] });
  return isRecord(asked) && isRecord(asked["nextAction"]) && asked["nextAction"]["kind"] === "done";
}

type PersonalClient = ReturnType<typeof identityClient>;
type AccessOptions = AccessFlags & { json?: boolean; intent?: string };
type PersonalCommand = Exclude<AccessCommand, { kind: "lookup" | "share" }>;

async function personalAccess(
  client: OpClient,
  identity: PersonalClient,
  person: NonNullable<Awaited<ReturnType<PersonalClient["person"]>>>,
  command: PersonalCommand,
  flags: AccessOptions,
  state: Awaited<ReturnType<typeof passiveState>>,
  selected: readonly Record<string, unknown>[],
  io: CliIo,
  line: (text: string) => void,
  lookup: (id: CardId) => Promise<Card>,
) {
  if (flags.intent !== undefined)
    return fail("Personal sharing does not support --intent. Review without it.");
  const snapshot = async () => {
    const data = await identity.sharing("snapshot", {});
    const { viewer, revision, wires } = data;
    if (
      viewer !== person.member ||
      typeof revision !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(revision) ||
      !Array.isArray(wires) ||
      wires.some((w) => !isRecord(w) || typeof w["id"] !== "string") ||
      new Set(wires.map((w) => w.id)).size !== wires.length
    )
      return fail("Invalid sharing snapshot for this login.");
    return { viewer, revision, wires: wires as PolicyWire[], writable: data.extendedWrites === true };
  };
  const source = await snapshot();
  if (!source.writable) return fail("Personal sharing is unavailable for this login. No change submitted.");
  // One UUID also gives a new Wire a stable ID in the review. The confirmation names the review that the person read, and
  // kitshn refuses the change if it would do something else by then.
  const [requestId = crypto.randomUUID(), revision = source.revision, confirmed, confirms] =
    flags.confirm?.split(".") ?? [];
  const context = {
    server: person.origin,
    installation: person.installation,
    viewerId: person.member,
    requestId,
  };
  if (flags.confirm && confirms !== commandKey(command))
    return fail(
      "This --confirm is of another command, or --until means another time by now. Nothing was sent. Preview again before confirming.",
    );
  // The same command again reads what the last approval made.
  if (flags.confirm && (await isMade(client, requestId))) {
    line("Wire change committed. Check the current access with kitshn access <card>.");
    if (flags.json) io.out(JSON.stringify({ ...context, kind: "committed", verification: "unconfirmed" }));
    return EXIT.ok;
  }
  const before = command.kind === "grant" ? undefined : source.wires.find((w) => w.id === command.wireId);
  if (
    command.kind !== "grant" &&
    (!before ||
      before.targetKind !== "card" ||
      selected.length !== 1 ||
      selected[0]?.["targetId"] !== before.targetId)
  )
    return fail(
      "You see no share with this ID on a card. kitshn access <card> lists the ones that you see. Whoever controls the card can change the others.",
    );
  const change = () => {
    if (command.kind === "revoke") return { id: command.wireId, delete: true } as const;
    const wires: Wire[] = [];
    if (before) {
      const conditions = legacyConditions(before);
      if (!conditions) return fail("Edit this Wire on the map to preserve its requirements.");
      const { id, targetKind, targetId, who, level, ops, endsAt } = before;
      wires.push(wireRecord({ id, targetKind, targetId, who, level, ops, endsAt, ...conditions }));
    }
    const mutation = resolveAccess(command, { ...state, wires });
    if (mutation.op !== "wire.set") return fail("Missing Wire proposal.");
    const { wireId, asks: _, needsPasskey: __, requirements: ___, ...scope } = mutation.input;
    return {
      ...scope,
      id: wireId ?? requestId,
      // A newly requested passkey must not silently allow another verification method.
      requirements: normalizeWireRequirements(mutation.input).map((row) =>
        row.kind === "verification" && command.change.needsPasskey === true
          ? { ...row, methods: ["access-passkey"] }
          : row,
      ),
    };
  };
  const wire = change();
  const proposal = { viewer: source.viewer, revision, requestId, wires: [wire] };
  if (!flags.confirm) {
    const review = await identity.sharing("review", proposal);
    const { effects, reviewKey, revisionProof, proposal: read } = review;
    const details = isRecord(review.details) ? review.details : {};
    // Until 3.1 a review came with a proof for the way of sharing that this command does not know any more.
    if (typeof revisionProof === "string" && revisionProof !== "none")
      return fail("This kitshn is older than your kitshn command. Nothing changed. Update kitshn first.");
    if (
      !same(read, proposal) ||
      typeof reviewKey !== "string" ||
      !/^[0-9a-f]{64}$/.test(reviewKey) ||
      !Array.isArray(effects) ||
      !effects.length ||
      effects.some((e) => typeof e !== "string" || !e.trim())
    )
      return fail("The server did not review this exact Wire change.");
    const confirm = [requestId, revision, reviewKey, commandKey(command)].join(".");
    // A span such as 1h means another time later, and so another share.
    const exact = command.kind === "revoke" ? null : exactUntil(flags.until, command.change.endsAt ?? null);
    line(person.member + " on " + person.origin + " · " + person.installation);
    for (const [at, effect] of effects.entries()) {
      line(effect);
      const detail = details[at];
      if (flags.names && typeof detail === "string") for (const text of detail.split("\n")) line("  " + text);
    }
    if (!flags.names && Object.keys(details).length > 0)
      line("Add --names to read who and what stands behind it.");
    line(
      `Nothing submitted. To accept these effects, repeat the command without --preview${exact ? `, ${exact},` : ""} and add --confirm ${confirm}`,
    );
    if (flags.json) io.out(JSON.stringify({ ...context, kind: "review", effects, details, confirm }));
    return command.preview ? EXIT.ok : EXIT.failed;
  }

  const { id: _, ...given } = "delete" in wire ? { id: wire.id } : wire;
  const [op, input] =
    "delete" in wire
      ? (["wire.delete", { wireId: wire.id }] as const)
      : (["wire.set", { ...given, wireId: before?.id ?? null }] as const);
  const reviewedWire = { viewerId: person.member, review: { proposal, reviewKey: confirmed } };
  const answer = await client.call(op, { input, reviewedWire }, { requestId });
  if (!answer.ok && "error" in answer && answer.error.message === CHANGED_SINCE_READ)
    return fail("Access changed meanwhile, and nothing was sent. Preview again before confirming.");
  const { wireId } = dataOf(client, op, answer) as { readonly wireId?: string };
  const cardId = ("delete" in wire ? before!.targetId : wire.targetId) as CardId;
  let verified = false;
  let observed: Card | undefined;
  try {
    const current = await snapshot();
    const changed = wireId ?? wire.id;
    const saved = current.wires.find((w) => w.id === changed);
    // They saw it before, so that it is gone is the proof.
    if ("delete" in wire) verified = !saved;
    observed = await lookup(cardId);
    const visible = observed.wires.find((w) => w.id === changed);
    verified =
      "delete" in wire
        ? !saved && !visible
        : !!saved &&
          !!visible &&
          [saved, visible].every((each) => same({ ...normalizedWire(each), id: wire.id }, wire));
  } catch {
    /* Losing visibility cannot undo a committed change. */
  }
  line("Wire change committed on " + cardId + ".");
  if (observed) showCard(observed, line);
  if (!verified)
    io.err(
      `Committed. Could not verify the current Wire. Check kitshn access ${safeText(cardId)} before retrying.`,
    );
  else
    line(
      "delete" in wire
        ? "The share is gone. Another share can still give access."
        : "Verified the Wire. Other Wires can still grant access.",
    );
  const verification = verified ? "verified" : "unconfirmed";
  if (flags.json) io.out(JSON.stringify({ ...context, kind: "committed", verification, observed }));
  return verified ? EXIT.ok : EXIT.failed;
}

export async function access(
  client: OpClient,
  mcp: McpTarget,
  io: CliIo,
  args: readonly string[],
  flags: AccessOptions,
  approvalMs: number | null,
  identity?: PersonalClient,
) {
  const command = parseAccess(args, flags);
  const person = await identity?.person();
  if (flags.confirm && !person) return fail("Sharing confirmation requires the original personal login.");
  const support = await discoverySupport(
    person && identity ? { ...mcp, credentials: identity.credentials } : mcp,
  );
  if (!supportsPassive(support, "state.access"))
    return fail("This server does not advertise passive state.access.");
  const state = await passiveState(client, support);
  if (person && person.member !== state.viewerId) return fail("The map does not match this login.");
  const selected = state.wireViews.filter(
    (w) => (command.kind === "edit" || command.kind === "revoke") && w["id"] === command.wireId,
  );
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
  // The same call for each kind of login: it adds people and Wires, and edits none (docs/internals/access.md).
  if (command.kind === "share") return shareAccess(client, io, command, state, flags);
  if (person && identity && command.kind !== "lookup") {
    return personalAccess(client, identity, person, command, flags, state, selected, io, line, lookup);
  }
  const wires = selected.map(wireRecord);
  const result = await executeAccess(command, {
    client,
    state: { ...state, wires },
    lookup,
    waits: approvalMs !== null,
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
      showReview(review, line, flags.names);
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
      const askId = impact.pendingProposals![0]!;
      throw askedError(client.server, result.mutation.op, { ok: false, askId }).with(undefined, result);
    }
    if (command.kind !== "lookup" && command.preview) line("Preview only. Nothing submitted.");
    return finish(
      status === "direct" || status === "approval" || status === "unchanged" ? EXIT.ok : EXIT.failed,
    );
  }
  line("Request " + result.requestId);
  const { op, input } = result.mutation;
  const again = againHint(flags.until, op === "wire.set" ? input.endsAt : null);
  if (again !== null) line(again);
  if (result.kind === "unknown") {
    io.err(
      "Wire outcome unknown. Check command.status with request ID " + result.requestId + " before retrying.",
    );
    return finish(EXIT.failed);
  }
  const { mutation } = result;
  const { answer } = result;
  if (!answer.ok) {
    if (!("askId" in answer)) finish(EXIT.failed);
    try {
      dataOf(client, mutation.op, answer);
    } catch (error) {
      if (!(error instanceof AskedError)) throw error;
      const hint = repeatHint(flags.until, mutation.op === "wire.set" ? mutation.input.endsAt : null);
      const { answer: _, ...detail } = result;
      throw error.with(hint === null ? undefined : [hint], detail);
    }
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
  const complete = completeWires(observed);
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
  // The projection leaves out a share whose recipient or approver the caller does not see.
  const unseen = (note: string) => "effects" in impact && impact.effects.includes(note);
  const verified =
    wireConfirmed &&
    (unseen(UNSEEN_RECIPIENT) ||
      unseen(UNSEEN_APPROVER) ||
      (projected && same(grants(projected.resulting, mutation.input.wireId), grants(observed, changedId))));
  line("Observed access");
  showCard(observed, line);
  if (!complete && changedId && !observed.wires.some((w) => w.id === changedId)) {
    if (unseen(UNSEEN_RECIPIENT)) {
      line("Shared. You do not see this recipient, so your own view does not show it.");
      return finish(EXIT.ok, { verification: "partial", observed });
    }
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
