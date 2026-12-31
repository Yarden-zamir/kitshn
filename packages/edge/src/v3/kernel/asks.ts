// Requests and approvals (docs/v3/architecture.md section 2.3): the stored spec of an Ask, the K-1714 hash of the
// text that the approver sees, and the reads that the store does not have.
import type { RequestView } from "@kitshn/core/client";
import { operationSet } from "@kitshn/core/client";
import { visibleDescendants } from "./descendants.ts";
import { createHmac } from "node:crypto";
import {
  describedConditions,
  isGuest,
  type AskingApp,
  type AskNames,
  said,
  Said,
  CommandShown,
  isInputLine,
  canonicalJson,
  isPlaceCard,
  line,
  DecisionSchema,
  mayFold,
  thingKey,
  SharedSchema,
  ThingSchema,
  type DecisionLine,
  LineKindSchema,
  workloadDriver,
  type Access,
  type AskDecision,
  type AskLine,
  type Undo,
  kernelOps,
  NamedShareSchema,
  receivesWire,
  type WireRequirement,
  getLeaf,
  childrenOf,
  effectiveAudience,
  wantWords,
  isActive,
  endText,
  mayHoldDuty,
  AT_PAGE_NAME,
  normalizeWireRequirements,
  asTarget,
  roomTarget,
  PRIVATE_ROOM_ID,
  KITSHN_ROOM_ID,
  showValue,
  isZoneCard,
  isValueReadOp,
  SECRETS_READ_ALL,
  VALUES_READ_ALL,
  type Target,
  type Wire,
  type WireId,
  type Grant,
  type OpOutput,
  ApprovedRoomSchema,
  ApprovedWireSchema,
  ASK_DURATIONS,
  EVERYONE_MEMBER_ID,
  KERNEL_SETS,
  LEVELS,
  type Level,
  mayDo,
  MissingError,
  RunOnTargetSchema,
  SIGNED_IN_LINE,
  signedInLevel,
  canUsePasskey,
  callerLeaves,
  cardPort,
  cardTarget,
  leftOnMachine,
  machinePlace,
  covers,
  evaluateAnswer,
  evaluateRule,
  leavesOf,
  allowsOwnRequest,
  mayApprove,
  principalOf,
  refusalSentence,
  targetKey,
  type AnswerRequest,
  type AskId,
  type CardId,
  type GrantShape,
  type Graph,
  type MemberId,
  type RoomId,
  type Refusal,
  type Refuse,
  type Requirement,
  type Run,
  atLeast,
  isFullGrant,
  type Inherited,
} from "@kitshn/core";
import { oneForAll, quoted, rowsOf } from "./things.ts";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import type { Gift } from "./gives.ts";
import type { Approval } from "./changes.ts";
import { cardTitle, combinedRequirements, nameOf, reviewGraph, reviewMember } from "./graph.ts";
import { people, places as listed, told } from "./crowd.ts";
import {
  asSeen,
  asShown,
  isOnMap,
  type Looked,
  mapImpact,
  MAY_STILL,
  type Real,
  sharesTouched,
  wireImpact,
} from "./request-impact.ts";
import type { Names } from "../sharing/impact.ts";
import { PluginError } from "../plugins/contract.ts";
import { endRestart, runView, type Restart } from "./run-restarts.ts";
import { bindsOf, boundCard } from "./ask-binds.ts";
import { computerBehind } from "./machine-client.ts";
import {
  fittingPlaces,
  knownRepo,
  runOnText,
  type PlaceCandidate,
  type PlaceRuntimeInfo,
} from "./placement.ts";
import { SITE_RETENTION_MS } from "./site-retention.ts";
import { SuggestedWireView, cardRooms, suggestedFor, suggestsSignedIn } from "./suggest.ts";
import { canAnswer, isPerson } from "./person-gate.ts";
import { READ_MAP, holdsTopRoom } from "./top-room.ts";
import { isNewDomain, ofDomain } from "./domain-needs.ts";
import { type Hides, publicName, readsAddresses, shownGraph, withoutAddresses } from "./shown-members.ts";
import {
  STARTS_WITH_CALL,
  machineLine,
  recipientViews,
  type RecipientView,
  shareEffects,
  shareGrant,
  shareHolders,
  type Sees,
} from "./share.ts";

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

/** A card that `release.deploy` moves to a Site. */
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

/** Where an Ask that places a new card looks for machines (`fittingPlaces`): the `runsOn` of the deploy, if any. */
export const PlaceCriteriaSchema = Schema.Struct({
  runsOn: Schema.optionalKey(RunOnTargetSchema),
  site: Schema.optionalKey(Schema.Boolean),
});
export type PlaceCriteria = typeof PlaceCriteriaSchema.Type;

const ClientWire = Schema.Struct({
  id: Schema.String.pipe(Schema.brand("WireId")),
  targetKind: Schema.Literal("card"),
  targetId: Schema.String.pipe(Schema.brand("CardId")),
  who: Schema.String.pipe(Schema.brand("MemberId")),
  level: Schema.Literals(LEVELS),
  ops: Schema.Array(Schema.String),
  needsPasskey: Schema.Literal(false),
  asks: Schema.Null,
  endsAt: Schema.NullOr(Schema.Number),
});

/**
 * What an Ask stores. It never holds a secret: `text` is the exact text that the approver sees, rendered from the
 * Ask template of the op with its secret fields hidden (`renderAsk`), and `args_hash` is the keyed `askBinding` of that
 * text and the whole input, so "Approve once" covers that exact call and nothing else.
 */
const AskSpec = Schema.Struct({
  client: Schema.optionalKey(
    Schema.Struct({ id: Schema.String, expiresAt: Schema.Number, wires: Schema.Array(ClientWire) }),
  ),
  /** A kernel op, or a `<plugin>.<op>` that the registry knew when the Ask was made. */
  op: Schema.String,
  text: Schema.String,
  /** Where `text` says the card or the Room by its id (`askText`). */
  spots: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ at: Schema.Int, length: Schema.Int, is: Schema.Literals(["card", "room"]) }),
    ),
  ),
  /** `effects` hold what the call sends (`inputsOf`). Missing: a deploy or page, or a request from before that rule. */
  inputs: Schema.optionalKey(Schema.Literal(true)),
  /** A command as its page shows it, and what the approval rests on besides (`ShownCommand`). */
  command: Schema.optionalKey(
    Schema.Struct({
      ...CommandShown.fields,
      covers: Schema.Struct({
        stores: Schema.Array(Schema.String),
        app: Schema.NullOr(Schema.String),
        action: Schema.NullOr(Schema.String),
        digest: Schema.String,
      }),
    }),
  ),
  /** Every requirement of the call: the approver must hold all of them (no granting above one's own level). */
  requirements: Schema.Array(RequirementSchema),
  /** The requirements that only an `asks` Wire covers; an approval with a duration grants a Wire for each. */
  pending: Schema.Array(Schema.Struct({ requirement: RequirementSchema, needsPasskey: Schema.Boolean })),
  /** When the re-send of a one-shot approval ran (K-1714); null until then. */
  usedAt: Schema.NullOr(Schema.Number),
  /** The shares of the caller that a started deploy runs on (`bindStarted`). */
  shares: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Number of scoped command references reserved while this Ask was pending. */
  requestReferences: Schema.optionalKey(Schema.Number),
  releaseRequest: Schema.optionalKey(Schema.String),
  /** The request of the same call that took the place of this one, after what it decides on changed. */
  newer: Schema.optionalKey(Schema.String),
  /** Tells the same call from another one where the binding of its approval holds more than the call. */
  sameCall: Schema.optionalKey(Schema.String),
  /** The Site whose page made it for its visitor. Those count apart (`askedTooOften`). */
  page: Schema.optionalKey(Schema.String),
  /** A read of values: a digest of the cards that they came from when it asked. Other ones ask again. */
  sources: Schema.optionalKey(Schema.String),
  /** The limit of open requests closed this one, after what it decides on changed. */
  changed: Schema.optionalKey(Schema.Boolean),
  /** A Pause ended it, or its approval that nobody had used yet. A share that it gave goes on, and it stays approved. */
  endedByPause: Schema.optionalKey(Schema.Boolean),
  /** One of its approvers could say yes when it was made. Without one it waits, and its page says what is missing. */
  answerable: Schema.optionalKey(Schema.Boolean),
  /** Lines among `effects` that may be different when the call runs (`Ready.now`). */
  passing: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The fields that the call changes, where the request depends on no other (`boundCard`). */
  fields: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What the lines of the inputs read from the map, so that a reader learns when they would say something else. */
  names: Schema.optionalKey(Schema.Struct({ asked: Schema.Array(Schema.String), heard: Schema.String })),
  /** The titles of the threads that its page names, as they were then (`withTitles`). */
  titles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The version of the Site that was live when the call asked, for a call that replaces or deletes it. */
  release: Schema.optionalKey(Schema.Struct({ cardId: Schema.String, live: Schema.NullOr(Schema.String) })),
  oneUse: Schema.optionalKey(Schema.Boolean),
  /** An approval gives a share for each pending requirement and nothing more, so once makes no sense (builds.ts). */
  lasting: Schema.optionalKey(Schema.Literal(true)),
  /** Only a person with a passkey can approve it (`personPasskey` of the op). */
  personPasskey: Schema.optionalKey(Schema.Boolean),
  /** What whoever approves it needs besides, such as the domain of an address (`askPerson`). */
  approverHolds: Schema.optionalKey(Schema.Array(RequirementSchema)),
  /** The caller holds the level itself and asks only because a person decides (`personPasskey: "asks"`). */
  personAsks: Schema.optionalKey(Schema.Boolean),
  /** The caller could do it alone, but gives more by it than they hold (`moreThanHeld`), so one owner decides. */
  owner: Schema.optionalKey(Schema.Literal(true)),
  /** Whose yes counts only with a passkey (`Approvers.provers`). */
  provers: Schema.optionalKey(Schema.Array(Schema.String)),
  runHash: Schema.optionalKey(Schema.String),
  callerPasskey: Schema.optionalKey(Schema.Boolean),
  /** When the login behind `callerPasskey` was made. */
  callerPasskeyAt: Schema.optionalKey(Schema.Number),
  askable: Schema.optionalKey(Schema.Array(RequirementSchema)),
  /** The caller may run the call, and asks because an approver changed an earlier request (first-deploy.ts). */
  again: Schema.optionalKey(Schema.Boolean),
  review: Schema.optionalKey(Schema.String),
  effects: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What each text of `effects` tells the approver, in order. Written only by `classified`, as the next three. */
  kinds: Schema.optionalKey(Schema.Array(LineKindSchema)),
  /** The texts of `effects` that only a yes for good gives. */
  forGood: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What the page shows as rows, and for each text of `effects` its row and what it says there. */
  things: Schema.optionalKey(Schema.Array(ThingSchema)),
  shared: Schema.optionalKey(SharedSchema),
  rows: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.Tuple([Schema.Number, Schema.String])))),
  headline: Schema.optionalKey(Schema.String),
  /** Missing: nobody said, so the screen must not look harmless. */
  undo: Schema.optionalKey(DecisionSchema.fields.undo),
  access: Schema.optionalKey(DecisionSchema.fields.access),
  /** The view that it brings (`AskDecision.view`). */
  brings: DecisionSchema.fields.view,
  // References only. Never copy a raw input or capability config to the approval.
  wire: Schema.optionalKey(Schema.String),
  // Only the validated access fields. The approver must hold this grant at answer and use.
  requestedWire: Schema.optionalKey(kernelOps["wire.set"].input),
  /** A `wire.share`: whom to share with, and what each of them gets. */
  share: Schema.optionalKey(NamedShareSchema),
  /** The approval makes the Wires itself (`approval/takes-effect`). Missing: the caller sends its call again. */
  applies: Schema.optionalKey(Schema.Literal(true)),
  /** What the call answered when its approval ran it. The same call again gets this answer. */
  applied: Schema.optionalKey(Schema.Struct({ changeId: Schema.String, data: Schema.Unknown })),
  /**
   * A page (page.ts): its publisher, its addresses and the logins that could open it. `cardId` is null until the page
   * exists. A day approval (`answer.until`) covers new versions while all of this still holds.
   */
  publish: Schema.optionalKey(
    Schema.Struct({
      cardId: Schema.NullOr(Schema.String),
      requestId: Schema.String,
      publisher: Schema.String,
      addresses: Schema.Array(Schema.String),
      viewers: Schema.Array(Schema.String),
    }),
  ),
  subjects: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Who gets something by a call whose input does not name them: an Undo, and a new Room with shares. */
  receivers: Schema.optionalKey(Schema.Array(Schema.String)),
  /** `room.create`: the Wire on the new Room that the approver reads about (`creatorWire`). The Room gets exactly it. */
  creatorWire: Schema.optionalKey(
    Schema.Struct({
      needsPasskey: Schema.Boolean,
      endsAt: Schema.NullOr(Schema.Number),
      asks: Schema.NullOr(Schema.String),
      /** Every condition, when `asks` and `needsPasskey` do not say them all. */
      requirements: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    }),
  ),
  job: Schema.optionalKey(Schema.String),
  jobId: Schema.optionalKey(Schema.String),
  superseded: Schema.optionalKey(Schema.Boolean),
  revoked: Schema.optionalKey(Schema.Boolean),
  /** Who could approve it when somebody asked, by their logins. Whoever becomes an approver later does not count. */
  counts: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Who gets more by it, so they do not approve it (`memberGains`). */
  gains: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A computer used the join code that this approval gave. */
  codeUsed: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Why the caller asks, in its own words (`INTENT_HEADER`); null when it gave none. Shown as the caller's text, never
   * trusted.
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
  /** The addresses in the call whose form does not say so, such as `kim@intranet` (`plainAddresses`). */
  typed: Schema.optionalKey(Schema.Array(Schema.String)),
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
      /** Exact host-access settings that a Compose recipe asks for (`K-818`). */
      hostAccess: Schema.optionalKey(Schema.Array(Schema.String)),
      /**
       * An existing card that moves from `cf-worker` or `compose` to a site: its Room stays, no Wire is added, and the
       * approver sees the driver and place before and after, what kitshn retires, and the hostnames.
       */
      transition: Schema.optionalKey(TransitionSchema),
    }),
  ),
  /** Optional GitHub Actions workflow run to automatically rerun when the Ask is approved. */
  repoRun: Schema.optionalKey(
    Schema.Struct({
      repo: Schema.String,
      repoId: Schema.String,
      runId: Schema.String,
      attempt: Schema.optionalKey(Schema.Number),
      /** The run goes on without the approval, so nothing starts it again. */
      done: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /** The new app of a repository that this first deploy is for (`RepoApp.key`): it has one open request at a time. */
  app: Schema.optionalKey(Schema.String),
  /** A newer request for `app` took the place of this one. */
  replaced: Schema.optionalKey(Schema.Boolean),
  /** The app came to exist while this request was open. */
  exists: Schema.optionalKey(Schema.Boolean),
  /** No Wire of the repository allows or asks for all of this first deploy (`deploys/new-app`). */
  newApp: Schema.optionalKey(
    Schema.Struct({
      /** No Wire names an approver, so a person who controls the whole map answers. */
      owner: Schema.Boolean,
      asked: Schema.String,
      /** What the repository reads instead of `text`, which names the Room. */
      text: Schema.String,
      /** What the page said about the repository when the owner answered (`knownRepo`). Until then it is live. */
      known: Schema.optionalKey(Schema.String),
    }),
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
  /** The view through which the caller asked (`through-view.ts`). */
  view: Schema.optionalKey(Schema.String),
  /** The person at the page confirmed the call when they asked (`page-yes.ts`). */
  said: Schema.optionalKey(Schema.Literal(true)),
  /** Why it ended, in words, since the same call asked again (same-computer.ts). */
  why: Schema.optionalKey(Schema.String),
  /** The computer that the machine was when somebody asked for a command, or for what opens for an hour (same-computer.ts). */
  computer: Schema.optionalKey(Schema.Struct({ placeId: Schema.String, client: Schema.String })),
  /** Who answered, and the window of an approval (null for a denial). null while pending. */
  answer: Schema.NullOr(
    Schema.Struct({
      by: Schema.String,
      /** When an approval was given. Missing on one from before this field. */
      at: Schema.optionalKey(Schema.Number),
      /** The login of a page's approver, since a day approval outlives the call. */
      login: Schema.optionalKey(Schema.String),
      passkey: Schema.optionalKey(Schema.Boolean),
      passkeyAt: Schema.optionalKey(Schema.Number),
      requirements: Schema.optionalKey(Schema.Array(RequirementSchema)),
      review: Schema.optionalKey(Schema.String),
      targetScope: Schema.optionalKey(Schema.Literals(["card", "room"])),
      opScope: Schema.optionalKey(Schema.Literals(["op", "level"])),
      grants: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            revision: Schema.String,
            targetKind: Schema.Literals(["card", "room"]),
            targetId: Schema.String,
            who: Schema.String,
            endsAt: Schema.NullOr(Schema.Number),
          }),
        ),
      ),
      existing: Schema.optionalKey(Schema.Array(Schema.String)),
      duration: Schema.NullOr(Schema.Literals(ASK_DURATIONS)),
      /** When the approval of new versions of a page ends. */
      until: Schema.optionalKey(Schema.Number),
      choice: Schema.optionalKey(Schema.NullOr(Schema.String)),
      /** A first deploy: the Room and the exact Wires that the approver picked. */
      room: Schema.optionalKey(ApprovedRoomSchema),
      wires: Schema.optionalKey(Schema.Array(ApprovedWireSchema)),
    }),
  ),
});
export type AskSpec = typeof AskSpec.Type;

