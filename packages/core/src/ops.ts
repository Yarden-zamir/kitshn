// The typed OpRegistry (docs/v3/architecture.md section 6.1). The Worker decodes every op input with these
// schemas. The UI imports only the types, through `@kitshn/core/client`.
import { SITE_DROP_LIMIT } from "./deploys.ts";
import { operationSet } from "./builtin-client.ts";
import { REQUEST_ID } from "./commands.ts";
import { addressChange, configHostnames } from "./card-look.ts";
import { Schema } from "effect";
import {
  BY_CALL,
  BY_HISTORY,
  showValue,
  type After,
  type AskLine,
  type AskTemplate,
  type PageQuestion,
} from "./ask.ts";
import {
  PLUMBING,
  TARGET,
  always,
  decides,
  deciding,
  detail,
  details,
  leftOut,
  namesOf,
  newStarts,
  parts,
  said,
  sizeText,
  type Shows,
  stopsAt,
  type AskNames,
  VERSION,
} from "./ask-inputs.ts";
import { rulesOf } from "./capability-rules.ts";
import { LOOK_MS, DATA_WORDS, LOOK_OPS, looksIntoData, lookRows, lookSays, type LookOp } from "./look.ts";
import {
  ASK_STATES,
  AT_PAGE,
  LEVELS,
  PRIVATE_ROOM_ID,
  STANDARD_VERIFIERS,
  type AskId as AskIdType,
  type Wire,
} from "./model.ts";
import {
  BUILT_IN_CAPABILITIES,
  CARD_ICON_COLORS,
  CARD_ICON_TYPES,
  CARD_ICON_SYMBOLS,
  CARD_NAME_MAX,
  CARD_TAGS,
  EXTERNAL_PREFIX,
  OP_PATTERN,
  BUILD_CACHE_GB,
  LOCAL_NETWORK_MODES,
  PLACE_MESH_MODES,
  isCapabilityKey,
  parseCardIcon,
  isRecord,
} from "./card.ts";
import { CapabilityConfig } from "./capability-config.ts";
import { endText, isAddress, isTimeZone, SHARE_MAX } from "./guest.ts";
import {
  approversIn,
  describedConditions,
  parseWireRequirements,
  type WireConditions,
} from "./wire-requirements.ts";

export { OP_PATTERN } from "./card.ts";

const ID_PATTERN = REQUEST_ID;
/** Imported v2 Room (`circle:<id>`) and Wire (`w:<63-char-card>:<63-char-circle>` = up to 129 chars) IDs. */
const COLON_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
/** Imported v2 Member IDs include `circle:*`, `repo:owner/name`, and `<actor>/login/<email>` (up to 63+7+320 chars). */
const MEMBER_ID_PATTERN = /^[^\s\p{Cc}]{1,400}$/u;
const noDotDot = Schema.makeFilter((value: string) => !value.includes(".."), {
  expected: "an id without '..'",
});
const Id = Schema.String.check(Schema.isPattern(ID_PATTERN));
const ColonId = Schema.String.check(Schema.isPattern(COLON_ID_PATTERN), noDotDot);
const MemberIdBase = Schema.String.check(Schema.isPattern(MEMBER_ID_PATTERN));

const RoomId = ColonId.pipe(Schema.brand("RoomId"));
const CardId = Id.pipe(Schema.brand("CardId"));
const WireId = ColonId.pipe(Schema.brand("WireId"));
const MemberId = MemberIdBase.pipe(Schema.brand("MemberId"));
const AskId = Id.pipe(Schema.brand("AskId"));
const ChangeId = Id.pipe(Schema.brand("ChangeId"));

export const SiteArtifactFileSchema = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(512)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  contentType: Schema.String.check(Schema.isPattern(/^[ -~]{1,200}$/)),
});
export const SiteHostnameSchema = Schema.String.check(
  Schema.isPattern(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
);
export const SiteDropSchema = Schema.Struct({
  requestId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)),
  source: Schema.Literals(["html", "markdown", "folder", "dist"]),
  hostname: Schema.NullOr(SiteHostnameSchema),
  files: Schema.Array(SiteArtifactFileSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SITE_DROP_LIMIT),
  ),
});

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));
const Level = Schema.Literals(LEVELS);
const Time = Schema.Int.check(Schema.isGreaterThan(0));
/** The reads of a card's keys need a key in a Wire (`secrets.read.<KEY>`, `secrets.read.*`): the bare op covers none. */
const KEYED_OPS = operationSet("secrets.read", "values.read");
const OpPattern = Schema.String.check(
  Schema.isPattern(OP_PATTERN),
  Schema.makeFilter((op: string) => (KEYED_OPS.has(op) ? `name a key: ${op}.<KEY> or ${op}.*` : undefined)),
);
const Ops = Schema.Array(OpPattern).check(Schema.isMinLength(1), Schema.isMaxLength(50), Schema.isUnique());

const Changed = Schema.Struct({ changeId: ChangeId });

// Legacy decoders must reject conditions they cannot enforce.
const unsupportedRequirements = Schema.optionalKey(Schema.Never);
/** Whom a Wire asks first: a Member, or the person at the page (`access/person-at-page`). */
const Asks = Schema.Union([Schema.Literal(AT_PAGE), MemberId]);
const wireFields = {
  requirements: unsupportedRequirements,
  who: MemberId,
  level: Level,
  ops: Schema.NullOr(Ops),
  needsPasskey: Schema.Boolean,
  asks: Schema.NullOr(Asks),
  endsAt: Schema.NullOr(Time),
};
/** null: create a new Wire. An id: replace that Wire. */
const wireId = Schema.NullOr(WireId);
const Word = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]{1,400}$/u));
const Words = Schema.Array(Word).check(Schema.isMinLength(1), Schema.isMaxLength(32));
/** One condition of a share. `parseWireRequirements` has the last word on it. */
const RequirementSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("approval"), memberId: MemberId, self: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("page") }),
  Schema.Struct({
    kind: Schema.Literal("verification"),
    methods: Words,
    maxAgeMs: Schema.NullOr(Schema.Int),
  }),
  Schema.Struct({
    kind: Schema.Literal("signed-check"),
    predicate: Word,
    subject: Word,
    parameters: Schema.Record(Schema.String, Schema.String),
    issuers: Words,
  }),
]);
/** Conditions that `asks` and `needsPasskey` cannot say, such as two approvers. They take the place of both. */
const conditionFields = {
  who: wireFields.who,
  level: wireFields.level,
  ops: wireFields.ops,
  endsAt: wireFields.endsAt,
  requirements: Schema.Array(RequirementSchema).check(Schema.isMaxLength(32)),
  asks: Schema.optionalKey(Schema.Never),
  needsPasskey: Schema.optionalKey(Schema.Never),
};

/**
 * Whom a Wire is for: an existing Member, or a `person` or `repo` leaf that the change creates when nobody holds that
 * identity. A person created this way is a guest (guest.ts).
 */
export const RecipientSchema = Schema.Union([
  Schema.Struct({ memberId: MemberId }),
  Schema.Struct({
    create: Schema.Struct({
      verifier: Schema.Literals(["person", "repo"]),
      externalId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320)),
    }),
  }),
]);
export type Recipient = typeof RecipientSchema.Type;
/** A share also names a machine by its card. That means the Member of the machine itself, never an agent on it. */
const ShareRecipientSchema = Schema.Union([...RecipientSchema.members, Schema.Struct({ machine: CardId })]);

