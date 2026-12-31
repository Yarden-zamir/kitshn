// Readable Asks (docs/v3/architecture.md section 2.3): each op declares the text that an approver reads, as a template
// with `{field}` placeholders. The Worker fills it from the op input, hides the secret fields, and binds an approval to
// an HMAC of that text and the input, so "Approve once" covers that exact call and nothing else.
// Pure and free of `effect`: the UI, the CLI and the daemon import it.
import type { AskNames } from "./ask-inputs.ts";
import type { Level, MemberId, Target, WireId } from "./model.ts";
import type { RequestView } from "./request-contract.ts";

/** The Ask text of an op. `secret`: the top-level input fields that the text shows as `HIDDEN`. */
export interface AskTemplate {
  readonly text: string;
  readonly secret?: readonly string[];
}

/**
 * How the effect of an approved call goes away again. `history`: Undo in History restores it. `call`: another call sets
 * it back. `nothing`: the call changes nothing. `lost`: nothing brings it back, and the sentence says what is lost.
 */
export type Undo = "history" | "call" | "nothing" | { readonly lost: string };
/**
 * How long the access lasts that an approved call gives: to a time, or `ms` from when it runs. Never how long the
 * approval itself counts.
 */
export type Access = "none" | "forever" | { readonly until: number } | { readonly ms: number };

/**
 * What an approved call leaves behind. `graph`: the Worker reads the access from the Wires that the change gives. null:
 * nobody said, so the approver reads that it may last and cannot be undone.
 */
export interface Aftermath {
  readonly undo: Undo | null;
  readonly access: Access | "graph" | null;
}
/**
 * What an op says next to its `ask` text. Every op that can raise an Ask must say it, so a new op does not compile
 * without it. The method syntax lets the function of a narrow input sit in a record of ops.
 */
export type After<I = unknown> = Aftermath | { of(input: I): Aftermath }["of"];
export const afterOf = <I>(after: After<I>, input: I): Aftermath =>
  typeof after === "function" ? after(input) : after;

export const READS = { undo: "nothing", access: "none" } as const satisfies Aftermath;
/**
 * The call only looks, and nothing of it stays: it answers with what kitshn itself shows of a card, such as its state, its
 * logs, the output of its Jobs, and the rows and keys of a Site, which the Site shows to the same people. A call that hands
 * out a secret, a file, the clipboard or a copy of all data is no such call. Whoever got that keeps it, so its contract
 * says what is lost.
 */
export const leavesNothing = ({ undo, access }: Aftermath): boolean =>
  undo === READS.undo && access === READS.access;
export const BY_HISTORY = { undo: "history", access: "none" } as const satisfies Aftermath;
export const BY_CALL = { undo: "call", access: "none" } as const satisfies Aftermath;
/** An op of an outside plugin, which no code of kitshn vouches for. */
export const UNSTATED = { undo: null, access: null } as const satisfies Aftermath;
export const lost = (what: string) => ({ undo: { lost: what }, access: "none" }) as const satisfies Aftermath;

/**
 * What one effect line of an Ask tells the approver. `final`: something goes or happens for good. `public`: something
 * opens to people who did not sign in. `decides`: an input of the call that the decision depends on, such as a command.
 * `detail`: any other input, which only Details show. `differs`: what nobody can know yet of something that runs later.
 * `power`: somebody gets more than the change seems to give, such as the right to approve. `choice`: what each
 * way to say yes does. `change`: anything else.
 */