/** The Wire that an approval ends in, which its approver must hold: of a requested Wire, or of each person of a share. */
export const requestedGrant = (spec: Pick<AskSpec, "requestedWire" | "share">) =>
  spec.requestedWire ?? (spec.share && shareGrant(spec.share));

/**
 * The effect lines of an Ask as it stores them. The texts stay apart from their kinds, because the CLI, MCP, History
 * and the review key read them as plain texts.
 */
export function classified(
  lines: readonly AskLine[],
  after: {
    readonly undo: Undo | null;
    readonly access: Access | null;
    readonly headline?: string | undefined;
  },
) {
  const { things, shared, at } = rowsOf(lines);
  const texts = new Map(
    oneForAll(
      lines,
      things.flatMap(({ kind, name }) => (["files", "settings"].includes(kind) ? [] : [quoted(name)])),
    ).map((each) => [each.text, each]),
  );
  const all = [...texts.values()];
  const forGood = all.flatMap((each) => (each.forGood ? [each.text] : []));
  return {
    effects: [...texts.keys()],
    kinds: all.map(({ kind }) => kind),
    ...(forGood.length === 0 ? {} : { forGood }),
    ...(things.length === 0
      ? {}
      : {
          things,
          ...(shared ? { shared } : {}),
          rows: all.map(({ thing, row, text, kind }): readonly [number, string] | null =>
            thing && mayFold(kind) && at.has(thingKey(thing))
              ? [at.get(thingKey(thing))!, row ?? text]
              : null,
          ),
        }),
    ...(after.headline === undefined ? {} : { headline: after.headline }),
    ...(after.undo === null ? {} : { undo: after.undo }),
    ...(after.access === null ? {} : { access: after.access }),
  };
}
export type Classified = ReturnType<typeof classified>;

/** What the decision screen shows. A line that nobody classified, such as one of an older Ask, counts as final. */
export const decisionOf = (
  spec: Pick<
    AskSpec,
    "effects" | "kinds" | "things" | "shared" | "rows" | "headline" | "undo" | "access" | "brings"
  >,
) =>
  ({
    headline: spec.headline ?? null,
    lines: (spec.effects ?? []).map((text, index): DecisionLine => {
      const [of, row] = spec.rows?.[index] ?? [];
      return {
        text,
        kind: spec.kinds?.[index] ?? "final",
        ...(of === undefined ? {} : { of }),
        ...(row === undefined || row === text ? {} : { row }),
      };
    }),
    ...(spec.things ? { things: spec.things } : {}),
    ...(spec.shared ? { shared: spec.shared } : {}),
    undo: spec.undo ?? null,
    access: spec.access ?? null,
    ...(spec.brings ? { view: spec.brings } : {}),
  }) satisfies AskDecision;

/** How long access lasts that these Wires give: as long as the longest of them. */
export const accessOf = (gained: readonly { readonly endsAt: number | null }[]): Access => {
  const ends = gained.flatMap((grant) => grant.endsAt ?? []);
  return gained.length === 0
    ? "none"
    : ends.length < gained.length
      ? "forever"
      : { until: Math.max(...ends) };
};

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
    readonly oidcRunAttempt?: string | null;
  },
): AskSpec["repoRun"] {
  const repo = callerRepo(graph, caller.memberId);
  if (repo === null || !caller.oidcRepoId || !caller.oidcRunId) return undefined;
  const attempt = Number(caller.oidcRunAttempt);
  return {
    repo,
    repoId: caller.oidcRepoId,
    runId: caller.oidcRunId,
    ...(Number.isSafeInteger(attempt) && attempt > 0 ? { attempt } : {}),
  };
}

export const encodeSpec = (spec: AskSpec): store.Json => Schema.encodeSync(AskSpec)(spec) as store.Json;
export const decodeSpec = (json: store.Json): AskSpec => Schema.decodeUnknownSync(AskSpec)(json);

/** The text of a call whose op declares no Ask template: the op and its targets. The binding still covers the input. */
export const requirementsText = (op: string, requirements: readonly Requirement[]) =>
  `${op} ${requirements.map((need) => `${need.level} on ${targetKey(need)}`).join(", ")}`;

export { sha256Hex } from "../shared/sha256.ts";

