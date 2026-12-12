// Requests and approvals (docs/v3/architecture.md section 2.3): the stored spec of an Ask, the K-1714 hash of the
// text that the approver sees, and the reads that the store does not have.
import {
  ApprovedRoomSchema,
  ApprovedWireSchema,
  ASK_DURATIONS,
  EVERYONE_MEMBER_ID,
  LEVELS,
  MissingError,
  RunOnTargetSchema,
  canUsePasskey,
  cardTarget,
  evaluateAnswer,
  evaluateRule,
  leavesOf,
  targetKey,
  type AnswerRequest,
  type AskId,
  type CardId,
  type GrantShape,
  type Graph,
  type MemberId,
  type RoomId,
  type Refuse,
  type Requirement,
  type Run,
} from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { cardTitle, nameOf } from "./graph.ts";
import { PluginError } from "../plugins/contract.ts";
import { matchingPlaces, runOnText, type PlaceCandidate, type PlaceRuntimeInfo } from "./placement.ts";
import { SuggestedWireView, cardRooms } from "./suggest.ts";

/** A pending Ask expires after a day. */
export const ASK_TTL_MS = 24 * 60 * 60 * 1000;

/** The mobile Approval page of an Ask. Without a known admin host, the link is relative to the kitshn host. */
export const askUrl = (host: string | null, askId: string) =>
  `${host === null ? "" : `https://${host}`}/ask/${encodeURIComponent(askId)}`;

const requirementFields = { level: Schema.Literals(LEVELS), op: Schema.NullOr(Schema.String) };
export const RequirementSchema = Schema.Union([
  Schema.Struct({
    targetKind: Schema.Literal("room"),
    targetId: Schema.String.pipe(Schema.brand("RoomId")),
    ...requirementFields,
  }),
  Schema.Struct({
    targetKind: Schema.Literal("card"),
    targetId: Schema.String.pipe(Schema.brand("CardId")),
    ...requirementFields,
  }),
]);

/** A card that `deploy.ensure_card` moves to a site, as its Ask names it. */
const TransitionSchema = Schema.Struct({
  from: Schema.Literals(["cf-worker", "compose"]),
  fromPlaceId: Schema.NullOr(Schema.String),
  toPlaceId: Schema.String,
  /** What kitshn retires, such as `Worker script kitshn-app-x`. */
  retire: Schema.String,
  /** What the move deletes for good, such as `KV namespace CACHE`: nothing for a Compose app, whose volumes stay. */
  deletes: Schema.Array(Schema.String),
  hostnames: Schema.Array(Schema.String),
});

/** Where an Ask that places a new card looks for machines: the `runsOn` of the deploy, if any. */
export const PlaceCriteriaSchema = Schema.Struct({ runsOn: Schema.optionalKey(RunOnTargetSchema) });
export type PlaceCriteria = typeof PlaceCriteriaSchema.Type;

/**
 * What an Ask stores. It never holds a secret: `text` is the exact text that the approver sees, rendered from the
 * Ask template of the op with its secret fields hidden (`renderAsk`), and `args_hash` is the keyed `askBinding` of that
 * text and the whole input, so "Approve once" covers that exact call and nothing else.
 */