export const LINE_KINDS = [
  "change",
  "public",
  "final",
  "decides",
  "detail",
  "differs",
  "power",
  "choice",
] as const;
/** Whether a line says what the call sends. Any other line says what kitshn found about the change. */
export const isInputLine = (kind: LineKind | undefined) => kind === "decides" || kind === "detail";
export type LineKind = (typeof LINE_KINDS)[number];
/** What a request can be about, which its page shows as one row. */
export const THING_KINDS = [
  "files",
  "settings",
  "hook",
  "webhook",
  "button",
  "function",
  "command",
  "action",
] as const;
export type ThingKind = (typeof THING_KINDS)[number];
/** One of several things that a request is about. */
export interface AskThing {
  readonly kind: ThingKind;
  readonly name: string;
  /** Who or what starts it and what it does, in one line that is true without the rest. */
  readonly short: string;
  /** `runs`: it runs by itself from then on. `now`: the call itself does it. */
  readonly group: "now" | "runs";
  /** What differs from the last approvals: `new`, `changed: when it starts`. */
  readonly news?: string;
  /** What it runs. The row shows its start, and that there is more. */
  readonly command?: string;
}
/** What the kernel knows of a thing besides its row, so the page can say once what all rows share (`SharedFacts`). */
export interface ThingFacts extends AskThing {
  /** The machine that it runs on, and `short` without it. */
  readonly on?: string;
  readonly brief?: string;
  /** Only its code is another one than at the last approvals: the commit. */
  readonly code?: string;
  /** It is a row only beside something that runs by itself. Else the page stays a plain list. */
  readonly beside?: true;
}
/** What the page says above the rows, because it is true for each thing that runs by itself. */
export interface SharedFacts {
  readonly on?: string;
  readonly code?: string;
}
export interface AskLine {
  readonly text: string;
  readonly kind: LineKind;
  /** Only a yes for good gives it. Once somebody said once, the page leaves it out. */
  readonly forGood?: true;
  /** The thing that it is about. Its row opens it. A line without one always shows, and so does each that `mayFold` refuses. */
  readonly thing?: ThingFacts;
  /** The text inside of that row, where nobody has to read the name again. Empty: the row says it without a tap. */
  readonly row?: string;
  /** It says the same as another line of this key, so both become one line that names all of them. */
  readonly same?: SameLine;
}
export interface SameLine {
  readonly key: string;
  /** `names` are rows of the page, so one word can stand for all of them. */
  readonly ofRows?: true;
  readonly names: readonly string[];
  readonly does?: readonly string[];
  /** It comes after all other lines. */
  readonly last?: true;
  /** The sentence about all of them. */
  readonly says: (names: readonly string[], does: readonly string[], many: boolean) => string;
}
/** What nobody can take back and what opens to strangers never folds, whatever it is about. */
export const mayFold = (kind: string) => FOLDS.has(kind);
/** A kind that this version does not know stays open. */
const FOLDS: ReadonlySet<string> = new Set(["change", "decides", "detail", "differs"] satisfies LineKind[]);
export const thingKey = ({ kind, name }: Pick<AskThing, "kind" | "name">) => `${kind}:${name}`;
/** An effect line, made where its text is written. */
export const line = {
  change: (text: string): AskLine => ({ text, kind: "change" }),
  open: (text: string): AskLine => ({ text, kind: "public" }),
  final: (text: string): AskLine => ({ text, kind: "final" }),
  decides: (text: string): AskLine => ({ text, kind: "decides" }),
  detail: (text: string): AskLine => ({ text, kind: "detail" }),
  differs: (text: string): AskLine => ({ text, kind: "differs" }),
  power: (text: string): AskLine => ({ text, kind: "power" }),
  choice: (text: string): AskLine => ({ text, kind: "choice" }),
};

/** `lines` of a yes that can last, where `once` are those of a yes for once. What only the first ones say is `forGood`. */
export function orOnce(lines: readonly AskLine[], once: readonly AskLine[]): readonly AskLine[] {
  const stays = new Set(once.map(({ text }) => text));
  return lines.map((each) => (stays.has(each.text) ? each : { ...each, forGood: true }));
}

/** What the decision screen shows. null: the Worker does not know, so the screen must not look harmless. */
export interface DecisionLine extends Pick<AskLine, "text" | "kind"> {
  /** Its place in `things`, and its text in that row. */
  readonly of?: number;
  readonly row?: string;
}
export interface AskDecision {
  /** What the call does in one sentence, when that says more than its text. */
  readonly headline: string | null;
  readonly lines: readonly DecisionLine[];
  /** The rows of the page. Missing: it is about one simple thing, or an older Worker sent it. */
  readonly things?: readonly AskThing[];
  readonly shared?: SharedFacts;
  readonly undo: Undo | null;
  readonly access: Access | null;
  /** It brings this view of kitshn (`access/card-view`), so whoever says yes can add it to their own views at once. */
  readonly view?: ViewOffer;
}
/** The view of a card, or the one of a new page that gets its ID only when it is there. */
export type ViewOffer = { readonly name: string } & (
  { readonly cardId: string } | { readonly roomId: string }
);