/** The approved Ask of this exact call whose one-shot re-send has not run yet. */
export function unusedApproval(
  sql: SqlStorage,
  key: { caller: MemberId; op: string; argsHash: string },
  now: number,
): store.Ask | null {
  const [row] = sql
    .exec<{ id: string }>(
      // "+" keeps SQLite from the index of the states, where it reads each approval that did not expire.
      `SELECT id FROM asks WHERE state = 'approved' AND caller = ? AND shape = ? AND args_hash = ?
         AND json_extract(spec,'$.superseded') IS NULL AND json_extract(spec,'$.endedByPause') IS NULL AND coalesce(json_extract(spec, '$.revoked'), 0) = 0 AND +expires_at > ? AND json_extract(spec, '$.usedAt') IS NULL
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      key.caller,
      key.op,
      key.argsHash,
      now,
    )
    .toArray();
  return row === undefined ? null : store.getAsk(sql, row.id);
}

/** Whether this caller already made exactly this call on an approval, so its outcome tells the caller nothing new. */
export const ranOnApproval = (
  sql: SqlStorage,
  key: { readonly caller: MemberId; readonly op: string; readonly argsHash: string },
): boolean =>
  sql
    .exec(
      `SELECT 1 FROM asks WHERE state = 'approved' AND caller = ? AND shape = ? AND args_hash = ?
         AND json_extract(spec, '$.usedAt') IS NOT NULL LIMIT 1`,
      key.caller,
      key.op,
      key.argsHash,
    )
    .toArray().length > 0;

/**
 * The request whose approval made exactly this call already, with its answer. `linked`: the request that an earlier try
 * of the same command made. Any other one counts only while its Wires stand as it made them, because the same call after
 * somebody took them away is a new request.
 */
export function appliedRequest(
  sql: SqlStorage,
  graph: Graph,
  key: { readonly caller: MemberId; readonly op: string; readonly argsHash: string },
  linked: string | undefined,
  now: number,
): { readonly id: AskId; readonly data: unknown } | null {
  const id =
    linked ??
    sql
      .exec<{ id: string }>(
        `SELECT id FROM asks WHERE state = 'approved' AND caller = ? AND shape = ? AND args_hash = ?
           AND json_extract(spec, '$.applied') IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        key.caller,
        key.op,
        key.argsHash,
      )
      .toArray()[0]?.id;
  const ask = id === undefined ? null : store.getAsk(sql, id);
  if (ask === null || ask.caller !== key.caller) return null;
  const spec = decodeSpec(ask.spec);
  if (spec.applied === undefined) return null;
  const made = linked === undefined ? grantStatus(graph, key.caller, spec, now) : null;
  if (linked === undefined && (!made || made.active.length < made.wireIds.length)) return null;
  return { id: ask.id as AskId, data: spec.applied.data };
}

/** Keeps what the page said about the repository, in the same transaction as the answer. */
export function keepRepoLine(sql: SqlStorage, graph: Graph, ask: store.Ask): void {
  const known = repoLine(graph, decodeSpec(ask.spec));
  if (known !== null)
    sql.exec("UPDATE asks SET spec=json_set(spec,'$.newApp.known',?) WHERE id=?", known.text, ask.id);
}

/** The call came, so its run needs no other start. */
export function markUsed(sql: SqlStorage, id: AskId, now: number): void {
  sql.exec("UPDATE asks SET spec = json_set(spec, '$.usedAt', ?) WHERE id = ?", now, id);
  endRestart(sql, id);
}

/** For each thing that a call needs, one share of the caller: one that allows it, else one that asks this approver. */
function sharesOf(graph: Graph, ask: store.Ask, spec: AskSpec, now: number): string[] {
  const leaves = callerLeaves(graph, ask.caller as MemberId);
  const ids = spec.requirements.flatMap((need) => {
    const [share] = effectiveAudience(graph, need, now)
      .grants.filter(
        (grant) =>
          leaves.has(grant.leafId) &&
          covers(grant, need, grant.asks !== null || spec.callerPasskey === true) &&
          (grant.asks === null || grant.asks === ask.approver),
      )
      .sort(
        (a, b) =>
          Number(a.asks !== null) - Number(b.asks !== null) || (a.source.wireId < b.source.wireId ? -1 : 1),
      );
    return share ? [share.source.wireId] : [];
  });
  return [...new Set(ids)];
}

/**
 * From the start of a deploy on, its record compares the settings of the card, and no share ends it but the ones that it
 * runs on (`approval/bound-parts`). The approval keeps who asked and who approved, and the rest.
 */
export function bindStarted(sql: SqlStorage, graph: Graph, id: AskId, now: number): void {
  const ask = store.getAsk(sql, id)!;
  const old = decodeSpec(ask.spec);
  const spec = { ...old, shares: sharesOf(graph, ask, old, now) };
  sql.exec(
    "UPDATE asks SET spec=json_set(spec,'$.shares',json(?),'$.answer.review',?) WHERE id=?",
    JSON.stringify(spec.shares),
    reviewKey(graph, ask, spec, now, spec.answer),
    id,
  );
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
  /** The request that took the place of this one, when the viewer may read it. */
  readonly newer?: string | null;
  /** The connected app that asks, for this viewer. */
  readonly app?: AskingApp | null;
  /** How kitshn starts the workflow run again (`restartOf`). Missing: it does not, or this is a list. */
  readonly restart?: Restart | undefined;
  /** What became of the button press that asked (`pressed`). */
  readonly press?: Pick<RequestView, "ran" | "why"> | null;
  /** Why nothing leads to the call any more (`endOf`). A list of open requests leaves it out. */
  readonly ended?: "changed" | "paused" | "time" | null;
}

export interface AskPlaceChoice {
  readonly id: CardId;
  readonly label: string;
  readonly detail: string;
  /** The names of the Member sets that hold the machine. */
  readonly sets: readonly string[];
  readonly online: boolean;
  readonly canApprove: boolean;
  /** Whether the connected daemon enforces the Compose containment guard (`K-818`, protocol 4.6). */
  readonly composeGuard?: boolean;
}

/** What the approver answers for: the first requirement that waits for them. */
export const askTarget = (spec: Pick<AskSpec, "pending" | "requirements">): Requirement | undefined =>
  spec.pending[0]?.requirement ?? spec.requirements[0];

/** Nothing waits for this request any more, not even the call that it allows. */
const isOver = (ask: store.Ask, spec: AskSpec, now: number) =>
  ask.expiresAt <= now ||
  (ask.state !== "pending" &&
    !(
      ask.state === "approved" &&
      // With a yes for longer, the caller has the access already.
      spec.answer?.duration === "once" &&
      spec.usedAt === null &&
      !spec.applied &&
      !spec.superseded &&
      !spec.revoked
    ));
/**
 * How this reader reads an address that the caller typed (`state/addresses`). Whoever can approve the request needs it
 * whole while it waits. Somebody else in the group of approvers can only deny it, and reads its domain. Once it is over,
 * only its caller and whoever reads addresses read more than "somebody", as for a request of several people.
 */
export const typedFor = (
  graph: Graph,
  ask: store.Ask,
  spec: AskSpec,
  reader: MemberId,
  now: number,
  /** Something that it decides on changed, so nobody can approve it any more. */
  ended = false,
): (<T>(value: T) => T) => {
  const waits = !ended && !isOver(ask, spec, now);
  const whole =
    reader === ask.caller ||
    readsAddresses(graph, reader, now) ||
    (waits && readsAsk(graph, ask, reader, now) && couldApprove(graph, spec, reader, now));
  if (whole) return (value) => value;
  const hides: Hides = { domain: waits, typed: spec.typed ?? [] };
  return (value) => withoutAddresses(value, hides);
};

/**
 * Whoever asked for a new app does not learn from their own request whether kitshn has its domain. Whoever decides reads
 * the lines, so they read this too.
 */
function domainStaysHidden(
  graph: Graph,
  ask: store.Ask,
  spec: AskSpec,
  viewer: MemberId | undefined,
  now: number,
) {
  return (
    spec.op === "deploy.ensure_card" &&
    viewer === ask.caller &&
    decisionDetails(graph, ask, spec, viewer, now).effects.length === 0 &&
    // Somebody who can approve their own request may give the domain, so they read all of it.
    approvalProblem(graph, ask, viewer, now) !== null
  );
}
/** For how long they asked. A new domain is only for once, and that would tell the domain apart. */
export const durationFor = (...of: Parameters<typeof domainStaysHidden>) =>
  of[2].oneUse && !domainStaysHidden(...of) ? "once" : of[2].requestedDuration;

/**
 * The Ask as the Approval UI reads it, with the names it shows, so `/ask/<askId>` renders without `/api/state`. Only
 * the caller and the approvers read it. A Member, card or Room that is gone shows its id. When the Ask carries
 * `placeCriteria`, matching machines are resolved LIVE from the current graph and machine status so a machine added to
 * a set appears immediately on existing pending Asks.
 */
export function askView(ask: store.Ask, graph: Graph, now: number, options?: AskViewOptions) {
  const spec = decodeSpec(ask.spec);
  const caller = graph.members.get(ask.caller);
  const main = askTarget(spec);
  if (main === undefined) throw new Error(`Ask ${ask.id} has no requirement`);
  const card = main.targetKind === "card" ? (graph.cards.get(main.targetId) ?? null) : null;
  const roomId = main.targetKind === "room" ? main.targetId : (card?.roomId ?? null);
  const room = roomId === null ? null : (graph.rooms.get(roomId) ?? null);
  let choices: AskPlaceChoice[] | null = null;
  if (spec.placeCriteria !== undefined) {
    choices = placesFor(graph, spec, options?.machineStatus).map((place) => {
      const canApprove =
        options?.viewer === undefined || holds(graph, options.viewer, onPlace(spec, place.id), now);
      return {
        id: place.id,
        label: place.name,
        detail: place.os ?? (place.online ? "online" : "offline"),
        sets: [...place.sets],
        online: place.online,
        canApprove,
        ...(place.composeGuard === undefined ? {} : { composeGuard: place.composeGuard }),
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
            passkey: spec.callerPasskey ?? false,
            approverId: ask.approver as MemberId,
            counts: spec.counts as readonly MemberId[] | undefined,
            gains: spec.gains as readonly MemberId[] | undefined,
            requirements: spec.requirements,
            requestedWire: requestedGrant(spec),
          },
        },
        spec.client?.wires ?? [],
        now,
      );
    } catch (error) {
      // A pending Ask whose card or Room was deleted stays readable in the queue (its card shows as an id).
      if (!(error instanceof MissingError)) throw error;
    }
  }
  const decision = decisionDetails(graph, ask, spec, viewer, now);
  const hides = domainStaysHidden(graph, ask, spec, viewer, now);
  /** Whoever sees the domain knows that it is here. */
  const sees = (need: Requirement) =>
    !isNewDomain(spec.op, need) &&
    (holdsTopRoom(graph, viewer!, READ_MAP, now) ||
      effectiveAudience(graph, asTarget(need), now).grants.some(({ leafId }) =>
        leavesOf(graph, viewer!).has(leafId),
      ));
  const told = (need: Requirement) => !hides || !ofDomain(graph, spec.op, need) || sees(need);
  /** For names only. What the request is bound to comes from `graph`. */
  const shown = viewer === undefined ? graph : shownGraph(graph, viewer, now);
  const view = {
    ...decision,
    review:
      viewer !== undefined && (viewer !== ask.caller || decision.effects.length > 0)
        ? displayReview(graph, ask, spec, now)
        : null,
    // The approver of a page can also allow new versions for a day, so once is not the only choice.
    oneUse: spec.oneUse === true && spec.publish === undefined && !hides,
    lasting: spec.lasting === true,
    newVersions: spec.publish !== undefined,
    id: ask.id,
    caller: ask.caller,
    callerName: nameOf(shown, ask.caller),
    callerVerifier: caller?.kind === "leaf" ? caller.verifier : null,
    app: options?.app ?? null,
    approver: ask.approver,
    approverName: nameOf(shown, ask.approver),
    op: spec.op,
    text: spec.text,
    spots: spec.spots ?? [],
    requirements: spec.requirements.filter(told),
    pending: spec.pending.filter(({ requirement }) => told(requirement)),
    pendingGrants:
      viewer === undefined || viewer === ask.caller
        ? []
        : spec.pending.map(({ requirement: need, needsPasskey }) => {
            const card = need.targetKind === "card" ? graph.cards.get(need.targetId) : null;
            const room = card && !isZoneCard(card) ? roomTarget(card.roomId) : need;
            const op = need.op ?? spec.op;
            return {
              op,
              level: need.level,
              card: title(graph, need),
              room: title(graph, room),
              needsPasskey,
              full: isValueReadOp(op) ? [SECRETS_READ_ALL, VALUES_READ_ALL].join(", ") : "full " + need.level,
            };
          }),
    /** Why this viewer cannot approve it, although they read it and can deny it. */
    cannotApprove:
      viewer !== undefined && ask.state === "pending" && graph.members.get(viewer)?.kind === "leaf"
        ? approvalProblem(graph, ask, viewer, now)
        : null,
    /** The viewer's approval goes through the passkey route (K-1723): its own Wires or the pending ones need one. */
    needsPasskey:
      spec.personPasskey === true || approverNeedsPasskey || spec.pending.some((entry) => entry.needsPasskey),
    cardId: main.targetKind === "card" ? main.targetId : null,
    cardName: main.targetKind === "card" ? (card === null ? main.targetId : cardTitle(card)) : null,
    roomId,
    roomName: roomId === null ? null : (room?.name ?? roomId),
    intent: spec.intent,
    labels: spec.labels ?? null,
    requestedDuration: durationFor(graph, ask, spec, viewer, now),
    placeRunsOn: spec.placeCriteria === undefined ? null : runOnText(spec.placeCriteria.runsOn),
    /** Only a machine that finished its join is among `choices`. */
    ...(spec.placeCriteria?.site && { site: true }),
    choices,
    chosenPlaceId: spec.answer?.choice ?? null,
    deploy: deployView(spec, ask, shown, now, viewer, decision.effects.length > 0),
    share: spec.share
      ? {
          level: spec.share.level,
          endsAt: spec.share.endsAt,
          timeZone: spec.share.timeZone ?? null,
          // Only who sees every Member learns which addresses kitshn knows.
          people: decision.effects.length > 0 ? recipientViews(shown, spec.share) : null,
        }
      : null,
    answeredBy: spec.answer?.by ?? null,
    answeredByName: spec.answer === null ? null : nameOf(shown, spec.answer.by),
    chosenDuration: spec.answer?.duration ?? null,
    state: options?.ended ? ("expired" as const) : ask.state,
    /** What it decides on changed, so nobody can approve it, or use its approval, any more. */
    changed: options?.ended === "changed" || options?.ended === "paused",
    endedByPause: options?.ended === "paused",
    createdAt: ask.createdAt,
    expiresAt: ask.expiresAt,
    /** A newer request for the same app took the place of this one. */
    replaced: spec.replaced === true,
    /** The request that took the place of this one: its id, for who may read it. */
    newer: options?.newer ?? null,
    /** The app came to exist while this request was open, so nothing is left to decide. */
    exists: spec.exists === true,
    /** What happens with the workflow run that waits for this approval. The run itself learns nothing about it. */
    run:
      viewer === undefined || viewer === ask.caller
        ? null
        : runView(
            ask,
            spec,
            // kitshn starts no run for an approval that a Pause ended.
            options?.ended === "paused" ? undefined : options?.restart,
            now,
            options?.ended === "changed" || options?.ended === "paused",
          ),
    /** What became of the button press that asked, once somebody approved it. */
    ran: options?.press?.ran ?? null,
    why: options?.press?.why ?? null,
  };
  const own = ownRequest(ask, spec, viewer);
  // A repository that asks learns nothing about the map from its own request.
  return own === null
    ? viewer === undefined
      ? view
      : toldView(view, typedFor(graph, ask, spec, viewer, now, options?.ended != null))
    : {
        ...view,
        text: own.text,
        spots: [],
        approver: own.approver,
        approverName: own.approver,
        requirements: [],
        pending: [],
        cardId: null,
        cardName: null,
        roomId: null,
        roomName: null,
        choices: null,
        chosenPlaceId: null,
        deploy: null,
        answeredBy: spec.answer === null ? null : own.approver,
        answeredByName: spec.answer === null ? null : own.approver,
      };
}