const { who: _, ...sharedFields } = wireFields;
const shareFields = {
  ...sharedFields,
  /** The IANA zone that the caller meant `endsAt` in, so that the approver and the answer show the same date. */
  timeZone: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(64),
      Schema.makeFilter((name: string) => (isTimeZone(name) ? undefined : "an IANA time zone")),
    ),
  ),
};
const shareWith = <Who extends Schema.Top>(who: Who) =>
  Schema.Union([
    Schema.Struct({ targetKind: Schema.Literal("room"), targetId: RoomId, ...shareFields, who }),
    Schema.Struct({ targetKind: Schema.Literal("card"), targetId: CardId, ...shareFields, who }),
  ]);
/** A share as kitshn judges and keeps it: each machine is its Member by then. */
export const NamedShareSchema = shareWith(Schema.Array(RecipientSchema));
const shareWho = Schema.Array(ShareRecipientSchema)
  .check(Schema.isMinLength(1), Schema.isMaxLength(SHARE_MAX), Schema.isUnique())
  .check(
    Schema.makeFilter((who: readonly (typeof ShareRecipientSchema.Type)[]) =>
      who.every(
        (each) =>
          !("create" in each) || (each.create.verifier === "person" && isAddress(each.create.externalId)),
      )
        ? undefined
        : "create takes a person and one email address",
    ),
  );

/**
 * A Wire that the approver of a first deploy (`deploy.ensure_card`) puts on the new card: for an existing Member, or for
 * a new `person` or `repo` leaf that the approval creates. `expiresIn` counts from the creation of the card.
 */
export const ApprovedWireSchema = Schema.Struct({
  requirements: unsupportedRequirements,
  who: RecipientSchema,
  level: Level,
  ops: Schema.NullOr(Ops),
  needsPasskey: Schema.Boolean,
  asks: Schema.NullOr(MemberId),
  expiresIn: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,3}[mhd]$/))),
});
export type ApprovedWire = typeof ApprovedWireSchema.Type;

/** The Room of a first deploy that its approver picks: a new top-level Room, or an existing one. */
export const ApprovedRoomSchema = Schema.Union([
  Schema.Struct({ create: Name }),
  Schema.Struct({ roomId: RoomId }),
]);
export type ApprovedRoom = typeof ApprovedRoomSchema.Type;

const memberFields = { memberId: Schema.NullOr(MemberId), name: Name };
const memberList = Schema.optionalKey(
  Schema.Array(MemberId).check(Schema.isMaxLength(500), Schema.isUnique()),
);

/** A Member of `RunOnTarget` (model.ts): its id, or its name (any case). No control character. */
const RunOnRef = Schema.String.check(Schema.isPattern(/^[^\p{Cc}]{1,120}$/u));
const RunOnRefs = Schema.Array(RunOnRef).check(Schema.isMinLength(1), Schema.isMaxLength(20));
/**
 * Where a deploy or a delivery runs (`RunOnTarget` of model.ts): one Member, an ordered priority list, or `{ allOf }`.
 */
export const RunOnTargetSchema = Schema.Union([RunOnRef, RunOnRefs, Schema.Struct({ allOf: RunOnRefs })]);

/** A capability key: a built-in one, or `external:<plugin>`. */
export const CapabilityKeySchema = Schema.Union([
  Schema.Literals(BUILT_IN_CAPABILITIES),
  Schema.TemplateLiteral([EXTERNAL_PREFIX, Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/))]),
]);
/** The capabilities of a new card: each key with its config. The kernel checks each config against its spec. */
const NewCapabilities = Schema.Record(Schema.String, CapabilityConfig).check(
  Schema.makeFilter(
    (capabilities: object) =>
      Object.keys(capabilities).length <= BUILT_IN_CAPABILITIES.length + 4 &&
      Object.keys(capabilities).every(isCapabilityKey),
    { expected: "capability keys (built-in, or external:<plugin>) with their configs" },
  ),
);
const Notes = Schema.String.check(Schema.isMaxLength(4000));
const validCapability = Schema.is(CapabilityKeySchema);
const CardIcon = Schema.NullOr(
  Schema.String.check(
    Schema.makeFilter(
      (value: string) => {
        const choice = parseCardIcon(value);
        if (choice?.kind === "image") return ID_PATTERN.test(choice.id);
        if (choice?.kind === "cap") return validCapability(choice.key);
        return choice !== null;
      },
      { expected: "builtin, favicon, cap:<capability>, a symbol with a color, one emoji or a staged image" },
    ),
  ),
);
const CardName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(CARD_NAME_MAX));

/**
 * The windows of an approval from before combined approvals. One of today is for one call or for good, so nobody asks for
 * another one any more.
 */
export const ASK_DURATIONS = ["once", "15m", "1h", "24h", "forever"] as const;
export type AskDuration = (typeof ASK_DURATIONS)[number];

interface OpBase<I extends Schema.Top, O extends Schema.Top> {
  readonly input: I;
  readonly output: O;
  /** What the op does, for agents: the MCP `tools/list` shows it. One or two short sentences. */
  readonly description: string;
  /**
   * `caller`: the op writes nothing and checks the caller itself, so it never makes an Ask and runs during a Pause.
   * Every other kernel op writes.
   */
  readonly read?: "caller";
}
/** What the approver reads when the call makes an Ask (`renderAsk`), and what an approval leaves behind. */
interface Askable<I extends Schema.Top> {
  readonly ask: AskTemplate;
  /** Where each input stands on the page of the request (`ask-inputs.ts`). */
  readonly shows: Shows<I["Type"]>;
  readonly after: After<I["Type"]>;
}
/** An op that never makes an Ask has none of them. */
interface NeverAsks {
  readonly ask?: undefined;
  readonly shows?: undefined;
  readonly after?: undefined;
}
export type OpDef<I extends Schema.Top, O extends Schema.Top> = OpBase<I, O> & (Askable<I> | NeverAsks);

export const defineOp = <I extends Schema.Top, O extends Schema.Top>(def: OpDef<I, O>): OpDef<I, O> => def;

/** Why an input has no line of its own: the lines that the Worker computes from it say more. */
const IN_EFFECTS =
  "kitshn says what it does in its own lines, with names (`proposedEffects`, `memberLines`).";
/**
 * The one part that a Wire opens beyond its own target: a full one can let strangers start a command with an upload or a
 * new row. The Site says at which level, so also one that only opens it.
 */
const OPENS_UPLOADS = always(
  parts(
    (
      who: string | readonly (typeof ShareRecipientSchema.Type)[],
      {
        targetKind,
        targetId,
        level,
        ops,
        ...more
      }: Pick<Wire, "targetKind" | "targetId"> & Pick<Wire, "level" | "ops"> & WireConditions,
      names,
    ) =>
      ops !== null || more.requirements !== undefined || more.needsPasskey || more.asks !== null
        ? []
        : newStarts(
            {
              grant: {
                targetKind,
                targetId,
                level,
                who:
                  typeof who === "string"
                    ? [who]
                    : who.flatMap((each) => ("memberId" in each ? [each.memberId] : [])),
              },
            },
            names,
          ),
  ),
);
const IN_PLAN = "The text of the request says the whole plan (`organizeText`).";
type Settings = Readonly<Record<string, unknown>>;
type SetCapability = { readonly cardId: string; readonly capability: string; readonly config: Settings };
const changedAddresses = ({ cardId, capability, config }: SetCapability, names: AskNames) =>
  addressChange(names.config(cardId, capability), config, names.hostnamesElsewhere(cardId, capability));