/** Why the caller asks, in its own words: the `/op` header (URI-encoded), the `/mcp` argument and the CLI flag. */
export const INTENT_HEADER = "x-kitshn-intent";
export const INTENT_ARG = "_intent";
/**
 * In `_meta` of `tools/list`: also list the ops with a raw body, which MCP cannot send. In `_meta` of a tool: it is such
 * an op, so `kitshn op <name> --body <file>` calls it.
 */
export const RAW_BODY_META = "kitshn.com/raw-body";
/**
 * An `/op` call that must never make an Ask: one that would is refused (`refused`) instead, and it never spends an
 * approval that waits for the real call. Tab completion sends it, so a background read never pages an approver.
 */
export const NO_ASK_HEADER = "x-kitshn-no-ask";
/**
 * On a call that goes out again by itself after several people approved it: use their approvals, and never ask anew. The
 * approvals can be gone by then, as after another window used them. An older kitshn does not know it.
 */
export const REPEAT_HEADER = "x-kitshn-repeat";
/**
 * The view through which somebody acts on the page of kitshn, by its Member (`access/view`). kitshn's page says it, never the
 * view. Without it the call is the act of the person.
 */
export const VIEW_HEADER = "x-kitshn-view";
/**
 * The page of kitshn that calls, by an ID that it makes when it opens. Only with it can a share ask the person in front of
 * it (`access/person-at-page`).
 */
export const PAGE_HEADER = "x-kitshn-page";
/** The Member whom the page shows as signed in. Another tab can have signed this browser in as somebody else since. */
export const VIEWER_HEADER = "x-kitshn-viewer";
/** Their yes: the `change` of the question that they read. It counts for this page, this call and this request ID. */
export const YES_HEADER = "x-kitshn-yes";
/** How long a question takes a yes. Somebody who comes back later reads it again. */
export const YES_LIVES_MS = 10 * 60_000;

/** What a share asks the person at the page before the call runs. kitshn draws it, and never a view. */
export interface PageQuestion {
  /** What the yes names. Another change, share, view or map gives another one. */
  readonly change: string;
  /** Through which view they do it. null: one of their own shares asks them. */
  readonly view: { readonly id: MemberId; readonly name: string } | null;
  /** Who does it from outside, such as an agent, on the page that its call reached (`access/screen-calls`). */
  readonly caller?: { readonly id: MemberId; readonly name: string };
  readonly op: string;
  /** The call in the words of its contract, for one that says nothing more. */
  readonly text: string;
  /** What it does, and who gets or loses access, as on the page of an approval. */
  readonly decision: AskDecision;
  /** What it is about, by the name that this person sees. */
  readonly target: { readonly kind: "card" | "room"; readonly name: string };
  /** A command, with all that it runs with. */
  readonly command?: NonNullable<RequestView["command"]>;
  /** Ways to stop this question, the smallest first. Empty: they may not change that share. */
  readonly quiet: readonly QuietWay[];
}
/** Shares without a question, which cover this call. */
export interface QuietWay {
  /** All that they allow, one sentence for each. */
  readonly says: readonly string[];
  readonly wires: readonly (Target & {
    /** The share that it takes the place of. null: a new one beside it. */
    readonly wireId: WireId | null;
    readonly who: MemberId;
    readonly level: Level;
    readonly ops: readonly string[] | null;
    readonly needsPasskey: boolean;
    readonly endsAt: number | null;
  })[];
}
/** The longest intent, on every route. */
export const INTENT_MAX_CHARS = 500;

/** What the approver reads in place of a secret field. */
export const HIDDEN = "(hidden)";
/** What the approver reads for a null, missing or empty value. */
export const NONE = "(none)";

/** A placeholder name: `{name}` is a placeholder only when `name` has this form, so `{}` and `{ x }` stay text. */
const PLACEHOLDER_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A placeholder that no value fills. The Worker answers it as invalid input or as a bug of the op. */
export class UnknownPlaceholder extends Error {
  readonly placeholder: string;
  constructor(placeholder: string) {
    super(`The text names {${placeholder}}, which nothing fills.`);
    this.placeholder = placeholder;
  }
}

type Part = { readonly text: string } | { readonly name: string };

/**
 * The text and placeholders of a template, in order. Known limit: a literal `{name}` cannot be written, because
 * there is no escape; revisit when an Action or an Ask text needs one.
 */
