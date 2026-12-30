// The `clipboard` edge plugin: a short-lived text slot that a caller writes on one device and reads on another. The text
// lives only in the RAM of the Durable Object (`ClipboardStore`): never in SQLite, R2, History, a Job, a log or an Ask,
// so a restart of the object drops every slot. Without a card the slot is the caller's own: every leaf of one identity
// shares it, and no other Member reaches it. With a `place` card the slot belongs to that machine, and the one rule
// checks `use` on the card with the op name, so a Wire with `ops`, `asks` or `needsPasskey` gates it.
import {
  EVERYONE_MEMBER_ID,
  cardTarget,
  isMachineCard,
  type CardId,
  type MemberId,
  BY_CALL,
  lost,
  decides,
  details,
  line,
  said,
  sizeText,
  spanText,
} from "@kitshn/core";
import { Schema } from "effect";
import { CardIdSchema, PluginError, callOp, type CardReader, type Need, type Plugin } from "./contract.ts";

export const CLIPBOARD_MAX_BYTES = 262_144;
export const CLIPBOARD_MIN_TTL_SECONDS = 5;
export const CLIPBOARD_MAX_TTL_SECONDS = 900;
export const CLIPBOARD_DEFAULT_TTL_SECONDS = 120;
/** The slots that RAM holds at most: 64 slots of 256 KiB keep the object far below its memory limit. */
export const CLIPBOARD_MAX_SLOTS = 64;

export interface ClipSlot {
  readonly text: string;
  readonly bytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly once: boolean;
  /** The name of the leaf that wrote it. */
  readonly from: string;
}

/**
 * The slots in RAM. A write replaces the slot and moves it to the end of the map, so the first key is always the slot
 * written longest ago. Expired slots go on the next access of any slot, not on a timer: until then the text stays in
 * memory but no op returns it. Revisit with an alarm if expired text must leave memory at its exact expiry.
 */
export class ClipboardStore {
  readonly #slots = new Map<string, ClipSlot>();
  readonly #maxSlots: number;

  constructor(maxSlots = CLIPBOARD_MAX_SLOTS) {
    this.#maxSlots = maxSlots;
  }

  get size(): number {
    return this.#slots.size;
  }

  #prune(now: number): void {
    for (const [key, slot] of this.#slots) if (slot.expiresAt <= now) this.#slots.delete(key);
  }