/** The addresses and ports that a capability opens stand on the first screen, the names of its other settings in Details. */
function capabilityLines(key: string, config: Settings, gone: readonly string[] = []): readonly AskLine[] {
  const { hostname: _, hostnames: _all, port, protocol, script, ...rest } = config;
  const words = (value: unknown) =>
    (Array.isArray(value) ? value : [value]).filter(
      (each): each is string | number => typeof each === "string" || typeof each === "number",
    );
  const addresses = configHostnames(config);
  return [
    ...(addresses.length ? [deciding(said`Address: ${addresses}`)] : []),
    ...stopsAt(gone),
    ...words(port).map((each) =>
      deciding(
        typeof protocol === "string"
          ? said`Port of the machine: ${each} over ${protocol.toUpperCase()}`
          : said`Port of the machine: ${each}`,
      ),
    ),
    ...words(script).map((name) => deciding(said`Worker: ${name}`)),
    ...(typeof config["driver"] === "string" ? [detail(said`Runs as: ${config["driver"]}`)] : []),
    ...namesOf("Settings", rest).map((names) => detail(said`${names} (capability ${key})`)),
    ...(key === "values_meta" ? keySettingLines(rest) : []),
  ];
}
/**
 * What a write of `values_meta` takes out, and which keys the code of a pull request can get after it. Only how many keys and
 * not which ones: not everybody who reads the request may know their names.
 */
function keySettingLines(config: Settings): readonly AskLine[] {
  const { keys, allowInPreviews } = config;
  const entries: readonly unknown[] = typeof keys === "object" && keys !== null ? Object.values(keys) : [];
  const count = (is: (meta: Settings) => boolean, whole: boolean) =>
    entries.filter((meta) => (meta === null ? whole : typeof meta === "object" && is(meta as Settings)))
      .length;
  const many = (n: number) => said`${n} ${n === 1 ? "key" : "keys"}`;
  const gone = Object.keys(config).filter((name) => config[name] === null);
  const less = count((meta) => Object.values(meta).includes(null), true);
  const follows = count((meta) => meta["allowInPreviews"] === null, true);
  const opened = count((meta) => meta["allowInPreviews"] === true, false);
  return [
    ...(gone.length > 0 ? [deciding(said`Removes from the card: ${gone.sort()}`)] : []),
    ...(allowInPreviews === null || allowInPreviews === true
      ? [
          deciding(
            said`Pull request previews can get each key of the card that has no setting of its own for them.`,
          ),
        ]
      : []),
    ...(less > 0 ? [deciding(said`Removes settings of ${many(less)}.`)] : []),
    ...(follows > 0
      ? [
          deciding(
            said`For ${many(follows)}, the setting of the card says whether pull request previews get them.`,
          ),
        ]
      : []),
    ...(opened > 0 ? [deciding(said`Pull request previews can get ${many(opened)}.`)] : []),
  ];
}
const ApprovalGrants = Schema.Struct({
  wireIds: Schema.Array(WireId),
  active: Schema.Array(WireId),
  details: Schema.Array(Schema.String),
  changed: Schema.Array(WireId),
  remaining: Schema.Array(Schema.String),
  endsAt: Schema.NullOr(Time),
  revoked: Schema.Boolean,
});

const CheckText = Schema.String.check(Schema.isPattern(/^(?=.*\S)[^\p{Cc}]{1,400}$/u));
/** Somebody outside of kitshn who may answer a signed check, and the public key of their signature. */
const CheckIssuer = Schema.Struct({
  id: CheckText,
  issuer: CheckText,
  predicate: CheckText,
  subject: CheckText,
  algorithm: Schema.Literals(["ES256", "RS256", "EdDSA"]),
  maxLifetimeMs: Schema.Int.check(Schema.isGreaterThan(0)),
  publicKey: Schema.Record(Schema.String, Schema.String),
});

/** The longest `waitMs` of `ask.read`. */
export const ASK_WAIT_MOST_MS = 60_000;
const AskStatus = Schema.Struct({
  askId: AskId,
  state: Schema.Literals(ASK_STATES),
  /** The Approval page of the Ask (`/ask/<askId>`). It is absolute when kitshn knows its admin host. */
  askUrl: Schema.String,
  op: Schema.String,
  /** The exact call text that the approver sees. */
  text: Schema.String,
  /** Why the caller asks, in its own words: shown as the caller's text, never trusted. */
  intent: Schema.NullOr(Schema.String),
  callerName: Schema.String,
  approverName: Schema.String,
  requestedDuration: Schema.Literals(ASK_DURATIONS),
  createdAt: Time,
  expiresAt: Time,
  /** Who answered, and the window of an approval (null for a denial). null while pending or after a cancel. */
  answer: Schema.NullOr(
    Schema.Struct({ byName: Schema.String, duration: Schema.NullOr(Schema.Literals(ASK_DURATIONS)) }),
  ),
  effects: Schema.Array(Schema.String),
  review: Schema.NullOr(Schema.String),
  grants: Schema.NullOr(ApprovalGrants),
  job: Schema.NullOr(Schema.String),
  /** The approval was consumed. This does not confirm execution. */
  used: Schema.Boolean,
  /** It is pending, and a read with `waitMs` hears of the next change at once. */
  holds: Schema.optionalKey(Schema.Literal(true)),
  /** The change that the approval made. Missing where the caller sends its call itself, or nothing was left to change. */
  changeId: Schema.optionalKey(ChangeId),
  /** What the caller does next, in plain words. */
  next: Schema.String,
  /** Only the requester can receive retryExact or resubmit. Older replies without guidance are observational. */
  nextAction: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("wait"),
        /** `takesEffect`: the approval makes the change itself. */
        onApproval: Schema.Literals(["startJob", "takesEffect", "returnToClient"]),
        /** Only a passkey of the caller is missing, so nobody else can answer. */
        onlyCaller: Schema.optionalKey(Schema.Literal(true)),
      }),
      /** The approval made the change (`changeId`). The same call again answers what it made and changes nothing. */
      Schema.Struct({ kind: Schema.Literal("done") }),
      Schema.Struct({ kind: Schema.Literal("followJob"), cardId: CardId, jobId: Id }),
      Schema.Struct({ kind: Schema.Literal("returnToClient") }),
      Schema.Struct({ kind: Schema.Literal("retryExact") }),
      Schema.Struct({
        kind: Schema.Literal("verify"),
        reason: Schema.Literals(["unconfirmed", "jobUnavailable", "consumed", "grants", "paused"]),
      }),
      Schema.Struct({
        kind: Schema.Literal("stop"),
        reason: Schema.Literals(["superseded", "withdrawn", "expired", "denied", "cancelled", "changed"]),
      }),
      /** Nothing ran. `askId`: the new request, once somebody sent the call again. */
      Schema.Struct({
        kind: Schema.Literal("resubmit"),
        reason: Schema.Literal("changed"),
        askId: Schema.optionalKey(AskId),
      }),
    ]),
  ),
});