const AskSpec = Schema.Struct({
  /** A kernel op, or a `<plugin>.<op>` that the registry knew when the Ask was made. */
  op: Schema.String,
  text: Schema.String,
  /** Every requirement of the call: the approver must hold all of them (no granting above one's own level). */
  requirements: Schema.Array(RequirementSchema),
  /** The requirements that only an `asks` Wire covers; an approval with a duration grants a Wire for each. */
  pending: Schema.Array(Schema.Struct({ requirement: RequirementSchema, needsPasskey: Schema.Boolean })),
  /** When the re-send of a one-shot approval ran (K-1714); null until then. */
  usedAt: Schema.NullOr(Schema.Number),
  /**
   * Why the caller asks, in its own words (`INTENT_HEADER`); null when it gave none. Shown as the caller's text, never
   * trusted. A stored row from before the rename holds `reason` instead: the schema 3 migration rewrites each `asks`
   * row with `json_set(json_remove(spec, '$.reason'), '$.intent', json_extract(spec, '$.reason'))`.
   */
  intent: Schema.NullOr(Schema.String),
  /** The labels that a machine attested for a plugin subject (`x-kitshn-attest`). Caller data, never trusted. */
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The window that the caller asks for. The approver's duration strip starts there. */
  requestedDuration: Schema.Literals(ASK_DURATIONS),
  /**
   * Live machine-selection criteria for Asks that place a new card (`deploy.ensure_card`): the `runsOn` of the recipe,
   * among the machines of Deploy machines (K-610).
   */
  placeCriteria: Schema.optionalKey(PlaceCriteriaSchema),
  /**
   * The first deploy of an app (`deploy.ensure_card`): the Room that its card gets unless the approver picks another,
   * a suggested Room that does not exist yet (the approver's default is to create it), its suggested Wires, and the
   * env keys that it needs. The approver keeps, changes or drops each part.
   */
  deploy: Schema.optionalKey(
    Schema.Struct({
      roomId: Schema.String,
      missingRoom: Schema.NullOr(Schema.String),
      wires: Schema.Array(SuggestedWireView),
      envSummary: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          kind: Schema.Literals(["secret", "value", "literal"]),
          optional: Schema.Boolean,
        }),
      ),
      /**
       * An existing card that moves from `cf-worker` or `compose` to a site: its Room stays, no Wire is added, and the
       * approver sees the driver and place before and after, what kitshn retires, and the hostnames.
       */
      transition: Schema.optionalKey(TransitionSchema),
    }),
  ),
  /** Optional GitHub Actions workflow run to automatically rerun when the Ask is approved. */
  repoRun: Schema.optionalKey(
    Schema.Struct({ repo: Schema.String, repoId: Schema.String, runId: Schema.String }),
  ),
  /**
   * K-1780: the call that an approval starts at once, a detached Job with no stdin and no raw variable, so the caller
   * need not send it again. `input` holds store references only, never a store value or a raw variable.
   */
  run: Schema.optionalKey(
    Schema.Struct({
      op: Schema.String,
      input: Schema.Unknown,
      placeId: Schema.String,
      passkey: Schema.Boolean,
      preview: Schema.Boolean,
    }),
  ),
  /** Who answered, and the window of an approval (null for a denial). null while pending. */
  answer: Schema.NullOr(
    Schema.Struct({
      by: Schema.String,
      passkey: Schema.optionalKey(Schema.Boolean),
      duration: Schema.NullOr(Schema.Literals(ASK_DURATIONS)),
      choice: Schema.optionalKey(Schema.NullOr(Schema.String)),
      /** A first deploy: the Room and the exact Wires that the approver picked. */
      room: Schema.optionalKey(ApprovedRoomSchema),
      wires: Schema.optionalKey(Schema.Array(ApprovedWireSchema)),
    }),
  ),
});
export type AskSpec = typeof AskSpec.Type;

/** The `owner/name` of the repo leaf that calls, or null for any other caller. */
export function callerRepo(graph: Graph, memberId: MemberId): string | null {
  const member = graph.members.get(memberId);
  return member?.kind === "leaf" && member.verifier === "repo" ? member.externalId : null;
}

/** The GitHub Actions run of a repo caller with a verified OIDC run, which an approval of its Ask reruns. */
export function repoRunOf(
  graph: Graph,
  caller: {
    readonly memberId: MemberId;
    readonly oidcRepoId?: string | null;
    readonly oidcRunId?: string | null;
  },
): AskSpec["repoRun"] {
  const repo = callerRepo(graph, caller.memberId);
  return repo !== null && caller.oidcRepoId && caller.oidcRunId
    ? { repo, repoId: caller.oidcRepoId, runId: caller.oidcRunId }
    : undefined;
}

export const encodeSpec = (spec: AskSpec): store.Json => Schema.encodeSync(AskSpec)(spec) as store.Json;
export const decodeSpec = (json: store.Json): AskSpec => Schema.decodeUnknownSync(AskSpec)(json);

/** The text of a call whose op declares no Ask template: the op and its targets. The binding still covers the input. */
export const requirementsText = (op: string, requirements: readonly Requirement[]) =>
  `${op} ${requirements.map((need) => `${need.level} on ${targetKey(need)}`).join(", ")}`;

