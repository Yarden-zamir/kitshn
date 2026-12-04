// The typed OpRegistry (docs/v3/architecture.md section 6.1). The Worker decodes every op input with these
// schemas. The UI imports only the types, through `@kitshn/core/client`.
import { Schema } from "effect";
import { LEVELS, VERIFIERS, type AskId as AskIdType } from "./model.ts";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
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

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));
const MachineLabel = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._:-]{0,39}$/));
const Level = Schema.Literals(LEVELS);
const Time = Schema.Int.check(Schema.isGreaterThan(0));
/** A namespaced op name: `<plugin>.<op>`. */
const OpNameSchema = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/));
const Ops = Schema.Array(OpNameSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(50),
  Schema.isUnique(),
);

const Changed = Schema.Struct({ changeId: ChangeId });

const wireFields = {
  who: MemberId,
  level: Level,
  ops: Schema.NullOr(Ops),
  needsPasskey: Schema.Boolean,
  asks: Schema.NullOr(MemberId),
  endsAt: Schema.NullOr(Time),
};
/** null: create a new Wire. An id: replace that Wire. */
const wireId = Schema.NullOr(WireId);

const memberFields = { memberId: Schema.NullOr(MemberId), name: Name };

/** The largest card body, as JSON text. A card body is plugin data, so the kernel only bounds its size. */
export const CARD_BODY_MAX_CHARS = 16 * 1024;
const CardBody = Schema.JsonObject.check(
  Schema.makeFilter((body: Schema.JsonObject) => JSON.stringify(body).length <= CARD_BODY_MAX_CHARS, {
    expected: `a card body of at most ${CARD_BODY_MAX_CHARS} characters of JSON`,
  }),
);
const CardKind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/));

/** The windows of an approval; `once` approves the waiting call only. */
export const ASK_DURATIONS = ["once", "15m", "1h", "24h", "forever"] as const;
export type AskDuration = (typeof ASK_DURATIONS)[number];

export interface OpDef<I extends Schema.Top, O extends Schema.Top> {
  readonly input: I;
  readonly output: O;
}

export const defineOp = <I extends Schema.Top, O extends Schema.Top>(def: OpDef<I, O>): OpDef<I, O> => def;

