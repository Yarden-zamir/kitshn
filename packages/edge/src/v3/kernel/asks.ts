// Requests and approvals (docs/v3/architecture.md section 2.3): the stored spec of an Ask, the K-1714 hash of the
// text that the approver sees, and the reads that the store does not have.
import { operationSet } from "@kitshn/core/client";
import { visibleDescendants } from "./descendants.ts";
import { createHmac } from "node:crypto";
import {
  describedConditions,
  isGuest,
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
  type WireRequirement,
  childrenOf,
  effectiveAudience,
  wantWords,
  isActive,
  mayHoldDuty,
  AT_PAGE_NAME,
  normalizeWireRequirements,
  asTarget,
  roomTarget,
  PRIVATE_ROOM_ID,
  KITSHN_ROOM_ID,
  showValue,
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
  signedInLevel,
  canUsePasskey,
  callerLeaves,
  cardPort,
  cardTarget,
  leftOnMachine,
  machinePlace,
  evaluateRule,
  leavesOf,
  receivesWire,
  targetKey,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type Requirement,
  atLeast,
  isFullGrant,
  type Inherited,
} from "@kitshn/core";
import { oneForAll, quoted, rowsOf } from "./things.ts";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import type { Gift } from "./gives.ts";
import type { Approval } from "./changes.ts";
import { memberText, cardTitle, combinedRequirements, nameOf, reviewGraph, reviewMember } from "./graph.ts";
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
import { type Names, policyWire, shareLines } from "../sharing/share-text.ts";
import { PluginError } from "../plugins/contract.ts";
import { bindsOf, boundCard } from "./ask-binds.ts";
import { computerBehind } from "./machine-client.ts";
import { fittingPlaces, knownRepo, type PlaceCandidate, type PlaceRuntimeInfo } from "./placement.ts";
import { SITE_RETENTION_MS } from "./site-retention.ts";
import { SuggestedWireView, cardRooms } from "./suggest.ts";
import { isPerson } from "./person-gate.ts";
import { READ_MAP, holdsTopRoom } from "./top-room.ts";
import { type Hides, readsAddresses, shownGraph, withoutAddresses } from "./shown-members.ts";
import { STARTS_WITH_CALL, shareEffects, shareGrant, shareHolders, type Sees } from "./share.ts";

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

/** What stands for the names in the request of a new app when its own repository reads it, or null for anyone else. */
export const ownRequest = (
  ask: Pick<store.Ask, "caller">,
  spec: Pick<AskSpec, "newApp">,
  viewer: string | undefined,
) =>
  spec.newApp && viewer === ask.caller
    ? { text: spec.newApp.text, approver: spec.newApp.owner ? "an owner" : "an approver" }
    : null;

const placeTitle = (graph: Graph, placeId: string | null) => {
  const place = placeId === null ? undefined : graph.cards.get(placeId);
  return place === undefined ? placeId : cardTitle(place);
};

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
    ({ memberId, self }) => memberText(graph, memberId).text + (self ? "" : " (never for their own request)"),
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
    approvers.length ? `with approval from ${[...new Set(approvers)].join(" and ")}` : null,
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
  source.who === leafId ? [] : [`through ${memberText(graph, source.who).text}`];
export const LEVEL_VERBS = { view: "see", use: "use", control: "control" } as const satisfies Record<
  Level,
  string
>;
const untilText = (endsAt: number) => `until ${new Date(endsAt).toISOString()}`;

const moves = operationSet("card.move", "room.move", "room.turn_into_room");
const affectedTargets = (graph: Graph, spec: AskSpec, requirements = spec.requirements) => {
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
    members: [...ids].map((id) => {
      const member = reviewMember(graph.members.get(id));
      // Kitshn puts each new person into its own groups, and no request is about that.
      return member?.kind === "set" && member.managedBy?.plugin === "kernel" ? id : member;
    }),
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

/** A share that somebody asks for, as the map would have it. */
export function plainWire(asked: NonNullable<AskSpec["requestedWire"]>): Wire {
  const { wireId, requirements: _, ...terms } = { ...asked, ...describedConditions(asked) };
  return { ...terms, id: wireId ?? "new" } as Wire;
}
export const storedWire = (graph: Graph, wire: Wire) =>
  policyWire(wire, combinedRequirements(graph, wire.id));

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
const shownName = (graph: Graph) => (id: MemberId) => memberText(graph, id).text;

/** The names in these maps, which are the ones that the readers see. */
export const namesOn = (before: Graph, after: Graph): Names => {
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
    // A group can get more people later. For one person this stays out only where another line says what they get.
    if (was || after.members.get(wire.who)?.kind !== "leaf" || !(says(wire) || ownLine.has(wire.id)))
      lines.push(
        ...shareLines(was && storedWire(before, was), storedWire(after, wire), {
          graph: after,
          names: namesOn(before, after),
          ageMs: real.ageMs,
          sees,
          impact,
        }),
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

type GoneApp = Pick<typeof TransitionSchema.Type, "from" | "retire" | "deletes">;
/** What becomes of an app that a Site replaces. `which`: says which one, where it is not the app of now. */
export const goneLines = ({ from, retire, deletes }: GoneApp, which = ""): AskLine[] => [
  line.final(`Retire ${which}${retire}`),
  ...deletes.map((item) => line.final(`Permanently delete ${item}`)),
  ...(from === "compose" ? [line.change("Keep the volumes.")] : []),
];
/** The same for an app that turns into a Site on `place`. */
export const moveLines = (app: GoneApp, place: string): AskLine[] => [
  line.change(`${app.from} → site on ${place}. Keep the Room and its Wires.`),
  ...goneLines(app),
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
  if (spec.share)
    return shareEffects(graph, spec.share, sees, spec.applies === true, namesOn(graph, graph), real.ageMs);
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
  if (wireChange || replaced) {
    const names = namesOn(graph, graph);
    const requirements = wireChange?.requirements;
    const wire = wireChange && plainWire(wireChange);
    // Refuses a Member who does not exist, before anybody is asked.
    if (wire && receivesWire(wire, "everyone")) leavesOf(ordinary, wire.who);
    const impact = wireImpact(ordinary, real, replaced, wire && { wire, requirements }, now, names);
    const share = shareLines(
      replaced && storedWire(graph, replaced),
      wire && policyWire(wire, requirements),
      {
        graph,
        names,
        ageMs: real.ageMs,
        sees,
        impact: impact.lines,
      },
    );
    addresses = impact.addresses;
    headline = share[0]?.text;
    lines.push(...share, ...impact.lines);
  }
  // An approval makes the access itself. Only what comes again from its caller says that it does not.
  if (spec.requestedWire && !spec.applies) add(STARTS_WITH_CALL);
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
        `${memberText(graph, current.who).text} · ${permission(graph, current)} on ${label(graph, current)}`,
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
        const text = `${why} · ${WHO} still ${HERE} ${permission(graph, grant)} on ${label(graph, affected)} through ${own ? "a share of their own" : memberText(graph, grant.source.who).text}${targetKey(grant.source.on) === targetKey(affected) ? "" : ` on ${label(graph, grant.source.on)}`}`;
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
 * approve it as it stood.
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