/** SHA-256 of a text, in hex: a content hash (pushes, group ids), never a binding of an approval. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The approved Ask of this exact call whose one-shot re-send has not run yet. */
export function unusedApproval(
  sql: SqlStorage,
  key: { caller: MemberId; op: string; argsHash: string },
  now: number,
): store.Ask | null {
  const [row] = sql
    .exec<{ id: string }>(
      `SELECT id FROM asks WHERE state = 'approved' AND caller = ? AND shape = ? AND args_hash = ?
         AND expires_at > ? AND json_extract(spec, '$.usedAt') IS NULL
       ORDER BY created_at LIMIT 1`,
      key.caller,
      key.op,
      key.argsHash,
      now,
    )
    .toArray();
  return row === undefined ? null : store.getAsk(sql, row.id);
}

export function markUsed(sql: SqlStorage, id: AskId, now: number): void {
  sql.exec("UPDATE asks SET spec = json_set(spec, '$.usedAt', ?) WHERE id = ?", now, id);
}

/** Records who answered and with which window, in the same transaction as the answer. */
export function recordAnswer(sql: SqlStorage, id: AskId, answer: NonNullable<AskSpec["answer"]>): void {
  sql.exec(
    "UPDATE asks SET spec = json_set(spec, '$.answer', json(?)) WHERE id = ?",
    JSON.stringify(answer),
    id,
  );
}

/** Every pending Ask that has not expired, oldest first. */
export function pendingAsks(sql: SqlStorage, now: number): store.Ask[] {
  return sql
    .exec<{ id: string }>(
      "SELECT id FROM asks WHERE state = 'pending' AND expires_at > ? ORDER BY created_at, id",
      now,
    )
    .toArray()
    .flatMap((row) => store.getAsk(sql, row.id) ?? []);
}

/** The state that a reader sees: a pending Ask past its time is expired, also before a write marks it. */
export const askState = (ask: store.Ask, now: number): store.Ask["state"] =>
  ask.state === "pending" && ask.expiresAt <= now ? "expired" : ask.state;

/**
 * Run or Refuse for an approval of an Ask: `evaluateAnswer` of each Wire that it grants, or of none for a one-shot
 * approval. `ask.answer` and `askView` both read it, so the Approval page knows what the answer will need.
 */
export function answerVerdict(
  graph: Graph,
  request: Omit<AnswerRequest, "grant">,
  grants: readonly GrantShape[],
  now: number,
): Run | Refuse {
  const verdicts =
    grants.length === 0
      ? [evaluateAnswer(graph, { ...request, grant: null }, now)]
      : grants.map((grant) => evaluateAnswer(graph, { ...request, grant }, now));
  return verdicts.find((verdict) => verdict.verdict === "refuse") ?? { verdict: "run" };
}

/** The approval runs only on the passkey route: it is refused without a passkey and runs with one. */
export const answerNeedsPasskey = (
  graph: Graph,
  request: Omit<AnswerRequest, "grant" | "passkey">,
  grants: readonly GrantShape[],
  now: number,
): boolean =>
  answerVerdict(graph, { ...request, passkey: false }, grants, now).verdict === "refuse" &&
  answerVerdict(graph, { ...request, passkey: true }, grants, now).verdict === "run";

export interface AskViewOptions {
  readonly viewer?: MemberId;
  readonly machineStatus?: (placeId: CardId) => PlaceRuntimeInfo;
}

export interface AskPlaceChoice {
  readonly id: CardId;
  readonly label: string;
  readonly detail: string;
  /** The names of the Member sets that hold the machine. */
  readonly sets: readonly string[];
  readonly online: boolean;
  readonly canApprove: boolean;
}

/**
 * The Ask as the Approval UI reads it, with the names it shows, so `/ask/<askId>` renders without `/api/state`. Only
 * the caller and the approvers read it. A Member, card or Room that is gone shows its id. When the Ask carries
 * `placeCriteria`, matching machines are resolved LIVE from the current graph and machine status so a machine added to
 * a set appears immediately on existing pending Asks.
 */