const ConnectionId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);
const ClientRef = { cardId: CardId, connectionId: ConnectionId };
const ClientText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\p{Cc}\p{Cf}]+$/u),
);
const ClientModes = Schema.Array(
  Schema.Struct({ op: OpPattern, level: Level, label: ClientText, description: ClientText }),
).check(Schema.isMinLength(1), Schema.isMaxLength(12));
const ClientStates = ["pending", "approved", "denied", "expired", "revoked"] as const;
const ClientSelection = {
  op: Schema.NullOr(Schema.String),
  cardIds: Schema.Array(CardId),
  endsAt: Schema.NullOr(Time),
};
const ClientChoice = {
  connectionId: ConnectionId,
  cardIds: Schema.Array(CardId).check(Schema.isMinLength(1), Schema.isMaxLength(24), Schema.isUnique()),
  op: OpPattern,
  duration: Schema.Literals(["1d", "7d", "30d", "forever"]),
};
const ClientDecision = Schema.Struct({
  review: Schema.NullOr(Schema.String),
  decision: Schema.Literals(["run", "ask", "refuse"]),
  needsPasskey: Schema.Boolean,
  reason: Schema.String,
  approver: Schema.NullOr(Schema.String),
});
const Disconnected = Schema.Struct({ ok: Schema.Literal(true) });
export const kernelOps = {
  "client.propose": defineOp({
    input: Schema.Struct({
      ...ClientRef,
      initiatorId: MemberId,
      clientName: ClientText,
      redirectHost: ClientText,
      returnHost: ClientText,
      returnPath: ClientText,
      modes: ClientModes,
    }),
    output: Schema.Struct({ url: Schema.String }),
    description:
      "A registered plugin prepares a short-lived consent page for a signed-in visitor of its own Card.",
  }),
  "client.status": defineOp({
    input: Schema.Struct(ClientRef),
    output: Schema.Struct({
      ...ClientSelection,
      state: Schema.Literals(ClientStates),
      memberId: Schema.NullOr(MemberId),
      url: Schema.String,
    }),
    read: "caller",
    description: "Read the current grants of one connection created by this plugin.",
  }),
  "client.disconnect": defineOp({
    input: Schema.Struct(ClientRef),
    output: Disconnected,
    description: "A plugin withdraws its own connection and its remaining grants.",
  }),
  "client.review": defineOp({
    input: Schema.Struct({ connectionId: ConnectionId }),
    read: "caller",
    description: "Read your external app request, eligible Cards and current access.",
    output: Schema.Struct({
      ...ClientSelection,
      connectionId: ConnectionId,
      clientName: ClientText,
      redirectHost: ClientText,
      entryName: Schema.String,
      modes: ClientModes,
      targets: Schema.Array(Schema.Struct({ cardId: CardId, name: Schema.String, local: Schema.Boolean })),
      state: Schema.Literals([...ClientStates, "waiting"]),
      expiresAt: Time,
      /** Where the app goes on: while its time lasts, and unless it gave up itself. */
      returnUrl: Schema.NullOr(Schema.String),
      askId: Schema.NullOr(AskId),
      paused: Schema.Boolean,
      /** Who ended a denied request, if it was the person who asked or the app itself. Missing: somebody else said no. */
      endedBy: Schema.optionalKey(Schema.Literals(["you", "app"])),
    }),
  }),
  "client.preview": defineOp({
    input: Schema.Struct(ClientChoice),
    output: ClientDecision,
    read: "caller",
    description: "Check the approval route for a proposed app connection without granting access.",
  }),
  "client.grant": defineOp({
    input: Schema.Struct({ ...ClientChoice, review: Schema.String }),
    output: ClientDecision,
    description:
      "Confirm the exact selection from client.preview. A routed Ask commits the grant on approval.",
    ask: { text: "grant {op} on {cardIds} for {duration}" },
    shows: {
      connectionId: PLUMBING,
      cardIds: leftOut(IN_EFFECTS),
      op: leftOut(IN_EFFECTS),
      duration: leftOut(IN_EFFECTS),
      review: PLUMBING,
    },
    after: ({ duration }) => ({
      undo: "call",
      access: duration === "forever" ? "forever" : { ms: parseInt(duration) * 86_400_000 },
    }),
  }),
  "client.revoke": defineOp({
    input: Schema.Struct({ connectionId: ConnectionId, cardId: Schema.NullOr(CardId) }),
    output: Disconnected,
    description: "Cancel your pending request or withdraw one or all of its grants.",
  }),
  "organize.createRoomAndMove": defineOp({
    input: Schema.Struct({
      requestId: Id,
      name: Name,
      parentRoomId: Schema.NullOr(RoomId),
      cards: Schema.Array(Schema.Struct({ cardId: CardId, fromRoomId: RoomId })),
      wires: Schema.Array(Schema.Struct(wireFields)),
      promoteWireIds: Schema.Array(WireId).check(Schema.isUnique()),
    }),
    output: Schema.Struct({ roomId: RoomId, changeId: ChangeId }),
    description:
      "Create a Room or Folder with Wires and move cards into it. Promote matching direct card Wires and remove empty source Folders in the same change.",
    ask: {
      text: "create {name} in {parentRoomId} and move {cards} with Wires {wires} and promote {promoteWireIds}",
    },
    shows: {
      requestId: PLUMBING,
      name: leftOut(IN_PLAN),
      parentRoomId: leftOut(IN_PLAN),
      cards: leftOut(IN_PLAN),
      wires: leftOut(IN_PLAN),
      promoteWireIds: leftOut(IN_PLAN),
    },
    after: { undo: "history", access: "graph" },
  }),
  "card.move": defineOp({
    input: Schema.Struct({ cardId: CardId, toRoomId: RoomId }),
    output: Schema.Struct({ ...Changed.fields, warning: Schema.optionalKey(Schema.String) }),
    description: "Move a card into another Room or Folder. Needs control on the card and on the new Room.",
    ask: { text: "move the card {cardId} to the Room {toRoomId}" },
    shows: { cardId: TARGET, toRoomId: leftOut(IN_EFFECTS) },
    after: { undo: "history", access: "graph" },
  }),
  "card.set_place": defineOp({
    input: Schema.Struct({ cardId: CardId, placeId: CardId }),
    output: Changed,
    description:
      "Set the configured place before deployment or restore a recorded deployment place. Requires control on the Card and the place. This does not transfer a release or its data.",
    ask: { text: "set the configured place of {cardId} to {placeId}" },
    shows: { cardId: TARGET, placeId: leftOut(IN_EFFECTS) },
    after: BY_HISTORY,
  }),
  "card.create": defineOp({
    input: Schema.Struct({
      name: CardName,
      roomId: RoomId,
      placeId: Schema.NullOr(CardId),
      notes: Schema.optionalKey(Notes),
      capabilities: NewCapabilities,
      siteDrop: Schema.optionalKey(SiteDropSchema),
    }),
    output: Schema.Struct({ cardId: CardId, changeId: ChangeId }),
    description:
      "Create a card in a Room, optionally on a machine (placeId), with capabilities such as a workload or values_meta (a vault). An empty capabilities object makes a plain card.",
    ask: {
      secret: ["capabilities"],
      text: "create the card {name} with {capabilities} in the Room {roomId}[ on the machine {placeId}]",
    },
    shows: {
      name: decides("Name"),
      roomId: decides("Room", (id: string, _input, names) => names.room(id)),
      placeId: decides("Machine", (id: string | null, _input, names) =>
        id === null ? null : names.card(id),
      ),
      capabilities: parts((capabilities: Readonly<Record<string, Settings>>) =>
        Object.keys(capabilities)
          .sort()
          .flatMap((key) => capabilityLines(key, capabilities[key]!)),
      ),
      notes: details("Notes"),
      siteDrop: leftOut("The request of a page has lines of its own, for all that its call names."),
    },
    after: { undo: "history", access: "graph" },
  }),
  "card.delete": defineOp({
    input: Schema.Struct({ cardId: CardId }),
    output: Changed,
    description:
      "Delete a card and its direct Wires. This only changes the map: an app on a machine stays there with its data. To remove the app, call compose.remove or site.remove first. A machine that still runs cards cannot be deleted.",
    ask: { text: "delete the card {cardId}" },
    shows: { cardId: TARGET },
    after: BY_HISTORY,
  }),
  "card.stage_icon": defineOp({
    input: Schema.Struct({
      cardId: CardId,
      contentType: Schema.Literals(CARD_ICON_TYPES),
      base64: Schema.String,
    }),
    output: Schema.Struct({ icon: Schema.String }),
    description:
      "Stage a PNG, JPEG or WebP image up to 100 KB for one card. Pass the returned icon to card.set_data to display it.",
    ask: { secret: ["base64"], text: "stage a {contentType} icon for the card {cardId}" },
    shows: {
      cardId: TARGET,
      contentType: details("Type"),
      base64: details("Image (kitshn does not show it)", (text: string) =>
        sizeText(Math.floor((text.length * 3) / 4)),
      ),
    },
    after: BY_CALL,
  }),
  "card.set_data": defineOp({
    input: Schema.Struct({
      cardId: CardId,
      name: Schema.optionalKey(CardName),
      icon: Schema.optionalKey(CardIcon),
      notes: Schema.optionalKey(Notes),
      /** The name or notes that this call replaces, as its caller read them. */
      was: Schema.optionalKey(
        Schema.Struct({ name: Schema.optionalKey(Schema.String), notes: Schema.optionalKey(Schema.String) }),
      ),
    }).check(
      Schema.makeFilter(
        (input: object) => ["name", "icon", "notes"].some((key) => Object.hasOwn(input, key)),
        {
          expected: "a name, icon or notes to set",
        },
      ),
    ),
    output: Changed,
    description: `Set the name, icon or notes of a card. For icon, use null for Automatic, builtin, favicon, cap:<capability> to follow a supplied icon, emoji:🌱 (one grapheme), the image ID from card.stage_icon or symbol:cloud:blue (one of ${CARD_ICON_SYMBOLS.join(", ")} and one of ${CARD_ICON_COLORS.join(", ")}). With was, it changes nothing if somebody changed that name or those notes since.`,
    ask: { text: "change the card {cardId}:[ name {name}][ icon {icon}][ notes {notes}]" },
    shows: {
      cardId: TARGET,
      name: decides("Name"),
      icon: decides("Icon"),
      notes: decides("Notes"),
      was: VERSION,
    },
    after: BY_HISTORY,
  }),
  "card.set_capability": defineOp({
    input: Schema.Struct({
      cardId: CardId,
      capability: CapabilityKeySchema,
      config: CapabilityConfig,
      /** The `version` of the capability that this config replaces, from `state.read`. */
      version: Schema.optionalKey(Schema.Int),
    }),
    output: Changed,
    description:
      "Attach a capability to a card or replace its config, such as a workload, or the preview policy and the key metadata of values_meta (description, expiresAt, warnBeforeDays, rotateUrl, testAction, rotateAction per key). A write of values_meta keeps every key and field that it leaves out, and null removes one. Any other config is replaced as a whole. Capabilities with their own op (actions, data, place, repo, zone) change only through that op. With version, it changes nothing if somebody replaced the config since.",
    ask: { secret: ["config"], text: "set the {capability} capability of the card {cardId} to {config}" },
    shows: {
      cardId: TARGET,
      // A request about an address names it in its title, so there the capability is a detail.
      capability: parts((capability: string, input: SetCapability, names) => {
        const { added, gone, first } = changedAddresses(input, names);
        return [
          (added.length + gone.length > 0 || first ? detail : deciding)(said`Capability: ${capability}`),
        ];
      }),
      config: parts((config: Settings, input: SetCapability, names) =>
        capabilityLines(input.capability, config, changedAddresses(input, names).gone),
      ),
      version: VERSION,
    },
    after: ({ capability }) =>
      isCapabilityKey(capability) && rulesOf(capability).undoable ? BY_HISTORY : BY_CALL,
  }),
  "card.remove_capability": defineOp({
    input: Schema.Struct({ cardId: CardId, capability: CapabilityKeySchema }),
    output: Changed,
    description: "Remove a capability from a card. Another capability that needs it blocks the removal.",
    ask: { text: "remove the {capability} capability of the card {cardId}" },
    shows: { cardId: TARGET, capability: decides("Capability") },
    after: ({ capability }) =>
      isCapabilityKey(capability) && rulesOf(capability).undoable ? BY_HISTORY : BY_CALL,
  }),
  "card.look": defineOp({
    input: Schema.Struct({
      cardId: CardId,
      ops: Schema.Array(Schema.Literals(LOOK_OPS)).check(Schema.isMinLength(1), Schema.isUnique()),
      /** Only for the data of a Site: the level whose entries it shows. */
      level: Schema.optionalKey(Level),
    }),
    output: Schema.Struct({ ...Changed.fields, request: Schema.String, endsAt: Time }),
    description:
      "Open a look inside a card for an hour: its logs, Jobs, problems and metrics (ops), or the data of a Site as level shows it, for a caller who needs several approvals for them. The approvals cover exactly these reads of this caller until endsAt. It ends earlier with a share or an approver that it rests on, and card.look_end ends it.",
    ask: { text: "{look} the card {cardId} for an hour" },
    shows: {
      cardId: TARGET,
      ops: parts((ops: readonly LookOp[], input: unknown) => {
        const { level } = input as { readonly level?: typeof Level.Type };
        return [...lookRows(ops, level).map(deciding), ...lookSays(ops, level).map(detail)];
      }),
      level: leftOut("The lines about the data say it."),
    },
    after: ({ ops }) => ({
      undo: {
        lost: ops.some(looksIntoData)
          ? "The entries can hold names, addresses and private words of other people. What was read stays known."
          : "Logs and Jobs can hold names, addresses and keys. What was read stays known.",
      },
      access: { ms: LOOK_MS },
    }),
  }),
  "card.look_end": defineOp({
    input: Schema.Struct({
      cardId: CardId,
      request: Id,
      action: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
    }),
    output: Changed,
    description:
      "End an open look inside a card (request) now. The one who looks may always do it, and whoever controls the card. With action: that Action of the card stops running by itself on the approvals of this request. Whoever set it up or approved it may do that too.",
    ask: { text: "end a look inside the card {cardId}" },
    shows: { cardId: TARGET, request: PLUMBING, action: decides("Stops running by itself") },
    after: { undo: { lost: "Only new approvals open it again." }, access: "none" },
  }),
  "card.set_tags": defineOp({
    input: Schema.Struct({
      cardId: CardId,
      tags: Schema.Array(Schema.Literals(CARD_TAGS)).check(Schema.isUnique()),
    }),
    output: Changed,
    description: "Set the tags of a card (disabled, archived). Tags never change who reaches the card.",
    ask: { text: "set the tags of the card {cardId} to {tags}" },
    shows: { cardId: TARGET, tags: decides("Tags") },
    after: BY_HISTORY,
  }),
  "room.rename": defineOp({
    input: Schema.Struct({ roomId: RoomId, name: Name }),
    output: Changed,
    description: "Rename a Room or Folder.",
    ask: { text: "rename the Room {roomId} to {name}" },
    shows: { roomId: TARGET, name: decides("Name") },
    after: BY_HISTORY,
  }),
  "room.delete": defineOp({
    input: Schema.Struct({ roomId: RoomId }),
    output: Changed,
    description: "Delete an empty Room or Folder and its Wires. Move its cards and Folders out first.",
    ask: { text: "delete the Room {roomId}" },
    shows: { roomId: TARGET },
    after: BY_HISTORY,
  }),
  "room.create": defineOp({
    input: Schema.Struct({ name: Name, parentRoomId: Schema.NullOr(RoomId) }),
    output: Schema.Struct({ roomId: RoomId, changeId: ChangeId }),
    description: "Create a top-level Room, or a Folder inside the Room parentRoomId.",
    ask: { text: "create the {kind} {name}[ in {parentRoomId}]" },
    shows: {
      name: decides("Name"),
      parentRoomId: decides("Inside the Room", (id: string | null, _input, names) =>
        id === null ? null : names.room(id),
      ),
    },
    after: { undo: "history", access: "graph" },
  }),
  "room.move": defineOp({
    input: Schema.Struct({ roomId: RoomId, toParentRoomId: RoomId }),
    output: Changed,
    description: "Move a Folder into another top-level Room.",
    ask: { text: "move the Folder {roomId} into the Room {toParentRoomId}" },
    shows: { roomId: TARGET, toParentRoomId: leftOut(IN_EFFECTS) },
    after: { undo: "history", access: "graph" },
  }),
  "room.turn_into_room": defineOp({
    input: Schema.Struct({ roomId: RoomId }),
    output: Changed,
    description: "Turn a Folder into a top-level Room.",
    ask: { text: "turn the Folder {roomId} into a top-level Room" },
    shows: { roomId: TARGET },
    after: { undo: "history", access: "graph" },
  }),
  "wire.set": defineOp({
    input: Schema.Union([
      Schema.Struct({ wireId, targetKind: Schema.Literal("room"), targetId: RoomId, ...wireFields }),
      Schema.Struct({ wireId, targetKind: Schema.Literal("card"), targetId: CardId, ...wireFields }),
      Schema.Struct({ wireId, targetKind: Schema.Literal("room"), targetId: RoomId, ...conditionFields }),
      Schema.Struct({ wireId, targetKind: Schema.Literal("card"), targetId: CardId, ...conditionFields }),
    ]),
    output: Schema.Struct({ wireId: WireId, changeId: ChangeId }),
    description:
      "Give a Member a level (view, use or control) on a Room or card, optionally limited to some ops (an op name, card.* for a namespace, or * for every op), behind an approver (asks), or until endsAt. Conditions that asks and needsPasskey cannot say, such as two approvers, go into requirements in place of both. wireId null creates a Wire; an id replaces it.",
    ask: {
      text: "give {who} {level} on the {targetKind} {targetId}: ops {ops}, asks {asks}, passkey {needsPasskey}, until {endsAt} (Wire {wireId})",
    },
    shows: {
      targetKind: TARGET,
      targetId: TARGET,
      wireId: leftOut(IN_EFFECTS),
      who: OPENS_UPLOADS,
      level: leftOut(IN_EFFECTS),
      ops: leftOut(IN_EFFECTS),
      needsPasskey: leftOut(IN_EFFECTS),
      asks: leftOut(IN_EFFECTS),
      endsAt: leftOut("The page shows it as the time of the access."),
      requirements: leftOut(IN_EFFECTS),
    },
    after: ({ endsAt }) => ({ undo: "history", access: endsAt === null ? "forever" : { until: endsAt } }),
  }),
  "wire.share": defineOp({
    input: shareWith(shareWho),
    output: Schema.Struct({
      changeId: ChangeId,
      wires: Schema.Array(
        Schema.Struct({
          wireId: WireId,
          memberId: MemberId,
          /** The email address of a person; null for any other Member. */
          address: Schema.NullOr(Schema.String),
          /** Whether this change created the person. */
          created: Schema.Boolean,
          /** Whether they had exactly this Wire already, which the change then leaves alone. */
          existing: Schema.Boolean,
          /** The text to send to this person. kitshn sends no mail. */
          invitation: Schema.NullOr(Schema.String),
        }),
      ),
      endsAt: Schema.NullOr(Time),
      timeZone: Schema.NullOr(Schema.String),
      link: Schema.String,
    }),
    description:
      'Share a Room or card with one or more people in one change and one approval. who names each by memberId, a machine by {machine: <its card ID>}, which gives access to whoever can run commands on it, or a person by create {verifier: person, externalId: email address} for an address that has no Member: that creates a guest, who holds only what is shared with them and leaves with their last share. Creating needs control on the top Room; without it, the Ask goes to somebody who has it. Send each returned invitation yourself. An approved share takes effect with its approval: read the Ask, and the same call again only answers what it made. The same share again writes nothing: it names the Wires that exist, and changeId is "0" when nothing changed.',
    ask: {
      text: "share the {targetKind} {targetId} with {people}: {level}, ops {ops}, asks {asks}, passkey {needsPasskey}, {end}",
    },
    shows: {
      targetKind: TARGET,
      targetId: TARGET,
      who: OPENS_UPLOADS,
      level: leftOut(IN_EFFECTS),
      ops: leftOut(IN_EFFECTS),
      needsPasskey: leftOut(IN_EFFECTS),
      asks: leftOut(IN_EFFECTS),
      endsAt: leftOut("The page shows it as the time of the access."),
      timeZone: leftOut("The page shows the end in it."),
      requirements: leftOut("The call refuses it."),
    },
    after: ({ endsAt }) => ({ undo: "history", access: endsAt === null ? "forever" : { until: endsAt } }),
  }),
  "wire.delete": defineOp({
    input: Schema.Struct({ wireId: WireId }),
    output: Changed,
    description: "Delete a Wire, which removes the access that it gives.",
    ask: { text: "delete the Wire {wireId}" },
    shows: { wireId: leftOut(IN_EFFECTS) },
    after: BY_HISTORY,
  }),
  "member.set": defineOp({
    input: Schema.Union([
      Schema.Struct({
        ...memberFields,
        kind: Schema.Literal("leaf"),
        verifier: Schema.Literals(STANDARD_VERIFIERS),
        /** Left out on an edit, the login stays. Whoever does not see an address can still rename its person. */
        externalId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320))),
        /**
         * Only for a `token` leaf: the id of its Access service token, which Access policies name (K-402). Omitted on
         * an edit of the same client id, the stored one stays.
         */
        serviceTokenId: Schema.optionalKey(Id),
        /** false makes a guest a full Member. Omitted, a guest stays one. */
        guest: Schema.optionalKey(Schema.Literal(false)),
      }),
      Schema.Struct({
        memberId: Schema.NullOr(MemberId),
        kind: Schema.Literals(["identity", "set"]),
        /** A new one needs a name. Left out on an edit, the name stays. */
        name: Schema.optionalKey(Name),
        /** Who comes in and who goes out. Whoever the call leaves out stays, because its caller may not see them. */
        add: memberList,
        remove: memberList,
      }),
    ]),
    output: Schema.Struct({ memberId: MemberId, changeId: ChangeId }),
    description:
      "Create or edit a Member: a leaf (one person, service token, repo or machine identity), an identity (one person or account behind several leaves, such as an email and phone tokens; a leaf sits in at most one) or a set of Members. memberId null creates one. For an identity or a set, name is its name, add who comes in and remove who goes out. What you leave out stays. guest false makes a guest a full Member, who then gets everything that all people get. An automated set (all:people, place:os-linux, ...) keeps its members on its own and takes no edit.",
    ask: { text: "{change}[ {memberId}][ named {name}]" },
    shows: {
      memberId: leftOut(IN_EFFECTS),
      name: decides("Name"),
      kind: leftOut(IN_EFFECTS),
      verifier: leftOut(IN_EFFECTS),
      externalId: leftOut(IN_EFFECTS),
      add: leftOut(IN_EFFECTS),
      remove: leftOut(IN_EFFECTS),
      guest: leftOut(IN_EFFECTS),
      serviceTokenId: details("Access service token"),
    },
    after: { undo: "history", access: "graph" },
  }),
  "member.delete": defineOp({
    input: Schema.Struct({ memberId: MemberId }),
    output: Changed,
    description:
      "Delete a person, repo, identity or set Member, its Wires and its place in identities and Member sets. Revoke a token with device.revoke. The everyone Member, an automated set, a machine whose place card exists, and a Member that approves a Wire (asks) stay.",
    ask: { text: "delete the Member {memberId}" },
    shows: { memberId: leftOut(IN_EFFECTS) },
    after: BY_HISTORY,
  }),
  "place.set_mesh": defineOp({
    input: Schema.Struct({ placeId: CardId, mesh: Schema.Literals(PLACE_MESH_MODES) }),
    output: Changed,
    description:
      "Set whether the machine's loopback mesh listener is on (loopback) or off. Local KITSHN_MESH_PORT=off always overrides to off.",
    ask: { text: "set the loopback mesh of the machine {placeId} to {mesh}" },
    shows: { placeId: TARGET, mesh: decides("Loopback mesh") },
    after: BY_CALL,
  }),
  "place.set_local_network": defineOp({
    input: Schema.Struct({ placeId: CardId, localNetwork: Schema.Literals(LOCAL_NETWORK_MODES) }),
    output: Changed,
    description:
      "Set whether a Session with the machine goes straight over the local network when caller and machine share one (direct), or always through the tunnel (off). With off, the machine tells kitshn no local address and opens no port.",
    ask: { text: "set the direct route on the local network of the machine {placeId} to {localNetwork}" },
    shows: { placeId: TARGET, localNetwork: decides("Local network") },
    after: BY_CALL,
  }),
  "place.set_build_cache": defineOp({
    input: Schema.Struct({
      placeId: CardId,
      buildCache: Schema.Union([
        Schema.Int.check(Schema.isBetween({ minimum: BUILD_CACHE_GB.min, maximum: BUILD_CACHE_GB.max })),
        Schema.Literals(["off", "default"]),
      ]),
    }),
    output: Changed,
    description:
      "Set how many GB of Docker build cache a machine keeps at most, or off, or default. After each build of an app, kitshn removes what was used longest ago and least often until the rest fits. That is also cache of others who build with the same Docker, or by hand with the account of kitshn. default: 10 GB where Docker runs without root in the account of kitshn, and off everywhere else, because others may use that Docker. state.read shows the last clean-up in liveMachines.",
    ask: { text: "set the build cache of the machine {placeId} to {buildCache}" },
    shows: {
      placeId: TARGET,
      buildCache: always(
        decides.line((value: number | "off" | "default") =>
          value === "off"
            ? said`Build cache: kitshn removes none on this machine`
            : [
                value === "default"
                  ? said`Build cache: at most ${BUILD_CACHE_GB.default} GB, or off where others may use the same Docker`
                  : said`Build cache: at most ${value} GB`,
                said`Cache of everybody who builds with this Docker can go. It does not come back, and their next build is slower`,
              ],
        ),
      ),
    },
    after: BY_CALL,
  }),
  "machine.join": defineOp({
    /**
     * `placeId`: connect an existing machine again, so another computer or a new installation takes over its card.
     * `cutOff` refuses the present computer at once instead of when the code is used, also during a Pause.
     */
    input: Schema.Struct({
      name: Schema.optionalKey(Name),
      roomId: Schema.optionalKey(RoomId),
      placeId: Schema.optionalKey(CardId),
      cutOff: Schema.optionalKey(Schema.Boolean),
    }),
    /** `placeId`: the id of the place card that the machine gets when it trades the code. */
    output: Schema.Struct({
      token: Schema.String,
      expiresAt: Time,
      roomId: RoomId,
      placeId: CardId,
    }),
    description:
      "Make a one-time join code valid for one hour. Requires control on roomId or, if omitted, on the top Room for a place card in Private. Register with `kitshn join <token> --server <address>` on the machine, then run `kitshn service install`. With placeId, connect that machine again: the computer that uses the code takes over its card and the present computer loses access. This needs full control of the card. cutOff makes kitshn refuse the present computer at once, also during a Pause. An approval from before a Pause does not count during it. Its public addresses close as soon as Cloudflare confirms.",
    ask: { text: "{join}[ named {name}][ to the Room {roomId}]" },
    shows: {
      name: decides("Name"),
      roomId: decides("Room", (id: string | undefined, { placeId }, names) =>
        id === undefined && placeId !== undefined ? null : names.room(id ?? PRIVATE_ROOM_ID),
      ),
      placeId: TARGET,
      cutOff: leftOut(IN_EFFECTS),
    },
    after: ({ placeId }) => ({
      undo:
        placeId === undefined
          ? "call"
          : { lost: "Undo does not let the present computer back in. That takes a new code." },
      access: "forever",
    }),
  }),
  "ask.answer": defineOp({
    input: Schema.Union([
      Schema.Struct({ askId: AskId, answer: Schema.Literal("deny") }),
      Schema.Struct({ askId: AskId, answer: Schema.Literal("revoke") }),
      Schema.Struct({
        askId: AskId,
        answer: Schema.Literal("approve"),
        review: Schema.optionalKey(Schema.String),
        duration: Schema.Literals(ASK_DURATIONS),
        targetScope: Schema.Literals(["card", "room"]),
        opScope: Schema.Literals(["op", "level"]),
        /** The machine of a new card (`deploy.ensure_card`). */
        choice: Schema.optionalKey(CardId),
        /** Only a first deploy: its Room, instead of the one that the Ask names. */
        room: Schema.optionalKey(ApprovedRoomSchema),
        /** Only a first deploy: the exact Wires of the new card, instead of its suggested ones. */
        wires: Schema.optionalKey(Schema.Array(ApprovedWireSchema).check(Schema.isMaxLength(30))),
      }),
    ]),
    output: Schema.Struct({
      grants: Schema.optionalKey(ApprovalGrants),
      job: Schema.optionalKey(Schema.String),
    }),
    description:
      "Withdraw the shares that your approval of an earlier request gave: send answer revoke with its askId. Check remaining access in grants. A person answers a request of today on its page, askUrl.",
  }),
  "ask.cancel": defineOp({
    input: Schema.Struct({ askId: AskId }),
    output: Schema.Struct({}),
    description:
      "Take back your pending Ask, or abandon an unused one-time Wire approval. A request that several people approve can also be taken back by an owner of what it is about, until it runs, and one for a machine until a computer uses its code, which then ends. Every approval given so far ends with it.",
  }),
  "command.status": defineOp({
    input: Schema.Struct({ requestId: Id }),
    output: Schema.Union([
      Schema.Struct({ op: Schema.String, outcome: Schema.Literal("ask"), askId: AskId }),
      Schema.Struct({
        id: Id,
        op: Schema.String,
        acceptedAt: Time,
        outcome: Schema.Literals(["unknown", "committed", "confirmed"]),
        result: Schema.Unknown,
      }),
    ]),
    description:
      "Look up your own request after a lost reply. Unknown means check the target before acting. Private results never replay.",
    read: "caller",
  }),
  "ask.read": defineOp({
    input: Schema.Struct({
      askId: AskId,
      waitMs: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: ASK_WAIT_MOST_MS })),
      ).annotate({
        description:
          "While the Ask is pending, kitshn holds the answer until something about it changes, at most this long. Only for a call to /op, and only for an Ask whose last answer said holds.",
      }),
    }),
    output: AskStatus,
    description:
      "Read the state of an Ask (pending, approved, denied or expired), its approval link, and what to do next. Follow nextAction. done means that the approval made the change, which changeId names. Only retryExact and resubmit permit the original client to repeat the exact input: retryExact runs the call, and resubmit makes a new Ask because something that the old one decided on changed. Without them, check the outcome. Send review with ask.answer to bind the displayed choices.",
    read: "caller",
  }),
  "change.undo": defineOp({
    input: Schema.Struct({ changeId: ChangeId }),
    output: Changed,
    description: "Undo one change of the History, if nothing later touched the same rows.",
    ask: { text: "undo the change {changeId}" },
    shows: { changeId: leftOut(IN_EFFECTS) },
    after: { undo: "history", access: "graph" },
  }),
  "pause.set": defineOp({
    input: Schema.Struct({
      paused: Schema.Boolean,
      lockdown: Schema.optionalKey(Schema.Boolean),
      restartPages: Schema.optionalKey(Id),
    }),
    output: Schema.Struct({ paused: Schema.Boolean }),
    description:
      "Pause or resume kitshn. A pause only lowers access and takes no new Asks. lockdown: true (with paused: true) also puts every card that everyone views behind login (K-1504). With Pause off, send paused: false and restartPages with the stop ID from the map to restart public pages.",
    ask: { text: "set the pause to {paused}" },
    shows: {
      paused: leftOut(IN_EFFECTS),
      lockdown: leftOut(IN_EFFECTS),
      restartPages: leftOut("The request names it: Restart public pages."),
    },
    after: BY_CALL,
  }),
  "verification.set": defineOp({
    input: Schema.Struct({
      /** Left out, it stays. */
      defaultAgeMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /** Whose signed checks count, by id. Any other one stays, because the caller may not see it. */
      trust: Schema.optionalKey(Schema.Array(CheckIssuer).check(Schema.isMaxLength(128))),
      remove: Schema.optionalKey(Schema.Array(CheckText).check(Schema.isMaxLength(128), Schema.isUnique())),
    }),
    output: Changed,
    description:
      "Change how people verify in this kitshn. defaultAgeMs is how long a verification counts for each share that names no time of its own; 0 asks every time. trust adds the issuer of a signed check, or replaces the one with that id, and remove takes issuers away by id. What you leave out stays. Each change ends every login, every open request and every verification that still counts.",
    ask: { text: "change how people verify" },
    shows: {
      defaultAgeMs: leftOut(IN_EFFECTS),
      trust: leftOut(IN_EFFECTS),
      remove: leftOut(IN_EFFECTS),
    },
    after: BY_CALL,
  }),
};