function parts(template: string): Part[] {
  const result: Part[] = [];
  let rest = template;
  for (;;) {
    const open = rest.indexOf("{");
    const close = open < 0 ? -1 : rest.indexOf("}", open);
    const name = close < 0 ? "" : rest.slice(open + 1, close);
    if (close < 0) {
      if (rest !== "") result.push({ text: rest });
      return result;
    }
    if (PLACEHOLDER_NAME.test(name)) {
      if (open > 0) result.push({ text: rest.slice(0, open) });
      result.push({ name });
    } else result.push({ text: rest.slice(0, close + 1) });
    rest = rest.slice(close + 1);
  }
}

/** The placeholder names of a template, in order and once each. */
export const placeholdersOf = (template: string): string[] => [
  ...new Set(parts(template).flatMap((part) => ("name" in part ? [part.name] : []))),
];

/** Fills each `{name}` with `fill(name)`. `fill` throws `UnknownPlaceholder` for a name that it does not know. */
export const fillPlaceholders = (template: string, fill: (name: string) => string): string =>
  parts(template)
    .map((part) => ("name" in part ? fill(part.name) : part.text))
    .join("");

/** JSON with sorted keys, so one value always gives one text. */
export const canonicalJson = (value: unknown): string => JSON.stringify(sortKeys(value));

const sortKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
        )
      : value;

/** A word that reads the same in a shell; anything else shows as a JSON string, so a newline cannot fake a line. */
const PLAIN_WORD = /^[A-Za-z0-9@%+=:,./_-]+$/;

/**
 * An emoji with what joins its parts, which stays, or else one character that nobody can see: a control, a zero-width
 * character, a soft hyphen, a tag, a line separator or a direction mark. No lookbehind: Safari before 16.4 has none.
 */
const EMOJI = String.raw`\p{Extended_Pictographic}\p{Emoji_Modifier}?\uFE0F?`;
const UNSEEN = new RegExp(
  String.raw`(${EMOJI}(?:\u200D${EMOJI})*|[0-9#*]\uFE0F\u20E3)|[\p{Cc}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\u2028\u2029\uFFF9-\uFFFB]`,
  "gu",
);

/** Text with each character that nobody can see as its `\uXXXX` escape, so the approver sees it. */
export const visibleText = (text: string): string =>
  text.replace(
    UNSEEN,
    (found, emoji?: string) =>
      emoji ??
      Array.from(
        { length: found.length },
        (_, at) => `\\u${found.charCodeAt(at).toString(16).padStart(4, "0")}`,
      ).join(""),
  );

/**
 * A command as a person reads it: each argument apart, in quotes where it is more than a plain word. A line break shows
 * as `↵` at the end of its line, so nobody takes a new line for a new command.
 */