export function askView(ask: store.Ask, graph: Graph, now: number, options?: AskViewOptions) {
  const spec = decodeSpec(ask.spec);
  const caller = graph.members.get(ask.caller as MemberId);
  const [main] = spec.pending.length > 0 ? spec.pending.map((entry) => entry.requirement) : spec.requirements;
  if (main === undefined) throw new Error(`Ask ${ask.id} has no requirement`);
  const card = main.targetKind === "card" ? (graph.cards.get(main.targetId as CardId) ?? null) : null;
  const roomId = main.targetKind === "room" ? main.targetId : (card?.roomId ?? null);
  const room = roomId === null ? null : (graph.rooms.get(roomId as RoomId) ?? null);
  let choices: AskPlaceChoice[] | null = null;
  if (spec.placeCriteria !== undefined) {
    const statusOf = options?.machineStatus ?? (() => ({ online: false, version: null, os: null }));
    // A `runsOn` that names no Member now, such as a label of an Ask from before schema 12, offers no machine; the
    // Approval page then says which sets to add a machine to, and the answer names the problem.
    let matches: readonly PlaceCandidate[];
    try {
      matches = matchingPlaces(graph, spec.placeCriteria.runsOn, statusOf);
    } catch (error) {
      if (!(error instanceof PluginError)) throw error;
      matches = [];
    }
    choices = matches.map((place) => {
      const canApprove =
        options?.viewer === undefined
          ? true
          : evaluateRule(
              graph,
              {
                caller: options.viewer,
                passkey: true,
                requirements: [{ ...cardTarget(place.id), level: "control", op: spec.op }],
              },
              now,
            ).verdict === "run";
      return {
        id: place.id,
        label: place.name,
        detail: place.os ?? (place.online ? "online" : "offline"),
        sets: [...place.sets],
        online: place.online,
        canApprove,
      };
    });
  }
  // Known limit: this checks a one-shot approval of the Ask's own requirements. A picked machine or Room, the defaults
  // of a first deploy (new Room, new Members, approved Wires), or the Wire of a timed approval can still need a passkey
  // at answer time; the page then retries on the passkey route in one click. Revisit if the page should follow each
  // change of the strips.
  const viewer = options?.viewer;
  let approverNeedsPasskey = false;
  if (viewer !== undefined && ask.state === "pending" && graph.members.get(viewer)?.kind === "leaf") {
    try {
      approverNeedsPasskey = answerNeedsPasskey(
        graph,
        {
          approver: viewer,
          ask: {
            caller: ask.caller as MemberId,
            approverId: ask.approver as MemberId,
            requirements: spec.requirements,
          },
        },
        [],
        now,
      );
    } catch (error) {
      // A pending Ask whose card or Room was deleted stays readable in the queue (its card shows as an id).
      if (!(error instanceof MissingError)) throw error;
    }
  }
  return {
    id: ask.id,
    caller: ask.caller,
    callerName: nameOf(graph, ask.caller),
    callerVerifier: caller?.kind === "leaf" ? caller.verifier : null,
    approver: ask.approver,
    approverName: nameOf(graph, ask.approver),
    op: spec.op,
    text: spec.text,
    requirements: spec.requirements,
    pending: spec.pending,
    /** The viewer's approval goes through the passkey route (K-1723): its own Wires or the pending ones need one. */
    needsPasskey: approverNeedsPasskey || spec.pending.some((entry) => entry.needsPasskey),
    cardId: main.targetKind === "card" ? main.targetId : null,
    cardName: main.targetKind === "card" ? (card === null ? main.targetId : cardTitle(card)) : null,
    roomId,
    roomName: roomId === null ? null : (room?.name ?? roomId),
    intent: spec.intent,
    labels: spec.labels ?? null,
    requestedDuration: spec.requestedDuration,
    placeRunsOn: spec.placeCriteria === undefined ? null : runOnText(spec.placeCriteria.runsOn),
    choices,
    chosenPlaceId: spec.answer?.choice ?? null,
    deploy: spec.deploy === undefined ? null : deployView(spec.deploy, ask, graph, now, options?.viewer),
    answeredBy: spec.answer?.by ?? null,
    answeredByName: spec.answer === null ? null : nameOf(graph, spec.answer.by),
    chosenDuration: spec.answer?.duration ?? null,
    state: askState(ask, now),
    createdAt: ask.createdAt,
    expiresAt: ask.expiresAt,
  };
}

/**
 * The first-deploy part of an Ask for the Approval UI. The Rooms and Members that the approver may pick for its own
 * Wires go only to a viewer who is not the caller, so a repo that asks learns no names of the map.
 */