/** Who got a share keeps a name, where an address would stand cut. */
const toldView = <V extends { readonly share: { readonly people: readonly RecipientView[] | null } | null }>(
  view: V,
  tell: (value: V) => V,
): V => {
  const told = tell(view);
  if (told === view) return view;
  const people = told.share?.people?.map((each) => ({
    ...each,
    address: null,
    // The same for an address that somebody has as for one that nobody has.
    name: each.address ?? each.name,
    notes: [],
  }));
  return people ? { ...told, share: { ...told.share, people } } : told;
};

/** What stands for the names in the request of a new app when its own repository reads it, or null for anyone else. */
export const ownRequest = (
  ask: Pick<store.Ask, "caller">,
  spec: Pick<AskSpec, "newApp">,
  viewer: string | undefined,
) =>
  spec.newApp && viewer === ask.caller
    ? { text: spec.newApp.text, approver: spec.newApp.owner ? "an owner" : "an approver" }
    : null;

/**
 * The deploy part of an Ask for the Approval UI. The Rooms and Members that the approver may pick for its own
 * Wires go only to a viewer who is not the caller, so a repo that asks learns no names of the map.
 */
function deployView(
  spec: AskSpec,
  ask: store.Ask,
  graph: Graph,
  now: number,
  viewer: MemberId | undefined,
  showEffects: boolean,
) {
  const { deploy } = spec;
  if (!deploy) return null;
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
    roomName: graph.rooms.get(deploy.roomId)?.name ?? deploy.roomId,
    missingRoom: deploy.missingRoom,
    wires: suggestedFor(graph, deploy.wires, viewer, now).map((wire) => ({
      ...wire,
      asksName: wire.asks === null ? null : nameOf(graph, wire.asks),
    })),
    envSummary: deploy.envSummary,
    ...(deploy.hostAccess !== undefined && deploy.hostAccess.length > 0
      ? { hostAccess: deploy.hostAccess }
      : {}),
    transition:
      deploy.transition === undefined
        ? null
        : transitionView(graph, deploy.transition, spec.requirements, showEffects),
    approvedWires: approver && ask.state === "approved" ? (spec.answer?.wires ?? null) : null,
    approvedRoom: ask.state === "pending" ? null : (spec.answer?.room ?? null),
    inherited: approver && controls(KITSHN_ROOM_ID) ? inheritedAccess(graph, KITSHN_ROOM_ID, now) : [],
    open: approver && isOpen(graph, KITSHN_ROOM_ID, now),
    rooms: approver
      ? cardRooms(graph).map((room) => {
          const canPlace = controls(room.id);
          return {
            id: room.id,
            name: room.name,
            parentRoomId: room.parentRoomId,
            canPlace,
            inherited: canPlace ? inheritedAccess(graph, room.id, now) : [],
            open: isOpen(graph, room.id, now),
          };
        })
      : [],
    members: approver
      ? [...graph.members.values()]
          .filter(
            (member) =>
              // Its request says who gets in (`SIGNED_IN_LINE`) only when the recipe suggests it.
              member.id !== KERNEL_SETS.signedIn.id || suggestsSignedIn(deploy.wires),
          )
          .map((member) => ({
            id: member.id,
            name: nameOf(graph, member.id),
            kind: member.kind,
            verifier: member.kind === "leaf" ? member.verifier : null,
            open: leavesOf(graph, member.id).has(EVERYONE_MEMBER_ID),
          }))
      : [],
  };
}

/** The retirement identifies the card even when only the Room or another card needs approval. */
function transitionView(
  graph: Graph,
  move: typeof TransitionSchema.Type,
  requirements: readonly Requirement[],
  showEffects: boolean,
) {
  const card = requirements.find((need) => need.op === "cf-app.teardown" || need.op === "compose.remove");
  if (card?.targetKind !== "card") throw new Error("Site move has no predecessor card");
  return {
    ...move,
    cardId: card.targetId,
    cardName: showEffects ? title(graph, card) : card.targetId,
    fromPlaceName: placeTitle(graph, move.fromPlaceId),
    toPlaceName: placeTitle(graph, move.toPlaceId),
  };
}

const placeTitle = (graph: Graph, placeId: string | null) => {
  const place = placeId === null ? undefined : graph.cards.get(placeId);
  return place === undefined ? placeId : cardTitle(place);
};

/** What `GET /api/asks/<askId>` and each entry of `GET /api/asks/pending` hold. */
export type AskView = ReturnType<typeof askView>;

/**
 * Whether `viewer` reads `ask` and may deny it: a leaf of its approver Member. Closing a request is always safe, so
 * who may not approve it (`approvesAsk`) still can. When the approver holds `everyone`, a
 * signed-in leaf whose Wires run the call at once also does (Guardrail 2: only such a leaf can answer), so the Ask
 * reaches only those who can answer it. `everyone` itself, a visitor with no login, never reads or answers an Ask.
 */
export function readsAsk(graph: Graph, ask: store.Ask, viewer: MemberId, now: number): boolean {
  const leaf = graph.members.get(viewer);
  if (viewer === EVERYONE_MEMBER_ID || leaf?.kind !== "leaf") return false;
  if (viewer !== ask.caller && !mayHoldDuty(leaf)) return false;
  const approvers = leavesOf(graph, ask.approver as MemberId);
  if (approvers.has(viewer)) return isPerson(graph, viewer) || !decodeSpec(ask.spec).newApp?.owner;
  if (!approvers.has(EVERYONE_MEMBER_ID)) return false;
  const { requirements } = decodeSpec(ask.spec);
  const request = { caller: viewer, passkey: canUsePasskey(leaf.verifier), requirements };
  return evaluateRule(graph, request, now).verdict === "run";
}

/**
 * Whether `ask` waits for `viewer`: they read it and the rule lets them approve it. Whoever gets a message, a count or
 * an Approve button passes here, so nobody is asked for an answer that kitshn then refuses.
 */
export function approvesAsk(graph: Graph, ask: store.Ask, viewer: MemberId, now: number): boolean {
  return readsAsk(graph, ask, viewer, now) && approvalProblem(graph, ask, viewer, now) === null;
}

/** Whether one of these logins could say yes to `ask` as it is now, also with a passkey that they do not have yet. */
export const leafCanAnswer = (
  graph: Graph,
  logins: readonly MemberId[],
  ask: Pick<store.Ask, "caller" | "approver">,
  spec: AskSpec,
  now: number,
) =>
  canAnswer(
    graph,
    logins,
    {
      caller: ask.caller as MemberId,
      passkey: spec.callerPasskey ?? false,
      approverId: ask.approver as MemberId,
      counts: spec.counts as readonly MemberId[] | undefined,
      gains: spec.gains as readonly MemberId[] | undefined,
      requestedWire: requestedGrant(spec),
    },
    [spec.requirements],
    now,
  );

/**
 * Why the rule does not let this reader approve `ask`, in words, or null. Their own access counts only for a request
 * that somebody could answer as it stood (`answerable`). Another one depends on what the approver picks, such as a
 * machine, so everybody in the group is asked.
 */
export function approvalProblem(
  graph: Graph,
  ask: store.Ask,
  viewer: MemberId,
  now: number,
  /** What the answer adds, such as the machine that the approver picks. */
  added: readonly Requirement[] = [],
): string | null {
  const spec = decodeSpec(ask.spec);
  const refusal = approvalRefusal(
    graph,
    () => spec.answerable !== true || leafCanAnswer(graph, [viewer], ask, spec, now),
    {
      caller: ask.caller as MemberId,
      passkey: spec.callerPasskey ?? false,
      approverId: ask.approver as MemberId,
      counts: spec.counts as readonly MemberId[] | undefined,
      gains: spec.gains as readonly MemberId[] | undefined,
      requirements: [...spec.requirements, ...added],
    },
    viewer,
    now,
  );
  return refusal === null ? null : refusalSentence(refusal);
}