/** The id schemas of the kernel, so the ops of other modules (exec-ops.ts) take the same ids. */
export {
  AskId as AskIdSchema,
  Id as IdSchema,
  CardId as CardIdSchema,
  MemberId as MemberIdSchema,
  Time as TimeSchema,
};

type KernelOps = typeof kernelOps;
export type OpName = keyof KernelOps;
export type OpInput<K extends OpName> = KernelOps[K]["input"]["Type"];
export type OpOutput<K extends OpName> = KernelOps[K]["output"]["Type"];

/** What a person has to do outside of kitshn, or a call that makes it possible. Every such answer has these fields. */
export const NextStepSchema = Schema.Struct({
  what: Schema.String,
  /** A link to the place where they do it. */
  where: Schema.String,
  /** How it goes on after that. */
  next: Schema.String,
  /** The operation that does it, or asks somebody who can. */
  call: Schema.optionalKey(
    Schema.Struct({ op: Schema.String, input: Schema.Record(Schema.String, Schema.String) }),
  ),
});
export type NextStep = typeof NextStepSchema.Type;

export interface OpError {
  /** The call can work once somebody did this. */
  readonly needs?: NextStep;
  /** The target may have acted already. Check its Job before retrying. */
  readonly unconfirmed?: true;
  /**
   * `offline`: the machine that runs the target card is not connected now. `budget`: kitshn wrote its event rows of
   * today, and the same call works after midnight UTC. `approval`: the call needs one and said to ask nobody
   * (`NO_ASK_HEADER`), so nobody was asked. `confirm`: a share asks the person at the page first, so nothing ran.
   */
  readonly code:
    | "invalid"
    | "refused"
    | "passkey"
    | "not-found"
    | "k105"
    | "paused"
    | "offline"
    | "budget"
    | "approval"
    | "confirm"
    | "internal";
  readonly message: string;
  /** `confirm`: what the person at the page has to confirm first. The same call then comes back with their yes. */
  readonly question?: PageQuestion;
}