export const commandLines = (argv: readonly string[]): readonly string[] =>
  argv
    .map((arg) => {
      if (PLAIN_WORD.test(arg)) return arg;
      const quoted = arg.replace(/[\\"]/g, "\\$&").replaceAll("↵", "\\u21b5").replaceAll("\t", "\\t");
      return `"${quoted.split("\n").map(visibleText).join("↵\n")}"`;
    })
    .join(" ")
    .split("\n");

/** What whoever asks reads for a Member whom their own map does not show. */
export const HIDDEN_MEMBER = "somebody whom you do not see";

/** One value as the approver reads it: a list as words, a plain word bare, any other text quoted. */
export function showValue(value: unknown): string {
  if (value === null || value === undefined) return NONE;
  if (value === HIDDEN_MEMBER) return HIDDEN_MEMBER;
  if (typeof value === "string") return PLAIN_WORD.test(value) ? value : visibleText(JSON.stringify(value));
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.length === 0 ? NONE : value.map(showValue).join(" ");
  return visibleText(canonicalJson(value));
}

/**
 * The parts of an Ask template: plain text, and the optional segments in `[` and `]`. Known limit: segments do not
 * nest, and a literal `[` before a `]` cannot be written; revisit when an Ask text needs one.
 */
function segments(template: string): Array<{ readonly optional: boolean; readonly text: string }> {
  const result: Array<{ readonly optional: boolean; readonly text: string }> = [];
  let rest = template;
  for (;;) {
    const open = rest.indexOf("[");
    const close = open < 0 ? -1 : rest.indexOf("]", open);
    if (close < 0) {
      if (rest !== "") result.push({ optional: false, text: rest });
      return result;
    }
    if (open > 0) result.push({ optional: false, text: rest.slice(0, open) });
    result.push({ optional: true, text: rest.slice(open + 1, close) });
    rest = rest.slice(close + 1);
  }
}

/** A value that an optional segment leaves out: missing, null, false, or an empty text, list or object. */
const isEmpty = (value: unknown) =>
  value === undefined ||
  value === null ||
  value === false ||
  value === "" ||
  (typeof value === "object" && Object.keys(value).length === 0);

/**
 * The Ask text of one call. A placeholder takes a `context` value first (names that the Worker knows, such as `card`
 * for the title of the target card), else the input field of that name. A secret field shows `HIDDEN`. A name that
 * neither holds throws `UnknownPlaceholder`, so a template names only required input fields, outside an optional
 * segment. An optional segment, `[, with the stores {secrets}]`, drops out when a placeholder in it is empty or false
 * (a secret field never is), and a `true` in it shows as nothing: the words of the segment say it, as in
 * `[, with stdin{stdin}]`. The approval binds the whole input either way (`askBinding`).
 */
export function renderAsk(
  template: AskTemplate,
  input: Readonly<Record<string, unknown>>,
  context: Readonly<Record<string, string>> = {},
): string {
  const secret = new Set(template.secret ?? []);
  const valueOf = (name: string): unknown => (Object.hasOwn(context, name) ? context[name] : input[name]);
  return segments(template.text)
    .map(({ optional, text }) => {
      if (optional && placeholdersOf(text).some((name) => !secret.has(name) && isEmpty(valueOf(name))))
        return "";
      return fillPlaceholders(text, (name) => {
        if (Object.hasOwn(context, name)) return context[name]!;
        if (!Object.hasOwn(input, name)) throw new UnknownPlaceholder(name);
        if (secret.has(name)) return HIDDEN;
        return optional && input[name] === true ? "" : showValue(input[name]);
      });
    })
    .join("");
}

/** Whether `renderAsk` says the value `value` of `{name}`. An optional segment drops out without one, and says nothing. */
export const saysValue = ({ text, secret = [] }: AskTemplate, name: string, value: unknown): boolean =>
  !secret.includes(name) &&
  segments(text).some(
    (part) => placeholdersOf(part.text).includes(name) && !(part.optional && isEmpty(value)),
  );

/** How a text names a card. The title is caller data, so it is quoted when it is no plain word, and cannot fake a line. */
export const labelOf = (title: string, id: string): string =>
  title === id ? id : `${showValue(title)} (${id})`;

/** Where a text says the card or the Room of the call by its id, or a card by its label `Name (id)`. */
export interface AskSpot {
  readonly at: number;
  readonly length: number;
  readonly is: "card" | "room";
}
/** An Ask text, and where kitshn put its targets. */
export interface AskText {
  readonly text: string;
  readonly spots: readonly AskSpot[];
  /** The text for several people, with the names that all of them may see. */
  readonly named: (names: Pick<AskNames, "card" | "room">) => string;
}
/** `shown`: what the text says for the target `id`. `render` makes the text with something else there. */
interface AskTarget {
  readonly id: string;
  readonly shown: string;
  readonly is: AskSpot["is"];
  /** Where the call leads, such as another Room. The page of one approver knows only the names of what the call is about. */
  readonly leads?: boolean;
  readonly render: (instead: string) => string;
}
/**
 * The page shows names where kitshn put a target, and nowhere else: the same word in a command or a note is not the
 * card. So look where the template puts it, and never for the word.
 */
export function askText(text: string, targets: readonly AskTarget[]): AskText {
  let mark = "spot";
  while (text.includes(mark)) mark += "0";
  const found = targets.flatMap(({ id, shown, is, leads = false, render }) => {
    let at = 0;
    return render(mark)
      .split(mark)
      .slice(0, -1)
      .map((before) => {
        const spot = { at: at + before.length, length: shown.length, is };
        at = spot.at + shown.length;
        return { id, spot, leads };
      });
  });
  found.sort((a, b) => a.spot.at - b.spot.at);
  return {
    text,
    spots: found.flatMap(({ spot, leads }) => (leads ? [] : [spot])),
    named: (names) =>
      found.reduceRight(
        (all, { id, spot: { at, length, is } }) =>
          all.slice(0, at) + names[is](id).text + all.slice(at + length),
        text,
      ),
  };
}
/** The fields of a Room that a call puts something into. */
const LEADS_TO: readonly string[] = ["toRoomId", "parentRoomId", "toParentRoomId"];
/** The text of a kernel op, which names its targets by these input fields. */
export function askTextOf<I extends object>(render: (input: I) => string, input: I): AskText {
  const values = input as Readonly<Record<string, unknown>>;
  return askText(
    render(input),
    ["cardId", "placeId", "roomId", "targetId", ...LEADS_TO].flatMap((field): AskTarget[] => {
      const id = values[field];
      const leads = LEADS_TO.includes(field);
      const room = leads || field === "roomId" || (field === "targetId" && values["targetKind"] === "room");
      return typeof id !== "string" || id === ""
        ? []
        : [
            {
              id,
              shown: showValue(id),
              is: room ? "room" : "card",
              leads,
              render: (instead) => render({ ...input, [field]: instead }),
            },
          ];
    }),
  );
}

/** The shortest key of `askBinding`: 256 bits. */
export const ASK_BINDING_KEY_BYTES = 32;

/**
 * K-1714: what binds an approval to one call: an HMAC-SHA-256 of the Ask text and the canonical input, in hex. The key
 * comes from the Worker, so a stored binding never lets anyone guess a low-entropy secret of the input offline.
 */
export async function askBinding(
  key: Uint8Array<ArrayBuffer>,
  text: string,
  input: unknown,
): Promise<string> {
  if (key.byteLength < ASK_BINDING_KEY_BYTES)
    throw new Error(`An Ask binding key has at least ${ASK_BINDING_KEY_BYTES} bytes.`);
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const message = new TextEncoder().encode(`${text}\n${canonicalJson(input)}`);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, message));
  return [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether a request that is used up did something, by `RequestView.ran`: its command can also wait, or have failed to
 * start. `unsure`: nobody knows.
 */
export const wentAhead = (ran: string | undefined): boolean =>
  !["waits", "unused", "refused", "unsure"].includes(ran ?? "");

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What `ask.read` says of a request that ended because something that it decides on changed: the caller sends the same
 * call again. `askId`: the request that already took its place.
 */
export function askResubmits(data: unknown): { readonly askId: string | null } | null {
  if (!record(data) || data["state"] !== "expired" || !record(data["nextAction"])) return null;
  const { kind, askId } = data["nextAction"];
  return kind === "resubmit" ? { askId: typeof askId === "string" ? askId : null } : null;
}

/** A client may repeat only its own outstanding call. Older or incomplete replies are observational. */
export function approvalDecision(data: unknown, askId: string, op: string, now = Date.now()) {
  if (!record(data) || data["askId"] !== askId || data["op"] !== op) return "verify";
  if (data["state"] === "pending") return "pending";
  // The approval made the change. The same call again only reads what it made.
  if (data["state"] === "approved" && record(data["nextAction"]) && data["nextAction"]["kind"] === "done")
    return "done";
  if (data["job"] !== null || data["used"] !== false) return "verify";
  if (askResubmits(data)) return "resubmit";
  if (data["state"] === "denied" || data["state"] === "expired") return data["state"];
  return data["state"] === "approved" &&
    typeof data["expiresAt"] === "number" &&
    data["expiresAt"] > now &&
    record(data["answer"]) &&
    // A day approval of a page covers its waiting version as well.
    (data["answer"]["duration"] === "once" || data["answer"]["duration"] === "24h") &&
    record(data["nextAction"]) &&
    data["nextAction"]["kind"] === "retryExact"
    ? "retryExact"
    : "verify";
}

/** Whether a yes gives something that stays after the call. When nobody knows, the button must not promise less. */
export const givesAccess = (access: Access | null | undefined): boolean =>
  access !== "none" && access !== undefined;

/**
 * What to do with the link of a waiting request. Every text about one takes it from here. `caller`: who confirms with
 * their own passkey, where nothing else is missing. null: an approver answers.
 */
export const passOn = (link: string, caller: string | null) =>
  caller === null
    ? `Share ${link} with an approver.`
    : `Only ${caller} can open ${link} and confirm it there with a passkey.`;

/** Whether an approver can choose between a yes that lasts and one for once: of a new app that keeps something, or of a preview. */
export const canSayOnce = (request: {
  readonly op: string;
  readonly decision?: { readonly access: unknown } | undefined;
}): boolean =>
  request.op === "deploy.preview_ensure" ||
  (request.op === "deploy.ensure_card" && request.decision?.access === "forever");
