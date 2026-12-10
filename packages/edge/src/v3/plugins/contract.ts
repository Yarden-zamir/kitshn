// The plugin contract of kitshn v3 (docs/v3/architecture.md section 1.2): eight optional capabilities. Built-in edge
// plugins implement it as plain modules; machine and remote plugins speak the same shapes over their transports.
import {
  capabilityConfig,
  cardTarget,
  kernelOps,
  workloadDriver,
  type CapabilityKey,
  type Card,
  type CardLook,
  type WorkloadDriver,
  type AskTemplate,
  type CardId,
  type Level,
  type MemberId,
  type OpError,
  type Target,
} from "@kitshn/core";
import { Schema } from "effect";
import type { JobKind } from "../db/schema.ts";
import type { Identity } from "../kernel/router.ts";

/** The schema of a card id, taken from the kernel ops so that plugin and kernel ids never differ. */
export const CardIdSchema = kernelOps["card.move"].input.fields.cardId;

/** An expected op failure with the code of the `/op` answer. Anything else that a handler throws is a bug. */
export class PluginError extends Error {
  readonly code: OpError["code"];
  constructor(code: OpError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

// ── 8. Identity verifier ─────────────────────────────────────────────────────

/** What a verifier proved. `preview`: the call comes from a pull request run, so stores apply their preview rules. */
export type VerifiedIdentity = Identity & {
  readonly preview: boolean;
  /** Verified pull request number from a GitHub Actions OIDC token, when present. */
  readonly oidcPr?: number | null;
  /** Verified pull request head branch (`head_ref`) from a GitHub Actions OIDC token, when present. */
  readonly oidcHeadRef?: string | null;
  /** Verified numeric GitHub repository ID from OIDC, when present. */
  readonly oidcRepoId?: string | null;
  /** Verified GitHub Actions workflow run ID from OIDC, when present. */
  readonly oidcRunId?: string | null;
  /** Verified GitHub actor login from OIDC, when present. */
  readonly oidcActor?: string | null;
  /** Verified numeric GitHub actor ID from OIDC, when present. */
  readonly oidcActorId?: string | null;
  /** Verified GitHub Actions event name from OIDC (e.g. `pull_request`, `pull_request_target`), when present. */
  readonly oidcEvent?: string | null;
  /** Verified GitHub repository owner login from OIDC, when present. */
  readonly oidcOwner?: string | null;
  /** Verified git ref (`ref`) of a GitHub Actions run, when present. */
  readonly oidcRef?: string | null;
  /** K-110: `iat` of a person's Access token, in seconds; 0 when the token has none. */
  readonly issuedAt?: number;
};

/** Capability 8 (edge plugins only). Returns null for a request that carries no valid credential of this verifier. */
export interface IdentityVerifier {
  verify(request: Request): Promise<VerifiedIdentity | null>;
}

// ── 1. Cards ─────────────────────────────────────────────────────────────────

/** A card as a plugin reads it: the plugin decodes the config of the capability that it owns. */
export type PluginCard = Card;

/** The cards that a plugin reads. The kernel gives each plugin one, backed by the Durable Object. */
export interface CardReader {
  get(id: CardId): PluginCard | null;
}

export type CardStatus = "ok" | "working" | "down" | "unknown";
export interface CardFact {
  readonly label: string;
  readonly value: string;
}

/** How the map shows a card of one look (`cardLook`) that a plugin serves. */
export interface CardLookSpec {
  readonly look: CardLook;
  readonly title: string;
  readonly icon: string;
  /** The status and facts that the map shows, from the card. */
  summarize?(card: PluginCard): { readonly status: CardStatus; readonly facts: readonly CardFact[] };
}

const missing = (id: CardId) => new PluginError("not-found", `No card ${id}.`);

/**
 * The card with this id and its config of `capability`, decoded. A card without the capability is invalid input; a
 * config that does not decode is a kitshn bug or a bad import, so it throws as an internal error.
 */
export function readCapability<T>(
  cards: CardReader,
  id: CardId,
  capability: CapabilityKey,
  data: Schema.Decoder<T>,
): { readonly card: PluginCard; readonly data: T } {
  const card = cards.get(id);
  if (card === null) throw missing(id);
  const config = capabilityConfig(card, capability);
  if (config === null) throw new PluginError("invalid", `Card ${id} has no ${capability} capability.`);
  return { card, data: Schema.decodeUnknownSync(data)(config) };
}

/** The card with this id, whose `workload` has one of these drivers, with its workload config decoded. */
export function readWorkload<T>(
  cards: CardReader,
  id: CardId,
  drivers: readonly WorkloadDriver[],
  data: Schema.Decoder<T>,
): { readonly card: PluginCard; readonly data: T } {
  const card = cards.get(id);
  if (card === null) throw missing(id);
  const driver = workloadDriver(card);
  if (driver === null || !drivers.includes(driver))
    throw new PluginError(
      "invalid",
      `Card ${id} is ${driver === null ? "no workload" : `a ${driver} workload`}, not a ${drivers.join(" or ")} workload.`,
    );
  return { card, data: Schema.decodeUnknownSync(data)(capabilityConfig(card, "workload")) };
}

// ── 2. Operations ────────────────────────────────────────────────────────────

/** The caller of a plugin op: the leaf that a verifier proved and that the one rule checked. */
export interface PluginCaller {
  readonly memberId: MemberId;
  readonly preview: boolean;
  /** The call came through `/op/passkey/*` (K-1723). A Session of the call needs the same proof when it opens. */
  readonly passkey?: boolean;
  /** `NO_ASK_HEADER` (`x-kitshn-no-ask: 1`): a `gate: "handler"` op must refuse instead of making or spending an Ask. */
  readonly noAsk?: boolean;
  /** Verified pull request number from a GitHub Actions OIDC token, when present. */
  readonly oidcPr?: number | null;
  /** Verified pull request head branch (`head_ref`) from a GitHub Actions OIDC token, when present. */
  readonly oidcHeadRef?: string | null;
  /** Verified GitHub Actions event name from OIDC, when present. */
  readonly oidcEvent?: string | null;
  /** Verified numeric GitHub repository ID from OIDC, when present. */
  readonly oidcRepoId?: string | null;
  /** Verified GitHub Actions workflow run ID from OIDC, when present. */
  readonly oidcRunId?: string | null;
  /** The delivery of an `op` handler that makes this call, for an event that the op publishes (K-2106). */
  readonly cause?: { readonly deliveryId: string; readonly depth: number };
}

export interface OpContext {
  readonly caller: PluginCaller;
  readonly now: number;
  /** The raw body of an op with `body: "bytes"`, streamed and never buffered; null for every other op. */
  readonly body: ReadableStream<Uint8Array> | null;
}

/**
 * One `(target, level)` that an op needs. The registry adds the op name to make a core `Requirement`, or takes `op`:
 * the op name with one more segment (`secrets.read.API_KEY`), or one of `requirementOps` of the op with one.
 */
export type Need = Target & { readonly level: Level; readonly op?: string };

/**
 * The methods use method syntax on purpose: it lets a handler of a narrow input sit in a record of `PluginOp`. The
 * registry decodes the input with `input` before it calls `requires` or `run`, so the narrow type holds.
 */
interface OpBase<I extends Schema.Top> {
  readonly input: I;
  /** The lowest level that `requires` asks for. `plugins.list` shows it; the rule reads `requires` only. */
  readonly level: Level;
  /**
   * The targets and levels that the one rule checks before `run`. At least one, except for a `read: "caller"` or
   * `gate: "handler"` op, which names none.
   */
  requires(input: I["Type"]): readonly Need[];
  /**
   * The op writes nothing, so it also runs during a Pause (K-1504). `rule`: the one rule checks `requires` as for any
   * op. `caller`: the op names no requirement, because its handler returns only what the caller reaches (pillar 2),
   * as `GET /api/state` does. A `caller` op never makes an Ask.
   */
  readonly read?: "rule" | "caller";
  /**
   * `handler`: the op writes, but its handler runs the one rule and the Pause check itself (`gateDeployEnsure`), because
   * what it needs depends on the graph. The kernel then checks neither, like for a `caller` read.
   */
  readonly gate?: "handler";
  /**
   * This call reaches only the caller's own data, such as the clipboard of its principal, so `requires` names nothing
   * for it. The kernel still checks Pause and refuses site buttons; the handler refuses `everyone` and previews.
   */
  ownSlotOnly?(input: I["Type"]): boolean;
  /**
   * The op only takes access away, such as a teardown or a delete, so it also runs during a Pause (K-1504). The one
   * rule, the passkey and the Ask checks stay as for any op.
   */
  readonly lowersAccess?: boolean;
  /** What the op does, for agents: the MCP `tools/list` shows it. One or two short sentences. */
  readonly description: string;
  /** `bytes`: the call carries a raw body in `OpContext.body`, such as an upload. */
  readonly body?: "bytes";
  /** The kernel records a `jobs` row for each call of this op. */
  readonly job?: JobKind;
  /**
   * What the approver reads when a call makes an Ask (`renderAsk`), with the input fields that it hides. Besides the
   * input fields, the Worker fills `{card}`: the title and id of the target card. Without it the Ask shows the op and
   * its targets. Either way the approval binds the whole input (`askBinding`).
   */
  readonly ask?: AskTemplate;
  /**
   * Top-level input fields that an approval does not bind (K-1714), because each call sends its own: the Session key
   * (`key`) of an op that answers a Pass. The Pass binds that key instead.
   */
  readonly unbound?: readonly string[];
  /** Op names that `requires` may name, as is or with one more segment, instead of this op, such as `values.read`. */
  readonly requirementOps?: readonly string[];
}

export interface CallOp<I extends Schema.Top, O extends Schema.Top> extends OpBase<I> {
  readonly mode: "call";
  readonly output: O;
  run(context: OpContext, input: I["Type"]): Promise<O["Type"]>;
}

/**
 * Every op is a `call` (section 1.2). An op that moves bytes answers a Pass, and the client opens a Session with it;
 * no op streams through the Worker.
 */
export type PluginOp = CallOp<Schema.Top, Schema.Top>;

/** The op names no requirement: its handler checks the caller itself, so the kernel runs no one rule for it. */
export const checksCallerItself = (op: PluginOp) => op.read === "caller" || op.gate === "handler";

/** The level and the requirement of the common op: one `level` on the card `input.cardId`. */
export const onCard = (level: Level) => ({
  level,
  requires: (input: { readonly cardId: CardId }): readonly Need[] => [{ ...cardTarget(input.cardId), level }],
});

export const callOp = <I extends Schema.Top, O extends Schema.Top>(op: Omit<CallOp<I, O>, "mode">) =>
  ({ mode: "call", ...op }) as CallOp<I, O>;

// ── 3. Exposures ─────────────────────────────────────────────────────────────

export const EXPOSURE_KINDS = ["tunnel", "worker", "r2", "external"] as const;
export type ExposureKind = (typeof EXPOSURE_KINDS)[number];

export type ExposureTarget =
  | { readonly kind: "tunnel"; readonly placeId: CardId; readonly service: string }
  | { readonly kind: "worker"; readonly script: string }
  | { readonly kind: "r2"; readonly prefix: string }
  | { readonly kind: "external"; readonly cname: string };

/** A desired `hostname → target`. The Cloudflare reconciler is its only writer. */
export interface Exposure {
  readonly hostname: string;
  readonly target: ExposureTarget;
  /** K-1108: serve the offline page while the target is down. */
  readonly offlineFallback: boolean;
}

export interface Exposures {
  readonly kinds: readonly ExposureKind[];
  desired(card: PluginCard): readonly Exposure[];
}

// ── 4. Visitor check and link ────────────────────────────────────────────────

export interface VisitorLink {
  /** `grants-changed`: the audience of one of the plugin's cards changed. */
  grantsChanged?(cardId: CardId): Promise<void>;
  /** Whether this leaf reaches the card now. */
  check(cardId: CardId, memberId: MemberId): Promise<boolean>;
  /** Proxies a visitor request to the workload of the card. */
  link?(cardId: CardId, request: Request): Promise<Response>;
  /** Labels that the plugin attests for a caller, such as an agent name. */
  attestedLabels?(memberId: MemberId): Promise<Readonly<Record<string, string>>>;
}

// ── 5. State blob ────────────────────────────────────────────────────────────

/** Opaque desired state per place or Room in `plugin_kv`. kitshn stores it and never reads it. */
export interface StateBlob {
  readonly scope: "place" | "room";
  readonly maxBytes: number;
}

// ── 6. Recipe fields ─────────────────────────────────────────────────────────

/** A field of `defineApp`: a typed helper for built-ins, `{ kind, config }` for custom plugins. */
export interface RecipeField {
  readonly field: string;
  readonly config: Schema.Top;
}

// ── 7. Backup hook ───────────────────────────────────────────────────────────

/** A command as an argument list. */
export type Command = readonly string[];

/** K-1816: without `dump`, the engine takes a two-pass backup with `quiesce`/`resume` or `stop`/`start`. */
export interface BackupHook {
  readonly paths: readonly string[];
  readonly quiesce?: Command;
  readonly resume?: Command;
  readonly stop?: Command;
  readonly start?: Command;
  readonly dump?: Command;
}

// ── The plugin ───────────────────────────────────────────────────────────────

/** A plugin: its kind (the namespace of its ops) and any of the eight capabilities. */
export interface Plugin {
  readonly kind: string;
  readonly cards?: readonly CardLookSpec[];
  /** Keyed by the short op name; the registry names each op `<kind>.<short>`. */
  readonly ops?: Readonly<Record<string, PluginOp>>;
  readonly exposures?: Exposures;
  readonly visitorLink?: VisitorLink;
  readonly stateBlob?: StateBlob;
  readonly recipe?: RecipeField;
  backup?(card: PluginCard): BackupHook | null;
  readonly verifier?: IdentityVerifier;
}

/** A built-in plugin that stays off, and why: its secret or binding is not set. `plugins.list` shows it. */
export interface PluginOff {
  readonly kind: string;
  readonly off: string;
}

export const isPluginOff = (slot: Plugin | PluginOff): slot is PluginOff => "off" in slot;