export const kernelOps = {
  "card.move": defineOp({ input: Schema.Struct({ cardId: CardId, toRoomId: RoomId }), output: Changed }),
  "card.set_public": defineOp({
    input: Schema.Struct({ cardId: CardId, public: Schema.Boolean }),
    output: Changed,
  }),
  /** A new card in a Room. The Private room needs `control` on admin, like every other Private placement. */
  "card.create": defineOp({
    input: Schema.Struct({ kind: CardKind, roomId: RoomId, placeId: Schema.NullOr(CardId), body: CardBody }),
    output: Schema.Struct({ cardId: CardId, changeId: ChangeId }),
  }),
  /** Sets top-level keys of a card body, such as `allowInPreviews`. Keys that `data` does not name stay. */
  /** Deletes a card and its direct Wires. A place that still runs cards and the admin card stay. */
  "card.delete": defineOp({ input: Schema.Struct({ cardId: CardId }), output: Changed }),
  "card.set_data": defineOp({
    input: Schema.Struct({ cardId: CardId, data: CardBody.check(Schema.isMinProperties(1)) }),
    output: Changed,
  }),
  "room.rename": defineOp({ input: Schema.Struct({ roomId: RoomId, name: Name }), output: Changed }),
  "room.set_public": defineOp({
    input: Schema.Struct({ roomId: RoomId, public: Schema.Boolean }),
    output: Changed,
  }),
  /** Deletes an empty Room or Folder and its Wires. Move its cards and Folders out first. */
  "room.delete": defineOp({ input: Schema.Struct({ roomId: RoomId }), output: Changed }),
  "room.create": defineOp({
    input: Schema.Struct({ name: Name, parentRoomId: Schema.NullOr(RoomId), public: Schema.Boolean }),
    output: Schema.Struct({ roomId: RoomId, changeId: ChangeId }),
  }),
  /** Moves a Folder into another top-level Room. */
  "room.move": defineOp({
    input: Schema.Struct({ roomId: RoomId, toParentRoomId: RoomId }),
    output: Changed,
  }),
  /** Turns a Folder into a top-level Room. */
  "room.turn_into_room": defineOp({ input: Schema.Struct({ roomId: RoomId }), output: Changed }),
  "wire.set": defineOp({
    input: Schema.Union([
      Schema.Struct({ wireId, targetKind: Schema.Literal("room"), targetId: RoomId, ...wireFields }),
      Schema.Struct({ wireId, targetKind: Schema.Literal("card"), targetId: CardId, ...wireFields }),
    ]),
    output: Schema.Struct({ wireId: WireId, changeId: ChangeId }),
  }),
  "wire.delete": defineOp({ input: Schema.Struct({ wireId: WireId }), output: Changed }),
  "member.set": defineOp({
    input: Schema.Union([
      Schema.Struct({
        ...memberFields,
        kind: Schema.Literal("leaf"),
        verifier: Schema.Literals(VERIFIERS),
        externalId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320)),
        /**
         * Only for a `token` leaf: the id of its Access service token, which Access policies name (K-402). Omitted on
         * an edit of the same client id, the stored one stays.
         */
        serviceTokenId: Schema.optionalKey(Id),
      }),
      Schema.Struct({
        ...memberFields,
        kind: Schema.Literal("set"),
        memberIds: Schema.Array(MemberId).check(Schema.isMaxLength(500), Schema.isUnique()),
      }),
    ]),
    output: Schema.Struct({ memberId: MemberId, changeId: ChangeId }),
  }),
  "place.set_labels": defineOp({
    input: Schema.Struct({
      placeId: CardId,
      labels: Schema.Array(MachineLabel).check(Schema.isMaxLength(20), Schema.isUnique()),
    }),
    output: Changed,
  }),
  "ask.answer": defineOp({
    input: Schema.Union([
      Schema.Struct({ askId: AskId, answer: Schema.Literal("deny") }),
      Schema.Struct({
        askId: AskId,
        answer: Schema.Literal("approve"),
        duration: Schema.Literals(ASK_DURATIONS),
        targetScope: Schema.Literals(["card", "room"]),
        opScope: Schema.Literals(["op", "level"]),
        choice: Schema.optionalKey(CardId),
      }),
    ]),
    /** The Wire that a timed or permanent approval creates; null for `once` and `deny`. */
    output: Schema.Struct({ wireId: Schema.NullOr(WireId) }),
  }),
  "ask.cancel": defineOp({ input: Schema.Struct({ askId: AskId }), output: Schema.Struct({}) }),
  "change.undo": defineOp({ input: Schema.Struct({ changeId: ChangeId }), output: Changed }),
  /** `lockdown: true` (with `paused: true`) also closes public cards behind Access (K-1504). */
  "pause.set": defineOp({
    input: Schema.Struct({ paused: Schema.Boolean, lockdown: Schema.optionalKey(Schema.Boolean) }),
    output: Schema.Struct({ paused: Schema.Boolean }),
  }),
};

type KernelOps = typeof kernelOps;
export type OpName = keyof KernelOps;
export type OpInput<K extends OpName> = KernelOps[K]["input"]["Type"];
export type OpOutput<K extends OpName> = KernelOps[K]["output"]["Type"];

export interface OpError {
  /** `offline`: the machine that runs the target card is not connected now. */
  readonly code: "invalid" | "refused" | "passkey" | "not-found" | "k105" | "paused" | "offline" | "internal";
  readonly message: string;
}

/** The answer of `/op/<name>`: the output, an Ask to wait on, or an error. */
export type OpResult<K extends OpName> =
  | { readonly ok: true; readonly data: OpOutput<K> }
  | { readonly ok: false; readonly askId: AskIdType }
  | { readonly ok: false; readonly error: OpError };

export const opNames = Object.keys(kernelOps) as OpName[];

export const isOpName = (name: string): name is OpName => Object.hasOwn(kernelOps, name);

/** Decodes the input of a kernel op. Throws a `SchemaError` on input that does not match. */
export function decodeOpInput<K extends OpName>(name: K, input: unknown): OpInput<K> {
  const schema: Schema.Decoder<OpInput<K>> = kernelOps[name].input;
  return Schema.decodeUnknownSync(schema)(input);
}