function approvalRefusal(
  graph: Graph,
  holdsEnough: () => boolean,
  approval: AnswerRequest["ask"],
  viewer: MemberId,
  now: number,
): Refusal | null {
  try {
    if (mayApprove(graph, viewer, approval, now))
      return holdsEnough() ? null : { reason: "approver-lacks-level" };
    if (principalOf(graph, viewer).id !== principalOf(graph, approval.caller).id)
      return { reason: "not-an-approver" };
    // Another login helps only if the share lets this person approve their own requests.
    if (allowsOwnRequest(graph, approval, now)) return { reason: "app-cannot-approve" };
    const approver = graph.members.get(approval.approverId);
    // The request names its approver to each reader. One that is this person alone names nobody else.
    return {
      reason: "own-request",
      approver: approver?.kind === "set" ? publicName(graph, approver.id) : null,
    };
  } catch (error) {
    // Its Card or Room is gone, so the request ends (`endOf`).
    if (error instanceof MissingError) return { reason: "request-gone" };
    throw error;
  }
}

/** Who hears of an Ask: its caller and every leaf that `readsAsk`. Never `everyone`, which has no tab. */
export function askAudience(graph: Graph, ask: store.Ask, now: number): MemberId[] {
  const approvers = leavesOf(graph, ask.approver as MemberId);
  const candidates = approvers.has(EVERYONE_MEMBER_ID) ? graph.members.keys() : approvers;
  const leaves = [...candidates].filter((id) => readsAsk(graph, ask, id, now));
  return [...new Set([...leaves, ask.caller as MemberId])].filter((id) => id !== EVERYONE_MEMBER_ID);
}

/** Who hears that `ask` waits for an answer: its caller and who can give it. */
export const askedAudience = (graph: Graph, ask: store.Ask, now: number): MemberId[] =>
  askAudience(graph, ask, now).filter((id) => id === ask.caller || approvesAsk(graph, ask, id, now));

/** Synchronous so no request interleaves the graph check and the write. Keep the keyed input binding private. */
export const fingerprint = (binding: string, value: unknown) =>
  createHmac("sha256", binding).update(canonicalJson(value)).digest("hex");

const title = (graph: Graph, target: Target) =>
  target.targetKind === "room"
    ? (graph.rooms.get(target.targetId)?.name ?? target.targetId)
    : graph.cards.get(target.targetId)?.name || target.targetId;
const label = (graph: Graph, target: Target) => showValue(title(graph, target));
/** `run commands on laptop`: a right in the words of a person. */
export const rightWords = (graph: Graph, need: Requirement) =>
  need.op === null
    ? `control ${label(graph, need)}`
    : `${wantWords(need.op, { kind: need.targetKind })} ${label(graph, need)}`;
const needWords = (graph: Graph, need: Requirement) =>
  (need.op === null
    ? `Needs ${need.level} on ${label(graph, need)}.`
    : `Needs the right to ${rightWords(graph, need)}.`) + (need.why === undefined ? "" : ` ${need.why}`);
type Permission = Pick<Grant, "level" | "ops" | "needsPasskey" | "asks" | "self" | "endsAt"> & {
  readonly id?: WireId;
  readonly source?: Grant["source"];
  readonly requirements?: readonly WireRequirement[] | undefined;
};
export const requirementsOf = (graph: Graph, grant: Permission) => {
  if (grant.requirements) return grant.requirements;
  const id = grant.source?.wireId ?? grant.id;
  return id === undefined ? undefined : combinedRequirements(graph, id);
};
const rowsOfGrant = (graph: Graph, grant: Permission) => {
  const { asks, needsPasskey, self } = grant;
  return (
    requirementsOf(graph, grant) ??
    normalizeWireRequirements({ asks, needsPasskey, ...(self === false ? { self } : {}) })
  );
};
/** Every approval that a Wire needs. A combined Wire can need several. */
export const approvalsOf = (graph: Graph, wire: Permission): readonly Approval[] =>
  rowsOfGrant(graph, wire).filter((row) => row.kind === "approval");
const approversOf = (graph: Graph, wire: Permission) =>
  approvalsOf(graph, wire).map(({ memberId }) => memberId);