function deployView(
  deploy: NonNullable<AskSpec["deploy"]>,
  ask: store.Ask,
  graph: Graph,
  now: number,
  viewer: MemberId | undefined,
) {
  const approver = viewer !== undefined && viewer !== ask.caller;
  const controls = (roomId: RoomId) =>
    viewer !== undefined &&
    evaluateRule(
      graph,
      {
        caller: viewer,
        passkey: true,
        requirements: [{ targetKind: "room", targetId: roomId, level: "control", op: "deploy.ensure_card" }],
      },
      now,
    ).verdict === "run";
  return {
    roomId: deploy.roomId,
    roomName: graph.rooms.get(deploy.roomId as RoomId)?.name ?? deploy.roomId,
    missingRoom: deploy.missingRoom,
    wires: deploy.wires.map((wire) => ({
      ...wire,
      asksName: wire.asks === null ? null : nameOf(graph, wire.asks),
    })),
    envSummary: deploy.envSummary,
    transition:
      deploy.transition === undefined
        ? null
        : {
            ...deploy.transition,
            fromPlaceName: placeTitle(graph, deploy.transition.fromPlaceId),
            toPlaceName: placeTitle(graph, deploy.transition.toPlaceId),
          },
    approvedRoom: ask.state === "pending" ? null : (decodeSpec(ask.spec).answer?.room ?? null),
    rooms: approver
      ? cardRooms(graph).map((room) => ({ id: room.id, name: room.name, canPlace: controls(room.id) }))
      : [],
    members: approver
      ? [...graph.members.values()].map((member) => ({
          id: member.id,
          name: nameOf(graph, member.id),
          kind: member.kind,
          verifier: member.kind === "leaf" ? member.verifier : null,
        }))
      : [],
  };
}

const placeTitle = (graph: Graph, placeId: string | null) => {
  const place = placeId === null ? undefined : graph.cards.get(placeId as CardId);
  return place === undefined ? placeId : cardTitle(place);
};

/** What `GET /api/asks/<askId>` and each entry of `GET /api/asks/pending` hold. */
export type AskView = ReturnType<typeof askView>;

/**
 * Whether `viewer` reads and may answer `ask`: a leaf of its approver Member. When the approver holds `everyone`, a
 * signed-in leaf whose Wires run the call at once also does (Guardrail 2: only such a leaf can answer), so the Ask
 * reaches only those who can answer it. `everyone` itself, a visitor with no login, never reads or answers an Ask.
 */
export function answersAsk(graph: Graph, ask: store.Ask, viewer: MemberId, now: number): boolean {
  const leaf = graph.members.get(viewer);
  if (viewer === EVERYONE_MEMBER_ID || leaf?.kind !== "leaf") return false;
  const approvers = leavesOf(graph, ask.approver as MemberId);
  if (approvers.has(viewer)) return true;
  if (!approvers.has(EVERYONE_MEMBER_ID)) return false;
  const { requirements } = decodeSpec(ask.spec);
  const request = { caller: viewer, passkey: canUsePasskey(leaf.verifier), requirements };
  return evaluateRule(graph, request, now).verdict === "run";
}

/** Who hears of an Ask: its caller and every leaf that `answersAsk`. Never `everyone`, which has no tab. */
export function askAudience(graph: Graph, ask: store.Ask, now: number): MemberId[] {
  const approvers = leavesOf(graph, ask.approver as MemberId);
  const candidates = approvers.has(EVERYONE_MEMBER_ID) ? graph.members.keys() : approvers;
  const leaves = [...candidates].filter((id) => answersAsk(graph, ask, id, now));
  return [...new Set([...leaves, ask.caller as MemberId])].filter((id) => id !== EVERYONE_MEMBER_ID);
}

/** The pending Asks that this viewer can answer: the queue of the Approval UI and the count of `/api/state`. */
export const answerableAsks = (sql: SqlStorage, graph: Graph, viewer: MemberId, now: number): store.Ask[] =>
  pendingAsks(sql, now).filter((ask) => ask.caller !== viewer && answersAsk(graph, ask, viewer, now));

/**
 * The viewer's own pending Asks, for `/api/asks/mine` and `state.read`. Every visitor with no login shares
 * `everyone`, so none of them owns the Asks of `everyone`.
 */
export const callerAsks = (sql: SqlStorage, viewer: MemberId, now: number): store.Ask[] =>
  viewer === EVERYONE_MEMBER_ID ? [] : pendingAsks(sql, now).filter((ask) => ask.caller === viewer);