/** The answer of `/op/<name>`: the output, an Ask to wait on, or an error. */
export type OpResult<K extends OpName> =
  | { readonly ok: true; readonly data: OpOutput<K> }
  | {
      readonly ok: false;
      readonly askId: AskIdType;
      readonly requestRecovery?: "unavailable";
    }
  | { readonly ok: false; readonly error: OpError };

export const opNames = Object.keys(kernelOps) as OpName[];
/** `wire.set` with the conditions that `asks` and `needsPasskey` can say. */
export type PlainWireSet = Exclude<OpInput<"wire.set">, { readonly requirements: readonly unknown[] }>;
export const isPlainWireSet = (wire: OpInput<"wire.set">): wire is PlainWireSet =>
  wire.requirements === undefined;

/**
 * The names that kernel routes check on the top Room, in the shape of op names, though no op has them. No plugin may
 * take their namespaces, so a Wire `ops` entry for a plugin never also grants a route.
 */
export const routeOpNames = [
  "address.take_over",
  "change.read",
  "machine.read",
  "screen.arrange",
  "session.sign_out_all",
  "zone.expose",
] as const;
export type RouteOpName = (typeof routeOpNames)[number];

export const isOpName = (name: string): name is OpName => Object.hasOwn(kernelOps, name);

/** Decodes the input of a kernel op. Throws a `SchemaError` on input that does not match. */
/** A schema drops the keys that it does not know, so an entry with two recipients would silently mean one of them. */
function checkRecipients(input: unknown) {
  const who = isRecord(input) && Array.isArray(input["who"]) ? (input["who"] as unknown[]) : [];
  for (const each of who)
    if (isRecord(each) && ["memberId", "machine", "create"].filter((kind) => kind in each).length > 1)
      throw new Error("Name each recipient in one way: memberId, machine or create.");
}