  put(key: string, slot: ClipSlot, now: number): void {
    this.#prune(now);
    this.#slots.delete(key);
    for (const oldest of this.#slots.keys()) {
      if (this.#slots.size < this.#maxSlots) break;
      this.#slots.delete(oldest);
    }
    this.#slots.set(key, slot);
  }

  get(key: string, now: number): ClipSlot | null {
    this.#prune(now);
    return this.#slots.get(key) ?? null;
  }

  delete(key: string, now: number): boolean {
    this.#prune(now);
    return this.#slots.delete(key);
  }
}

/** The number of UTF-8 bytes of a text: the cap counts bytes, not UTF-16 units. */
export const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export interface ClipboardPluginConfig {
  readonly store: ClipboardStore;
  readonly cards: CardReader;
  /** The principal of a leaf (`principalOf`): every leaf of one identity gets the same id. */
  readonly principalOf: (memberId: MemberId) => string;
  /** The name of a Member, for the `from` of a read. */
  readonly nameOf: (memberId: MemberId) => string;
}

type Scoped = { readonly cardId?: CardId | undefined };

/** No requirement for the caller's own slot; `use` on the machine for a machine slot. */
const clipboardNeeds = (input: Scoped): readonly Need[] =>
  input.cardId === undefined ? [] : [{ ...cardTarget(input.cardId), level: "use" }];

const ownSlotOnly = (input: Scoped) => input.cardId === undefined;

/** The page names the machine. Without one, the caller uses the clipboard that all its own devices share. */
const ownClipboard = decides.line((id: string | undefined) =>
  id === undefined ? said`Uses the clipboard of whoever asks.` : null,
);
const Scope = { cardId: Schema.optionalKey(CardIdSchema) };

/** The size of a text that the clipboard takes. */
function fits(text: string): number {
  const bytes = utf8Bytes(text);
  if (bytes > CLIPBOARD_MAX_BYTES)
    throw new PluginError(
      "invalid",
      `The clipboard takes at most ${CLIPBOARD_MAX_BYTES} bytes of text, not ${bytes}.`,
    );
  return bytes;
}

export function clipboardPlugin(config: ClipboardPluginConfig): Plugin {
  const { store } = config;

  /** The key of the slot of a call, after the checks that no Wire can lift. */
  function slotOf(caller: { readonly memberId: MemberId; readonly preview: boolean }, input: Scoped) {
    if (caller.memberId === EVERYONE_MEMBER_ID)
      throw new PluginError("refused", "Sign in to use the clipboard.");
    if (caller.preview) throw new PluginError("refused", "A pull request run has no clipboard.");
    if (input.cardId === undefined)
      return { key: `principal:${config.principalOf(caller.memberId)}`, slot: "principal" as const };
    const card = config.cards.get(input.cardId);
    if (card === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
    // place-edge is a place with no daemon, so it has no clipboard.
    if (!isMachineCard(card))
      throw new PluginError("invalid", `Card ${input.cardId} is no machine: only a machine has a clipboard.`);
    return { key: `card:${input.cardId}`, slot: "card" as const };
  }

  return {
    kind: "clipboard",
    ops: {
      write: callOp({
        description:
          "Put text on a short-lived clipboard (default 2 minutes, at most 15) that lives in kitshn's memory only. Without cardId it is your own clipboard on every device of yours; with the cardId of a machine, its clipboard (needs use). once: the first read deletes it.",
        input: Schema.Struct({
          ...Scope,
          // A plain string: a length check here would put the text into its error message.
          text: Schema.String,
          ttlSeconds: Schema.optionalKey(
            Schema.Int.check(
              Schema.isBetween({ minimum: CLIPBOARD_MIN_TTL_SECONDS, maximum: CLIPBOARD_MAX_TTL_SECONDS }),
            ),
          ),
          once: Schema.optionalKey(Schema.Boolean),
        }),
        output: Schema.Struct({
          ok: Schema.Literal(true),
          bytes: Schema.Number,
          expiresAt: Schema.Number,
          once: Schema.Boolean,
          slot: Schema.Literals(["principal", "card"]),
        }),
        level: "use",
        requires: clipboardNeeds,
        ownSlotOnly,
        ask: {
          text: "write to the clipboard[ of {card}][, burnt on its first read{once}]",
          secret: ["text"],
        },
        shows: {
          cardId: ownClipboard,
          text: decides("Text (kitshn does not show it)", (text: string) => sizeText(utf8Bytes(text))),
          once: decides.when("The text goes after its first read."),
          ttlSeconds: details("The text goes after", (seconds: number | undefined) =>
            spanText((seconds ?? CLIPBOARD_DEFAULT_TTL_SECONDS) * 1000),
          ),
        },
        after: BY_CALL,
        several: {
          async find({ text }) {
            fits(text);
            return {
              says: [line.decides("It takes the place of the text that lies there now.")],
              lost: "The text that lies there now goes for good.",
            };
          },
        },
        async run(context, input) {
          const { key, slot } = slotOf(context.caller, input);
          const bytes = fits(input.text);
          const once = input.once ?? false;
          const expiresAt = context.now + (input.ttlSeconds ?? CLIPBOARD_DEFAULT_TTL_SECONDS) * 1000;
          const from = config.nameOf(context.caller.memberId);
          store.put(
            key,
            { text: input.text, bytes, createdAt: context.now, expiresAt, once, from },
            context.now,
          );
          return { ok: true as const, bytes, expiresAt, once, slot };
        },
      }),
      read: callOp({
        description:
          "Read the short-lived clipboard: your own without cardId, or the clipboard of a machine (needs use). clear: delete it after this read. Answers empty: true when nothing is there or it expired.",
        input: Schema.Struct({ ...Scope, clear: Schema.optionalKey(Schema.Boolean) }),
        output: Schema.Union([
          Schema.Struct({ ok: Schema.Literal(true), empty: Schema.Literal(true) }),
          Schema.Struct({
            ok: Schema.Literal(true),
            empty: Schema.Literal(false),
            text: Schema.String,
            bytes: Schema.Number,
            createdAt: Schema.Number,
            expiresAt: Schema.Number,
            once: Schema.Boolean,
            from: Schema.String,
          }),
        ]),
        level: "use",
        requires: clipboardNeeds,
        ownSlotOnly,
        ask: { text: "read the clipboard[ of {card}][ and clear it{clear}]" },
        shows: { cardId: ownClipboard, clear: decides.when("Clears the clipboard after this read.") },
        after: ({ clear }) =>
          clear === true
            ? lost("The clipboard is empty after this read.")
            : // Often a password, and gone after the first read if its writer said so.
              lost("Whoever reads the text knows it."),
        several: {
          find: async () => ({
            says: [
              line.decides("kitshn does not know what lies there. It is often a password."),
              line.decides("By the time that somebody reads it, it can be another text, or none."),
            ],
            lost: "Whoever asks knows the text then, and nobody can take that back.",
          }),
        },
        async run(context, input) {
          const { key } = slotOf(context.caller, input);
          const slot = store.get(key, context.now);
          if (slot === null) return { ok: true as const, empty: true as const };
          if (slot.once || input.clear === true) store.delete(key, context.now);
          const { text, bytes, createdAt, expiresAt, once, from } = slot;
          return { ok: true as const, empty: false as const, text, bytes, createdAt, expiresAt, once, from };
        },
      }),
      clear: callOp({
        description:
          "Delete the short-lived clipboard: your own without cardId, or the clipboard of a machine (needs use).",
        input: Schema.Struct(Scope),
        output: Schema.Struct({ ok: Schema.Literal(true), cleared: Schema.Boolean }),
        level: "use",
        requires: clipboardNeeds,
        ownSlotOnly,
        // Deleting text only takes it away, so it also runs during a Pause (K-1504).
        lowersAccess: true,
        ask: { text: "clear the clipboard[ of {card}]" },
        shows: { cardId: ownClipboard },
        after: lost("The text on the clipboard goes for good."),
        async run(context, input) {
          const { key } = slotOf(context.caller, input);
          return { ok: true as const, cleared: store.delete(key, context.now) };
        },
      }),
    },
  };
}