const ageText = (ms: number) => (ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000} s`);
/** What the access asks for each time. */
const termsOf = (graph: Graph, grant: Permission) => {
  const approvers = approvalsOf(graph, grant).map(
    ({ memberId, self }) =>
      showValue(nameOf(graph, memberId)) + (self ? "" : " (never for their own request)"),
  );
  return [
    ...(requirementsOf(graph, grant)?.map((row) => {
      if (row.kind === "approval") return null;
      if (row.kind === "page") return `after a yes of ${AT_PAGE_NAME}`;
      if (row.kind === "signed-check") return `with the signed check ${showValue(row.predicate)}`;
      if (row.maxAgeMs === null) return "with passkey";
      return row.maxAgeMs === 0
        ? "with passkey every time"
        : `with a passkey login from the last ${ageText(row.maxAgeMs)}`;
    }) ?? [grant.needsPasskey ? "with passkey" : null]),
    approvers.length ? `with approval from ${approvers.join(" and ")}` : null,
  ].filter((term) => term !== null);
};
export const permission = (graph: Graph, grant: Permission) =>
  [
    grant.level,
    grant.ops?.join(", "),
    ...termsOf(graph, grant),
    grant.endsAt === null ? null : untilText(grant.endsAt),
  ]
    .filter(Boolean)
    .join(" ");
/** What a grant lets somebody do with `name`: `see Shop`, `restart Shop (with passkey) through Family`. */
const doesWith = (graph: Graph, grant: Grant, on: Target, name: string) => {
  const terms = [...termsOf(graph, grant), ...(grant.endsAt === null ? [] : [untilText(grant.endsAt)])];
  return [
    grant.ops === null
      ? `${LEVEL_VERBS[grant.level]} ${name}`
      : grant.ops.map((op) => mayDo(op, { kind: on.targetKind, name })).join(", "),
    ...(terms.length > 0 ? [`(${terms.join(", ")})`] : []),
    ...throughOf(graph, grant),
  ].join(" ");
};
/** The group that somebody has it from. Their own share needs no word. */
const throughOf = (graph: Graph, { leafId, source }: Grant) =>
  source.who === leafId ? [] : [`through ${showValue(nameOf(graph, source.who))}`];
export const LEVEL_VERBS = { view: "see", use: "use", control: "control" } as const satisfies Record<
  Level,
  string
>;
const untilText = (endsAt: number) => `until ${new Date(endsAt).toISOString()}`;

const moves = operationSet("card.move", "room.move", "room.turn_into_room");
export const affectedTargets = (graph: Graph, spec: AskSpec, requirements = spec.requirements) => {
  const targets = new Map(requirements.map((need) => [targetKey(need), asTarget(need)]));
  // Private Ask bindings include descendants even when the caller sees only part of the Room.
  if (spec.op.startsWith("wire.")) {
    const rooms = new Set(requirements.filter((r) => r.targetKind === "room").map((r) => targetKey(r)));
    if (rooms.size)
      for (const child of visibleDescendants(graph, rooms, null)) targets.set(targetKey(child), child);
  }
  const first = spec.requirements[0];
  if (first?.targetKind === "room" && moves.has(spec.op))
    for (const card of graph.cards.values())
      if (card.roomId === first.targetId) targets.set(targetKey(cardTarget(card.id)), cardTarget(card.id));
  return [...targets.values()];
};

// A change to a leaf also affects every identity and nested set above it. Include new
// parents on recheck, even if they have no direct edge to the original subject.
function membershipContext(graph: Graph, subjects: readonly string[], now: number) {
  const ids = new Set(subjects);
  const parents = new Map<string, MemberId[]>();
  for (const member of graph.members.values())
    for (const child of childrenOf(member)) {
      const list = parents.get(child) ?? [];
      list.push(member.id);
      parents.set(child, list);
    }
  for (const id of ids) for (const parent of parents.get(id) ?? []) ids.add(parent);
  return {
    members: [...ids].map((id) => reviewMember(graph.members.get(id))),
    wires: [...graph.wires.values()].filter(
      (wire) => isActive(wire, now) && [wire.who, ...approversOf(graph, wire)].some((id) => ids.has(id)),
    ),
  };
}

/** What a request decides on, so that it ends when one of these is another one: who asks, whom it names, and the parts of
 * each target that its operation reads or replaces (ask-binds.ts). Never send this material to clients. A deploy answer
 * also binds its chosen Room, recipients and machine. */
export function reviewKey(
  ordinary: Graph,
  ask: Pick<store.Ask, "argsHash" | "caller" | "approver">,
  spec: AskSpec,
  now: number,
  answer?: AskSpec["answer"],
  /** false: everything but who can open the targets. */
  withAudience = true,
) {
  const graph = reviewGraph(ordinary);
  const binds = bindsOf(spec.op);
  const started = spec.usedAt !== null;
  const { shares } = spec;
  const leaves = shares && callerLeaves(graph, ask.caller as MemberId);
  const audience = withAudience && binds.audience !== "none" && !(started && binds.audience === "approver");
  const fields = binds.untilStart && started ? [] : spec.fields;
  const requirements = [...spec.requirements, ...(answer?.requirements ?? [])];
  const targets = affectedTargets(graph, spec, requirements).map((target) => {
    const card = target.targetKind === "card" ? graph.cards.get(target.targetId) : undefined;
    const row =
      target.targetKind === "room"
        ? graph.rooms.get(target.targetId)
        : card && boundCard(graph, card, spec.op, fields);
    if (!row) return null;
    const grants = audience
      ? effectiveAudience(graph, target, now).grants.filter((grant) => {
          // A deletion says who loses their own access. What the Room gives them stays.
          if (spec.op.endsWith(".delete") && targetKey(grant.source.on) !== targetKey(target)) return false;
          if (spec.deploy && !spec.deploy.transition && target.targetKind === "card") return false;
          return !answer?.grants?.some((g) => g.id === grant.source.wireId);
        })
      : shares
        ? effectiveAudience(graph, target, now).grants.filter(
            (grant) => leaves!.has(grant.leafId) && shares.includes(grant.source.wireId),
          )
        : [];
    return { row, grants };
  });
  const subjects = [
    ...(spec.subjects ?? []),
    ...(answer?.wires ?? []).flatMap((wire) => [
      ...("memberId" in wire.who ? [wire.who.memberId] : []),
      ...(wire.asks ? [wire.asks] : []),
    ]),
  ];
  // A renamed set still denotes the same recipients. Bind its id, kind and actual leaves.
  const members = [...subjects, ...(spec.receivers ?? [])].map((id) => [
    id,
    graph.members.get(id)?.kind,
    [...(graph.leavesOf.get(id) ?? [])].map((leaf) => {
      const member = graph.members.get(leaf);
      // The Member of a machine stays when the machine goes, and when somebody connects another computer as it.
      return member?.kind === "leaf" && member.verifier === "place"
        ? [reviewMember(member), computerBehind(graph, member)]
        : reviewMember(member);
    }),
  ]);
  const newRoom = answer?.room && "create" in answer.room ? answer.room.create : null;
  const conflict =
    newRoom && [...graph.rooms.values()].find((room) => room.name.toLowerCase() === newRoom.toLowerCase());
  // The grants of a target name its people, so they miss a group that holds nobody yet.
  const membership =
    spec.op === "member.set" ||
    spec.op === "member.delete" ||
    spec.op === "device.invite" ||
    (spec.op === "change.undo" && spec.subjects !== undefined)
      ? membershipContext(graph, subjects, now)
      : undefined;
  // A grant only describes combined requirements, so the exact ones go in beside it.
  const combined = combinedOf(graph, [
    ...(spec.wire ? [spec.wire] : []),
    ...targets.flatMap((target) => target?.grants.map((grant) => grant.source.wireId) ?? []),
    ...(membership?.wires.map((wire) => wire.id) ?? []),
  ]);
  return fingerprint(ask.argsHash, {
    caller: reviewMember(graph.members.get(ask.caller)),
    approver: ask.approver,
    targets,
    ...(spec.wire ? { wire: graph.wires.get(spec.wire) ?? null } : {}),
    members,
    ...(membership ? { membership } : {}),
    ...(combined.length ? { combined } : {}),
    requirements,
    run: spec.run,
    oneUse: spec.oneUse,
    ...(spec.again ? { again: true } : {}),
    ...(spec.requestedWire ? { requestedWire: spec.requestedWire } : {}),
    ...(spec.share ? { holders: shareHolders(graph, spec.share) } : {}),
    pending: spec.pending,
    effects: spec.effects,
    deploy: spec.deploy,
    conflict,
    approverLeaf: answer ? reviewMember(graph.members.get(answer.by)) : null,
    approved: answer ? [answer.choice, answer.room, answer.wires] : null,
  });
}

const combinedOf = (graph: Graph, ids: readonly string[]) =>
  [...new Set(ids)].sort().flatMap((id) => {
    const requirements = combinedRequirements(graph, id);
    return requirements ? [[id, requirements] as const] : [];
  });

/** Bind the form's additional Room, machine and recipient choices, including inherited access. */
export function displayReview(ordinary: Graph, ask: store.Ask, spec: AskSpec, now: number) {
  const base = spec.review ?? reviewKey(ordinary, ask, spec, now);
  if (!spec.deploy || spec.deploy.transition) return base;
  const graph = reviewGraph(ordinary);
  const wires = [...graph.wires.values()].filter((wire) => wire.targetKind === "room" && isActive(wire, now));
  const known = repoLine(ordinary, spec);
  const combined = combinedOf(
    graph,
    wires.map((wire) => wire.id),
  );
  return fingerprint(ask.argsHash, [
    base,
    [...graph.rooms.values()],
    [...graph.members.values()].map(reviewMember),
    wires,
    [...graph.cards.values()].filter((card) => card.capabilities.place !== undefined),
    ...(combined.length ? [combined] : []),
    ...(known === null ? [] : [known.text]),
  ]);
}

/** What a Wire allows and where: its level, ops, approvals and end. The words are the same for a new and an old one. */
/** `can view Journal, with passkey` */
export const canText = (graph: Graph, grant: Permission & Target) =>
  [
    `can ${grant.level} ${label(graph, grant)}`,
    ...(grant.ops === null ? [] : [`only ${grant.ops.join(", ")}`]),
    ...termsOf(graph, grant),
  ].join(", ");

export const previousWireEffect = (graph: Graph, wire: Wire, verb: "Replace" | "Remove") =>
  `${verb} the Wire of ${showValue(nameOf(graph, wire.who))}: ${canText(graph, wire)}, ${endText(wire.endsAt)}`;

/** Only for readers allowed to see the entire recipient set. Approval duration is separate. */
export function requestedWireEffects(
  graph: Graph,
  wire: Target & Pick<Wire, "who" | "level" | "ops" | "needsPasskey" | "asks" | "endsAt">,
  sees: Sees,
  /** Of a combined Wire that the graph does not hold, such as one that Undo brings back. */
  requirements?: readonly WireRequirement[],
  /** The lines that say who gets it (`wireImpact`), so this names nobody of a group. */
  impact?: readonly AskLine[],
) {
  const grant = { ...wire, requirements };
  const lines: AskLine[] = [];
  const headline = `${showValue(nameOf(graph, grant.who))} ${canText(graph, grant)}, ${endText(grant.endsAt)}.`;
  lines.push(line.change(headline));
  // Where the impact says it, it also says what opens.
  const opens = impact?.some(({ kind }) => kind === "public") === true;
  if (!opens && receivesWire(grant, "everyone") && leavesOf(graph, grant.who).has(EVERYONE_MEMBER_ID))
    lines.push(line.open("This Wire includes Everyone. Anyone on the internet receives this access."));
  const recipient = graph.members.get(grant.who);
  const machine = machineLine(graph, grant.who, sees);
  if (machine !== null) lines.push(machine);
  if (grant.who === KERNEL_SETS.signedIn.id) lines.push(SIGNED_IN_LINE);
  else if (impact !== undefined) {
    if (recipient?.kind === "set")
      lines.push(line.change(`Later members of ${showValue(nameOf(graph, grant.who))} get this access too.`));
  } else if (recipient?.kind !== "leaf") {
    const audience = [...leavesOf(graph, grant.who)].filter((id) =>
      receivesWire(grant, getLeaf(graph, id).verifier),
    );
    const them = people(graph, audience, shownName(graph));
    lines.push(
      ...(audience.length === 0
        ? [line.change("Nobody has it by this share yet. Later members get it.")]
        : told(`Now that is ${them.text}. Later members get it too.`, [them])),
    );
  }
  return { headline, lines };
}

/** Whether `grant` gives its leaf more than it held in `before`: another way to the same access is no new access. */
const widens = (before: Graph, held: readonly Grant[], after: Graph, grant: Grant) =>
  !held.some(
    (each) =>
      each.leafId === grant.leafId &&
      LEVELS.indexOf(each.level) >= LEVELS.indexOf(grant.level) &&
      (each.ops === null || canonicalJson(each.ops) === canonicalJson(grant.ops)) &&
      asksNoMore(before, each, after, grant) &&
      (each.endsAt === null || (grant.endsAt !== null && each.endsAt >= grant.endsAt)),
  );
/** `asks` and `needsPasskey` only describe a combined Wire, so its exact requirements decide here. */
function asksNoMore(before: Graph, held: Grant, after: Graph, grant: Grant) {
  const requirements = requirementsOf(before, held);
  return requirements
    ? canonicalJson(requirements) === canonicalJson(requirementsOf(after, grant) ?? null)
    : (held.asks === null ||
        held.asks === grant.asks ||
        approversOf(after, grant).some((id) => id === held.asks)) &&
        (!held.needsPasskey || grant.needsPasskey);
}

/** What a change of the map does, as lines, and the access that it adds. */
export interface Proposal {
  readonly headline?: string;
  readonly lines: readonly AskLine[];
  readonly gained: readonly { readonly endsAt: number | null }[];
  /** What the lines about people looked at, so that the request ends when it is something else. */
  readonly looked?: Looked | undefined;
}

/** The changes whose page compares the map before and after them. The others say what they do from their call. */
export const COMPARES_MAP = operationSet(
  "card.create",
  "card.move",
  "card.set_place",
  "card.delete",
  "room.move",
  "room.turn_into_room",
  "room.delete",
  "organize.createRoomAndMove",
  "change.undo",
);

/** Stand for who and what in a line until it is known how many they are. No name holds such a character. */
const [WHO, HERE] = ["\u0001", "\u0002"];
const put = (text: string, who: string, what: string) =>
  text.replaceAll(WHO, () => who).replaceAll(HERE, () => what);
const shownName = (graph: Graph) => (id: MemberId) => showValue(nameOf(graph, id));

/** The names in these maps, which are the ones that the readers see. */
const namesOn = (before: Graph, after: Graph): Names => {
  const on = (target: Target) => Said.of([label(isOnMap(before, target) ? before : after, target)], []);
  return {
    card: (id) => on(cardTarget(id as CardId)),
    room: (id) => on(roomTarget(id as RoomId)),
    member: (id) =>
      Said.of([shownName(before.members.has(id as MemberId) ? before : after)(id as MemberId)], []),
  };
};

/** The Room that something is in, or null for a top-level Room and for what is not on the map. */
const roomOf = (graph: Graph, on: Target) =>
  (on.targetKind === "room"
    ? graph.rooms.get(on.targetId)?.parentRoomId
    : graph.cards.get(on.targetId)?.roomId) ?? null;
/** Who may open and use what, before a change and after it. Only the finished map shows that for each kind of change. */
function mapEffects(
  allBefore: Graph,
  allAfter: Graph,
  op: string,
  now: number,
  sees: Sees,
  /** What another part of the page says already. */
  saidElsewhere: (grant: Grant) => boolean,
  real: Real,
) {
  const lines: AskLine[] = [];
  const add = (text: string) => lines.push(line.change(text));
  /** What several people can do now, or no more, with several things: one line for all who get the same. */
  const does = new Map<
    string,
    {
      readonly text: string;
      readonly rank: number;
      /** Single operations have their words here. Whole levels have the ones of `mapImpact`, and these in Details. */
      readonly part: boolean;
      readonly on: Map<string, Set<MemberId>>;
    }
  >();
  const allow = (text: string, place: string, { leafId, ops }: Grant, rank: number) => {
    const row = does.get(text) ?? {
      text,
      rank,
      part: ops !== null,
      on: new Map<string, Set<MemberId>>(),
    };
    row.on.set(place, (row.on.get(place) ?? new Set()).add(leafId));
    does.set(text, row);
  };
  /** What goes to the same place, or comes back. */
  const acts = new Map<string, string[]>();
  const bare: string[] = [];
  const deleted: AskLine[] = [];
  const act = (text: string, name: string) => acts.set(text, [...(acts.get(text) ?? []), name]);
  const also: string[] = [];
  const gained: { readonly endsAt: number | null }[] = [];
  const terms = (graph: Graph, wire: Wire | undefined) =>
    canonicalJson(wire ? [wire, combinedRequirements(graph, wire.id) ?? null] : null);
  /** Everything about a place itself that decides who gets in: where it is, its Wires and whom they reach. */
  const access = (graph: Graph, on: Target) =>
    canonicalJson([
      isOnMap(graph, on),
      roomOf(graph, on),
      (graph.wiresOn.get(targetKey(on)) ?? [])
        .map((wire) => terms(graph, wire) + [...leavesOf(graph, wire.who)].sort().join())
        .sort(),
    ]);
  const places = [allBefore, allAfter].flatMap((graph): Target[] => [
    ...[...graph.rooms.keys()].map(roomTarget),
    ...[...graph.cards.keys()].map(cardTarget),
  ]);
  const changed = [...new Map(places.map((on) => [targetKey(on), on])).values()].filter(
    (on) => access(allBefore, on) !== access(allAfter, on),
  );
  /** The shares that a line of its own names, here or on another part of the page. */
  const ownLine = new Set<string>();
  const affected = sharesTouched(allBefore, allAfter, changed);
  const [before, after] = [allBefore, allAfter].map(asSeen(real, affected)) as [Graph, Graph];
  // A Wire that is new or gets other terms says its terms below. One whose time is over gives nothing.
  const written = [...after.wires.values()].filter(
    (wire) => isActive(wire, now) && terms(before, before.wires.get(wire.id)) !== terms(after, wire),
  );
  for (const on of changed) {
    const was = isOnMap(before, on);
    const is = isOnMap(after, on);
    const room = roomOf(after, on);
    const moves = was && is && roomOf(before, on) !== room;
    const name = label(is ? after : before, on);
    if (moves) act(`Move ${HERE} → ${room === null ? "top level" : label(after, roomTarget(room))}`, name);
    if (moves && room === PRIVATE_ROOM_ID) bare.push(name);
    if (!was && op === "change.undo") act(`Bring back ${HERE}.`, name);
    if (!is) deleted.push(line.change(`Delete ${name} and its direct Wires.`));
    const gone = !is && on.targetKind === "card" ? before.cards.get(on.targetId)! : null;
    const left = gone && leftOnMachine(gone);
    if (left) {
      const machine = cardTarget(left.placeId);
      lines.push(
        line.decides(
          `This removes nothing on ${sees(machine) ? label(before, machine) : "its machine"}. ${left.stays}`,
        ),
        line.decides(`To remove the app too, call ${left.remove} before the card goes.`),
      );
    } else if (gone && workloadDriver(gone) === "site")
      lines.push(
        line.decides(
          `Undo restores this Site for ${SITE_RETENTION_MS / 86_400_000} days. Then its data goes for good.`,
        ),
      );
    const direct = (grant: Grant) => targetKey(grant.source.on) === targetKey(on);
    // What the Room of a deleted Card gives stays, and a new Room opens nothing yet.
    const inherits = is && (was || on.targetKind === "card");
    const [held, next] = [before, after].map((graph) =>
      isOnMap(graph, on)
        ? effectiveAudience(graph, on, now).grants.filter((grant) => inherits || direct(grant))
        : [],
    ) as [Grant[], Grant[]];
    const without = (all: readonly Grant[], others: readonly Grant[]) => {
      const same = new Set(others.map(canonicalJson));
      return all.filter((grant) => !same.has(canonicalJson(grant)));
    };
    // Whoever keeps the same access through another share loses and gets nothing, so no line says so. A share that says
    // itself below keeps it too, such as one on the new Room of this card.
    const kept = is ? effectiveAudience(after, on, now).grants : [];
    for (const grant of without(held, next))
      if (widens(after, kept, before, grant))
        allow(`${WHO} can no longer ${doesWith(before, grant, on, HERE)}`, name, grant, -1);
    for (const grant of without(next, held)) {
      if (!widens(before, held, after, grant)) continue;
      gained.push(grant);
      if (saidElsewhere(grant) || grant.ops !== null) ownLine.add(grant.source.wireId);
      if (saidElsewhere(grant)) continue;
      const text = `${WHO} can ${was ? "now " : ""}${doesWith(after, grant, on, HERE)}`;
      // Each place that opens to strangers has a line of its own.
      if (grant.leafId === EVERYONE_MEMBER_ID && grant.ops !== null)
        lines.push(line.open(put(text, showValue(nameOf(after, grant.leafId)), name)));
      else allow(text, name, grant, LEVELS.indexOf(grant.level));
    }
    // Whoever signs in has no Member, so no grant names them.
    const signedIn = (graph: Graph) =>
      on.targetKind === "card" ? signedInLevel(graph, on.targetId, now) : null;
    const [had, has] = [signedIn(before), signedIn(after)];
    if (had !== null && had !== has)
      add(`${KERNEL_SETS.signedIn.name} can no longer ${LEVEL_VERBS[had]} ${name}`);
    if (moves && on.targetKind === "room")
      for (const card of after.cards.values())
        if (card.roomId === on.targetId) also.push(showValue(cardTitle(card)));
  }
  // What moves comes first, then who can do what with it.
  const first = [...deleted];
  for (const [text, all] of acts) {
    const what = listed(all);
    first.push(...told(put(text, "", what.text), [what]));
  }
  if (bare.length > 0)
    first.push(line.change(`Remove all direct Wires on ${bare.length === 1 ? "this card" : "these cards"}.`));
  const both = { ...after, members: new Map([...before.members, ...after.members]) };
  // The page folds what comes late, so whoever gets the most comes first, and a loss comes after each gain.
  const gains: AskLine[] = [];
  const less: AskLine[] = [];
  const exact: AskLine[] = [];
  for (const { text, rank, part, on } of [...does.values()].sort((a, b) => b.rank - a.rank)) {
    const same = Map.groupBy(on, ([, ids]) => canonicalJson([...ids].sort()));
    for (const rows of same.values()) {
      const them = people(both, rows[0]![1], shownName(both));
      const what = listed(rows.map(([place]) => place));
      const says = put(text, them.text, what.text);
      if (part)
        (rank < 0 ? lines : rank < LEVELS.length - 1 ? less : gains).push(...told(says, [them, what]));
      else exact.push(...told(says, [them, what], line.detail).slice(-1));
    }
  }
  const {
    lines: impact,
    loses,
    addresses,
    says,
  } = mapImpact([before, after], real, changed, affected, now, namesOn(before, after), saidElsewhere);
  if (real.sees !== undefined && (loses || [...does.values()].some(({ rank }) => rank < 0)))
    lines.push(MAY_STILL);
  // The exact lines in Details name the same people again, so nobody reads a list twice.
  const named = new Set(exact.map(({ text }) => text.slice(text.lastIndexOf(": "))));
  const short = impact.filter(
    ({ kind, text }) => kind !== "detail" || !named.has(text.slice(text.lastIndexOf(": "))),
  );
  // Single operations that belong to control come before the lines about lower levels.
  lines.unshift(...first, ...gains, ...short, ...less);
  lines.push(...exact);
  if (also.length > 0) {
    const what = listed(also);
    lines.push(...told(`Also affects ${what.text}`, [what]));
  }
  for (const { id, placeId } of after.cards.values()) {
    const was = before.cards.get(id);
    if (!was || was.placeId === placeId) continue;
    const [from, to] = [was.placeId, placeId].map((at) =>
      at === null ? "No machine" : label(after, cardTarget(at)),
    );
    add(`${from} → ${to}. Routing changes immediately. No release or data is copied.`);
    // K-2006: whoever approves the move lends the right for this port there.
    const opens = machinePlace(after.cards.get(id)!) === null ? null : cardPort(after.cards.get(id));
    if (opens) add(`Port of the machine: ${opens.port} over ${opens.protocol.toUpperCase()}`);
  }
  for (const wire of written) {
    const was = before.wires.get(wire.id);
    if (was) add(previousWireEffect(before, was, "Replace"));
    // A group can get more people later. For one person this stays out only where another line says what they get.
    if (after.members.get(wire.who)?.kind !== "leaf" || !(says(wire) || ownLine.has(wire.id)))
      lines.push(
        ...requestedWireEffects(after, wire, sees, combinedRequirements(after, wire.id), impact).lines,
      );
    gained.push(wire);
  }
  const who = [...affected].flatMap((id) =>
    [allBefore, allAfter].flatMap((map) => map.wires.get(id as WireId)?.who ?? []),
  );
  return { lines, gained, looked: { on: changed.map(targetKey), who: [...new Set(who)].sort(), addresses } };
}

/** Who gets what by a change, and that its caller does not hold it. That is why an owner is asked. */
export function giftLines(
  before: Graph,
  after: Graph,
  gifts: readonly Gift[],
  caller: MemberId,
  names: Pick<AskNames, "card" | "room" | "member">,
): AskLine[] {
  // Whoever approves somebody who comes back, or is new, may read the name.
  const name = (id: MemberId) => (before.members.has(id) ? names.member(id) : said`${nameOf(after, id)}`);
  const rows = gifts.flatMap(({ wire, on, to }) => {
    // A card that an Undo brings back has its name only after it.
    const back = on.targetKind === "card" && !before.cards.has(on.targetId) && after.cards.get(on.targetId);
    const place = back
      ? said`${cardTitle(back)}`
      : on.targetKind === "card"
        ? names.card(on.targetId)
        : names.room(on.targetId);
    const group = after.members.get(wire.who);
    const who = group?.kind === "leaf" || group === undefined ? to : [wire.who];
    return who.map((id) => said`${name(id)} gets ${Said.of([permission(after, wire)], [])} on ${place}`.text);
  });
  const all = [...new Set(rows)];
  if (gifts.length === 0)
    return [
      line.power(said`An owner decides, because ${names.member(caller)} holds less than this changes.`.text),
    ];
  return [
    line.power(
      gifts.every(({ wire }) => isGuest(after.members.get(wire.who)) && !before.members.has(wire.who))
        ? "An owner decides, because a guest comes back with this."
        : said`An owner decides, because this gives access that ${names.member(caller)} does not have.`.text,
    ),
    ...all.slice(0, GIFTS_SHOWN).map(line.power),
    ...(all.length > GIFTS_SHOWN
      ? [line.power(`And ${all.length - GIFTS_SHOWN} more. The details name each one.`)]
      : []),
    ...all.slice(GIFTS_SHOWN).map(line.detail),
  ];
}
const GIFTS_SHOWN = 6;

/** What becomes of an app that turns into a Site on `place`. */
export const moveLines = (
  { from, retire, deletes }: Pick<typeof TransitionSchema.Type, "from" | "retire" | "deletes">,
  place: string,
): AskLine[] => [
  line.change(`${from} → site on ${place}. Keep the Room and its Wires.`),
  line.final(`Retire ${retire}`),
  ...deletes.map((item) => line.final(`Permanently delete ${item}`)),
  ...(from === "compose" ? [line.change("Keep the volumes.")] : []),
];

export function proposedEffects(
  ordinary: Graph,
  spec: AskSpec,
  now: number,
  /** The Wire of a `wire.set`, also when the approval does not end with it. */
  wireChange = spec.requestedWire,
  /** The map with the change in it, for one that `COMPARES_MAP` names. */
  finished?: Graph,
  /** What everybody who reads the request sees. */
  sees: Sees = () => false,
  /** Several people read what it needs in words, under Details. */
  inWords = false,
  saidElsewhere: (grant: Grant) => boolean = () => false,
  real: Real = asShown(ordinary, finished),
): Proposal {
  // The effects of a page (`pageAsk`) name what it adds and who can open it.
  if (spec.publish) return { lines: [], gained: [] };
  const graph = reviewGraph(ordinary);
  if (spec.share) return shareEffects(graph, spec.share, sees, spec.applies === true);
  const map = finished && mapEffects(graph, reviewGraph(finished), spec.op, now, sees, saidElsewhere, real);
  const lines: AskLine[] = [...(map?.lines ?? [])];
  let headline = map && moves.has(spec.op) ? map.lines[0]?.text : undefined;
  const add = (...texts: string[]) => lines.push(...texts.map(line.change));
  if (spec.deploy?.transition) {
    const move = spec.deploy.transition;
    lines.push(...moveLines(move, showValue(placeTitle(graph, move.toPlaceId))));
  } else if (spec.deploy) {
    add("Give the deployer permanent control of the new card.");
  } else if (spec.run && !spec.command)
    lines.push(line.final("Start a detached Job immediately. Approval cannot undo its effects."));
  let addresses = false;
  const replaced = spec.wire === undefined ? undefined : graph.wires.get(spec.wire as WireId);
  if (wireChange) {
    const described = { ...wireChange, ...describedConditions(wireChange) };
    const { wireId, requirements: _, ...terms } = described;
    const next = { ...terms, id: wireId ?? "new" } as Wire;
    const { lines: impact, addresses: may } = wireImpact(
      ordinary,
      real,
      replaced,
      { wire: next, requirements: wireChange.requirements },
      now,
      namesOn(graph, graph),
    );
    const wire = requestedWireEffects(graph, described, sees, wireChange.requirements, impact);
    addresses = may;
    headline = wire.headline;
    lines.push(...wire.lines, ...impact);
  }
  // An approval makes the access itself. Only what comes again from its caller says that it does not.
  if (spec.requestedWire && !spec.applies) add(STARTS_WITH_CALL);
  if (spec.wire) {
    const wire = graph.wires.get(spec.wire);
    if (wire) {
      const text = previousWireEffect(graph, wire, spec.op === "wire.delete" ? "Remove" : "Replace");
      if (spec.op === "wire.delete") headline = text;
      add(text);
      if (!wireChange) {
        const impact = wireImpact(ordinary, real, wire, undefined, now, namesOn(graph, graph));
        addresses = impact.addresses;
        lines.push(...impact.lines);
      }
    }
  }
  const changes = [...(wireChange ? [wireChange] : []), ...(replaced ? [replaced] : [])];
  // What a new app needs is what its approver holds. The repository gets none of it.
  // A release says in words what it does with that access.
  if (spec.requirements.length > 1 && !moves.has(spec.op) && !spec.newApp)
    for (const need of spec.requirements)
      if (inWords) lines.push(line.detail(needWords(graph, need)));
      else
        lines.push(
          line[spec.op === "release.deploy" || spec.op === "card.look" ? "detail" : "change"](
            `${need.level} on ${label(graph, need)} · ${need.op ?? "full level"}`,
          ),
        );
  return {
    ...(headline === undefined ? {} : { headline }),
    lines,
    gained: map?.gained ?? [],
    looked:
      map?.looked ??
      (changes.length === 0
        ? undefined
        : {
            on: [...new Set(changes.map((each) => targetKey(each)))],
            who: [...new Set(changes.map(({ who }) => who as MemberId))],
            addresses,
          }),
  };
}

export const UNCONFIRMED_JOB = "Start unconfirmed. Check Jobs before retrying.";

type Origin = NonNullable<NonNullable<AskSpec["answer"]>["grants"]>[number];
/** `requirements`: all of them, of a combined Wire (`combinedRequirements`). */
export function grantOrigin(wire: store.Wire, requirements?: readonly WireRequirement[]): Origin {
  const { id, targetKind, targetId, who, endsAt, level, ops } = wire;
  // An ordinary Wire keeps the form that stored approvals name.
  const all = requirements ? { id, targetKind, targetId, who, endsAt, level, ops, requirements } : wire;
  return { id, targetKind, targetId, who, endsAt, revision: fingerprint(id, all) };
}

/** What an approval gave, in the names that `reader` sees. */
export function grantStatus(
  ordinary: Graph,
  reader: MemberId,
  spec: AskSpec,
  now: number,
): OpOutput<"ask.read">["grants"] {
  const until = spec.answer?.until;
  if (until !== undefined) {
    const live = !spec.revoked && now < until;
    const details = live ? ["New versions of this page, for the same people and address"] : [];
    return {
      wireIds: [],
      active: [],
      details,
      changed: [],
      remaining: [],
      endsAt: until,
      revoked: spec.revoked === true,
    };
  }
  const origins = spec.answer?.grants;
  if (!origins?.length) return null;
  const graph = reviewGraph(shownGraph(ordinary, reader, now));
  const active: WireId[] = [];
  const changed: WireId[] = [];
  const details: string[] = [];
  const remaining = new Map<string, Set<MemberId>>();
  for (const origin of origins) {
    const id = origin.id as WireId;
    const current = graph.wires.get(id);
    if (!current) continue;
    if (grantOrigin(current, combinedRequirements(ordinary, id)).revision !== origin.revision)
      changed.push(id);
    else if (isActive(current, now)) {
      active.push(id);
      details.push(
        `${showValue(nameOf(graph, current.who))} · ${permission(graph, current)} on ${label(graph, current)}`,
      );
    }
  }
  for (const origin of origins) {
    const target =
      origin.targetKind === "card"
        ? cardTarget(origin.targetId as CardId)
        : roomTarget(origin.targetId as RoomId);
    if (target.targetKind === "card" ? !graph.cards.has(target.targetId) : !graph.rooms.has(target.targetId))
      continue;
    const leaves = graph.leavesOf.get(origin.who);
    const targets: Target[] = [target];
    // A Room-wide grant may have covered a call on a card with its own, narrower access.
    if (target.targetKind === "room")
      for (const { requirement } of spec.pending) {
        if (
          requirement.targetKind === "card" &&
          graph.cards.get(requirement.targetId)?.roomId === target.targetId
        )
          targets.push(asTarget(requirement));
      }
    for (const affected of targets)
      for (const grant of effectiveAudience(graph, affected, now).grants) {
        if (affected !== target && grant.source.on.targetKind !== "card") continue;
        if (grant.leafId !== EVERYONE_MEMBER_ID && !leaves?.has(grant.leafId)) continue;
        const id = grant.source.wireId;
        if (active.includes(id)) continue;
        const why = changed.includes(id)
          ? "Edited separately"
          : spec.answer?.existing?.includes(id)
            ? "Pre-existing"
            : "Independent";
        const own = grant.source.who === grant.leafId;
        const text = `${why} · ${WHO} still ${HERE} ${permission(graph, grant)} on ${label(graph, affected)} through ${own ? "a share of their own" : showValue(nameOf(graph, grant.source.who))}${targetKey(grant.source.on) === targetKey(affected) ? "" : ` on ${label(graph, grant.source.on)}`}`;
        remaining.set(text, (remaining.get(text) ?? new Set()).add(grant.leafId));
      }
  }
  return {
    wireIds: origins.map((g) => g.id as WireId),
    active,
    details,
    changed,
    remaining: [...remaining].map(([text, ids]) => {
      const them = people(graph, ids, shownName(graph));
      return put(text, them.text, them.many ? "have" : "has");
    }),
    endsAt: origins.every((g) => g.endsAt === origins[0]!.endsAt) ? origins[0]!.endsAt : null,
    revoked: spec.revoked === true,
  };
}

/** The line about the repository, right after what the request creates. */
export function repoLine(graph: Graph, { newApp, repoRun }: Pick<AskSpec, "newApp" | "repoRun">) {
  if (!newApp?.owner || !repoRun) return null;
  return newApp.known === undefined ? knownRepo(graph, repoRun) : line.change(newApp.known);
}

/** A stored line would go on to say that the repository has no app here after its first one came. */
function withKnownRepo(graph: Graph, spec: AskSpec) {
  const known = repoLine(graph, spec);
  if (known === null || !spec.effects || !spec.kinds) return spec;
  return {
    ...spec,
    effects: spec.effects.toSpliced(1, 0, known.text),
    kinds: spec.kinds.toSpliced(1, 0, known.kind),
    ...(spec.rows ? { rows: spec.rows.toSpliced(1, 0, null) } : {}),
  };
}

const holds = (graph: Graph, viewer: MemberId, need: Requirement, now: number) => {
  try {
    return (
      evaluateRule(graph, { caller: viewer, passkey: true, requirements: [need] }, now).verdict === "run"
    );
  } catch (error) {
    if (error instanceof MissingError) return false;
    throw error;
  }
};
/** Whether this Member could run the call itself, so whether their approval can give it as it stands. */
const holdsNeeds = (
  graph: Graph,
  spec: AskSpec,
  viewer: MemberId,
  now: number,
  instead: (need: Requirement) => boolean = () => false,
) =>
  spec.requirements.every((need) => holds(graph, viewer, need, now) || instead(need)) &&
  // The request of a new app names the other apps of its repository.
  (!spec.newApp?.owner ||
    holds(graph, viewer, { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: null }, now));
/**
 * The same, also with another Room or machine that they can choose for a first deploy. That counts only where nobody could
 * approve it as it stood (`approvalProblem`).
 */
const couldApprove = (graph: Graph, spec: AskSpec, viewer: MemberId, now: number) =>
  holdsNeeds(graph, spec, viewer, now, ({ targetKind, targetId }) => {
    if (spec.answerable) return false;
    if (targetKind === "room")
      return (
        spec.deploy !== undefined &&
        spec.deploy.transition === undefined &&
        cardRooms(graph).some(({ id }) =>
          holds(graph, viewer, { ...roomTarget(id), level: "control", op: spec.op }, now),
        )
      );
    const card = graph.cards.get(targetId);
    return (
      card !== undefined &&
      isPlaceCard(card) &&
      placesFor(graph, spec).some(({ id }) => holds(graph, viewer, onPlace(spec, id), now))
    );
  });
/**
 * The machines that the approver can choose. A `runsOn` that names no Member now, because its set is gone, offers none:
 * the page then says which sets to add a machine to, and the answer names the problem.
 */
const placesFor = (
  graph: Graph,
  { placeCriteria }: AskSpec,
  statusOf: (id: CardId) => PlaceRuntimeInfo = () => ({ online: false, version: null, os: null }),
): readonly PlaceCandidate[] => {
  try {
    return placeCriteria === undefined ? [] : fittingPlaces(graph, placeCriteria, statusOf);
  } catch (error) {
    if (error instanceof PluginError) return [];
    throw error;
  }
};
const onPlace = (spec: AskSpec, id: CardId): Requirement => ({
  ...cardTarget(id),
  level: "control",
  op: (spec.deploy?.hostAccess?.length ?? 0) > 0 ? null : spec.op,
});

export function decisionDetails(
  graph: Graph,
  ask: store.Ask,
  spec: AskSpec,
  viewer: MemberId | undefined,
  now: number,
) {
  const mine = viewer !== undefined && viewer === spec.answer?.by;
  const privileged =
    viewer !== undefined &&
    (viewer !== ask.caller || (requestedGrant(spec) !== undefined && readsAsk(graph, ask, viewer, now))) &&
    holdsNeeds(graph, spec, viewer, now);
  // Whoever decides reads what the call sends, whatever else they may see. Its names are those that the approver sees
  // (`askNames`), so another reader needs the whole map for them.
  const decides =
    viewer !== undefined &&
    (mine ||
      ((viewer !== ask.caller || requestedGrant(spec) !== undefined) && readsAsk(graph, ask, viewer, now)) ||
      (privileged && holdsTopRoom(graph, viewer, READ_MAP, now)));
  const full = decisionOf(withKnownRepo(graph, spec));
  const seen = full.lines.filter(({ kind }) => (isInputLine(kind) ? decides : privileged));
  // A row says what the call sends.
  const { things, shared, view, ...plain } = full;
  const lines = decides ? seen : seen.map(({ text, kind }) => ({ text, kind }));
  const decision = {
    ...plain,
    ...(things && decides ? { things, ...(shared ? { shared } : {}) } : {}),
    ...(view && decides ? { view } : {}),
    lines,
  };
  return {
    effects: lines.map(({ text }) => text),
    /** Who may not see the effects still learns that nothing brings them back. */
    decision: privileged ? decision : { ...decision, headline: null, access: null },
    grants: viewer !== undefined && (mine || privileged) ? grantStatus(graph, viewer, spec, now) : null,
    job: spec.run && ask.state === "approved" ? (spec.job ?? UNCONFIRMED_JOB) : null,
    byYou: mine,
    scopes: spec.answer?.targetScope
      ? { targetScope: spec.answer.targetScope, opScope: spec.answer.opScope }
      : null,
  };
}

/** Whether a card in this Room opens to people who did not sign in. */
export const isOpen = (ordinary: Graph, id: RoomId, now: number) =>
  effectiveAudience(reviewGraph(ordinary), roomTarget(id), now).grants.some(
    (grant) => grant.leafId === EVERYONE_MEMBER_ID,
  );

/** Who gets into a new card of this Room, with the highest level of each. `isOpen` says it for everyone. */
export function inheritedAccess(ordinary: Graph, id: RoomId, now: number): Inherited[] {
  const people = new Map<MemberId, Inherited>();
  for (const grant of effectiveAudience(reviewGraph(ordinary), roomTarget(id), now).grants) {
    const { leafId, level } = grant;
    const had = people.get(leafId);
    const limited = !isFullGrant(grant);
    // At the same level, a share without limits says more.
    if (
      leafId !== EVERYONE_MEMBER_ID &&
      (!had || !atLeast(had.level, level) || (had.level === level && !limited))
    )
      people.set(leafId, { id: leafId, level, limited });
  }
  return [...people.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * When an approval of a page stops covering a draft. `page` is the request of that draft.
 */
export function approvalEnds(ask: store.Ask | null, page: string): number {
  if (ask?.state !== "approved") return 0;
  const spec = decodeSpec(ask.spec);
  if (spec.revoked || spec.superseded) return 0;
  const first = spec.op === "card.create" && spec.publish?.requestId === page;
  return Math.max(spec.answer?.until ?? 0, first ? ask.expiresAt : 0);
}