/** The same conditions stand in one order, so that a request is for this share and not for one way to write it. */
const inOneOrder = (wire: OpInput<"wire.set">): OpInput<"wire.set"> =>
  wire.requirements === undefined
    ? wire
    : { ...wire, requirements: parseWireRequirements(wire.requirements) };

export function decodeOpInput<K extends OpName>(name: K, input: unknown): OpInput<K> {
  if (name === "wire.share") checkRecipients(input);
  const schema: Schema.Decoder<OpInput<K>> = kernelOps[name].input;
  const decoded = Schema.decodeUnknownSync(schema)(input);
  return name === "wire.set" ? (inOneOrder(decoded as OpInput<"wire.set">) as OpInput<K>) : decoded;
}

/** What a `member.set` Ask calls the Member, with its article: the words of the Who panel. */
const MEMBER_NOUNS = {
  set: ["a group", "the group"],
  identity: ["an account", "the account"],
  leaf: ["a Member", "the Member"],
} as const;

/**
 * The words of a kernel Ask text that kitshn derives from the input (`renderAsk` context), so the text reads as plain
 * English: `create a group named "Family"`, not `set the set Member (none) named "Family"`.
 */
export function kernelAskContext<K extends OpName>(name: K, input: OpInput<K>): Record<string, string> {
  if (name === "member.set") {
    const member = input as OpInput<"member.set">;
    const [created, updated] = MEMBER_NOUNS[member.kind];
    return { change: member.memberId === null ? `create ${created}` : `update ${updated}` };
  }
  if (name === "wire.set") {
    const { asks, needsPasskey } = describedConditions(input as OpInput<"wire.set">);
    const all = approversIn(input as OpInput<"wire.set">);
    return {
      asks: all.length > 1 ? all.join(" and ") : showValue(asks),
      needsPasskey: showValue(needsPasskey),
    };
  }
  if (name === "wire.share") {
    const share = input as OpInput<"wire.share">;
    return {
      people: share.who
        .map((each) =>
          showValue(
            "memberId" in each
              ? each.memberId
              : "machine" in each
                ? each.machine
                : each.create.externalId.toLowerCase(),
          ),
        )
        .join(", "),
      end: endText(share.endsAt, share.timeZone),
    };
  }
  if (name === "room.create")
    return { kind: (input as OpInput<"room.create">).parentRoomId === null ? "Room" : "Folder" };
  if (name === "card.look")
    return {
      look: (input as OpInput<"card.look">).ops.some(looksIntoData) ? DATA_WORDS : "look inside",
    };
  if (name === "machine.join") {
    const { placeId, cutOff } = input as OpInput<"machine.join">;
    if (placeId === undefined) return { join: "add a new machine" };
    const machine = showValue(placeId);
    return {
      join: cutOff
        ? `cut off the computer of the machine ${machine} now and let another computer take its place`
        : `let another computer take the place of the machine ${machine}`,
    };
  }
  if (name === "card.set_data" && (input as OpInput<"card.set_data">).icon === null)
    return { icon: "Automatic" };
  return {};
}
