// Where each input of an op stands on the page of its request. Every op that can ask says it in `shows`, next to its
// `ask` text: on the first screen (`decides`), in Details (`details`), or nowhere, with the reason (`leftOut`). The
// Worker makes the lines when it makes the request (`inputLines`), so a refused call never gets that far.
//
// Two rules hold by type. An op that leaves out one of its inputs does not compile (`Shows`). And text of the caller
// reaches a line only through `said`, which escapes it, after words of kitshn: it cannot pose as one of them.
import { nextPlainTime, scheduleWords } from "./schedule-words.ts";
import type { ActiveConfig } from "./active-site.ts";
import {
  HIDDEN,
  line,
  saysValue,
  showValue,
  type AskLine,
  type ThingFacts,
  type AskTemplate,
  type LineKind,
} from "./ask.ts";
import { storageText } from "./size.ts";
import type { MachineName, StartChange } from "./stranger-starts.ts";

/** Text that is safe to show: words of kitshn around values that `said` escaped. Only `said` makes one. */
export class Said {
  readonly text: string;
  /** The entries of the list that the text ends with. */
  readonly items: readonly string[] | undefined;
  private constructor(text: string, items?: readonly string[]) {
    this.text = text;
    this.items = items;
  }
  static of(words: readonly string[], values: readonly Sayable[]): Said {
    const last = values.at(-1);
    return new Said(
      words.map((word, at) => word + (at < values.length ? show(values[at]!) : "")).join(""),
      Array.isArray(last) && words.at(-1) === "" ? last.map(show) : undefined,
    );
  }
}
type Word = string | number;
type Sayable = Word | Said | readonly (Word | Said)[];
const show = (value: Sayable): string =>
  value instanceof Said
    ? value.text
    : Array.isArray(value)
      ? value.length === 0
        ? showValue(null)
        : value.map(show).join(", ")
      : showValue(value);

/** Words of kitshn with values of the caller: said`Port ${port}`. A list shows with commas. */
export const said = (words: TemplateStringsArray, ...values: readonly Sayable[]) => Said.of(words, values);
/** A command as a shell takes it. It goes last in a line, because its words may be any words. */
export const command = (argv: readonly string[]): Said =>
  argv.map((word) => said`${word}`).reduce((before, word) => said`${before} ${word}`);

/** Stands for a Member whom not everybody who reads this may see. A real name of several words has quotes around it. */
export const UNSEEN = Said.of(["somebody whom you do not see"], []);
export const OTHERS = Said.of(["people whom you do not see"], []);
/** The names that everybody may read, and `OTHERS` at the end for all others, which does not tell how many they are. */
export const withoutUnseen = (names: readonly Said[]): readonly Said[] => {
  const seen = names.filter(({ text }) => text !== UNSEEN.text);
  return seen.length === names.length ? names : [...seen, OTHERS];
};
/** Words of kitshn that start a sentence, for the middle of one. */
export const lower = ({ text }: Said): Said => word(text.charAt(0).toLowerCase() + text.slice(1));
/** Parts of one line with `between` in between, where a comma would not tell them apart. */
export const joined = (parts: readonly Said[], between: string): Said =>
  parts.reduce((all, part) => said`${all}${word(between)}${part}`);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A time for people. Whoever approves can live in another time zone, so it says which one it is. */
export function utcTime(at: number): string {
  const [date, time] = new Date(at).toISOString().split("T") as [string, string];
  const [year, month, day] = date.split("-") as [string, string, string];
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${time.slice(0, 8)} UTC`;
}
const word = (text: string) => Said.of([text], []);
/** The same call gives the same request, so a line names a time and never how long ago it was. */
export const timeText = (at: number): Said =>
  Number.isFinite(new Date(at).getTime()) ? word(utcTime(at)) : said`${at}`;
/** Words for a cron that has plain ones. Any other is text of the caller. */
export const cronText = (cron: string): Said =>
  nextPlainTime(cron, 0) === null ? said`on the schedule ${cron} (UTC)` : word(scheduleWords(cron));
export const sizeText = (bytes: number): Said => word(storageText(bytes));
export function spanText(ms: number): Said {
  const [size, unit] = (
    [
      [86_400_000, "day"],
      [3_600_000, "hour"],
      [60_000, "minute"],
      [1000, "second"],
    ] as const
  ).find(([each]) => ms >= each && ms % each === 0) ?? [1, "millisecond"];
  return word(`${ms / size} ${unit}${ms === size ? "" : "s"}`);
}
/** The time in a release tag (`20261221100000-abc1234`, for a Site also with milliseconds), or null. */
export function releaseTime(tag: string): number | null {
  const at = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d{3})?-/.exec(tag);
  const time = at && Date.UTC(+at[1]!, +at[2]! - 1, +at[3]!, +at[4]!, +at[5]!, +at[6]!, +(at[7] ?? 0));
  return time !== null && Number.isFinite(time) ? time : null;
}
/** That time, or the tag itself when it holds none. */
export function releaseText(tag: string): Said {
  const time = releaseTime(tag);
  return time === null ? said`${tag}` : said`${timeText(time)} (${tag})`;
}

/**
 * An address, or a path of an app, without what can be a secret in it: a name, a password, and each value of its query.
 * A part of the query without a name is a value too.
 */
export function addressText(text: string): Said {
  const path = /^\/(?!\/)/.test(text);
  const base = path ? "https://path.invalid" : undefined;
  const url = URL.canParse(text, base) ? new URL(text, base) : null;
  if (url === null || !/^https?:$/.test(url.protocol)) return word(`${HIDDEN}, because it is no web address`);
  const user = url.username === "" && url.password === "" ? word("") : word(`${HIDDEN}@`);
  const before = path ? word("") : said`${word(`${url.protocol}//`)}${user}`;
  const query = url.search
    .slice(1)
    .split("&")
    .filter((part) => part !== "")
    .map((part, at) => {
      const end = part.indexOf("=");
      const name = end < 0 ? word("") : said`${part.slice(0, end)}${word("=")}`;
      return said`${word(at === 0 ? "?" : "&")}${name}${word(HIDDEN)}`;
    })
    .reduce((all, part) => said`${all}${part}`, word(""));
  const where = `${path ? "" : url.host}${path || url.pathname !== "/" || query.text !== "" ? url.pathname : ""}`;
  return said`${before}${where}${query}${word(url.hash === "" ? "" : `#${HIDDEN}`)}`;
}

/** What only the Worker can tell. A name that the approver may not see comes back as the id. */
export interface AskNames {
  card(id: string): Said;
  room(id: string): Said;
  member(id: string): Said;
  /** Whom a write of this call records as its author, or null for a caller who did not sign in. */
  author(): string | null;
  /** The id of whoever sends the call. A hook works with their access from then on. */
  caller(): string;
  /** The Actions of the card as kitshn stores them after the call: each with the one whose access its own runs use. */
  storedActions<A extends object>(
    cardId: string,
    actions: Readonly<Record<string, A>>,
  ): Readonly<Record<string, A>>;
  /** Why the card cannot show this icon now, or null. */
  icon(cardId: string, icon: string): string | null;
  /** The Active Site features of the card as kitshn stores them. */
  features(cardId: string): ActiveConfig;
  /** The machine that the card is on, or null. */
  machineOf(cardId: string): Said | null;
  /** Whether a machine gets the logins of its visitors: it runs there, and not only for the local network. */
  onMachine(cardId: string): boolean;
  /** Whether people who did not sign in may open the card. */
  open(id: string): boolean;
  /** Whether anybody on the internet may use the card, also after a sign-in that everybody can make. */
  uses(id: string): boolean;
  /**
   * What strangers can start with an upload after a change and not before, one sentence for each. `change`: a
   * `StartChange` as JSON, because a request keeps what its lines asked for.
   */
  starts(change: string): readonly Said[];
  /** What an entry of `runOn` names. */
  readonly machine: MachineName;
  /** The config of a capability of a card, or null. For what the call changes about it. */
  config(cardId: string, capability: string): Readonly<Record<string, unknown>> | null;
  /** The addresses that a deploy keeps when the call names none. */
  hostnames(cardId: string): readonly string[];
  /** The addresses that the card holds outside of this capability. */
  hostnamesElsewhere(cardId: string, capability: string): readonly string[];
  /** The machines where a push to the repository of the card starts a command or a function. */
  builds(cardId: string): readonly Said[];
  /**
   * The settings of a repository (`owner/name` in lower case, or "" for the one that the card names), and the other cards
   * that have them. `settings`: null for one that no card names. `hidden`: how many of these cards not all readers see.
   */
  repository(
    cardId: string,
    repo: string,
  ): {
    readonly settings: Readonly<Record<string, unknown>> | null;
    readonly also: readonly Said[];
    readonly hidden: number;
  };
  /** Whether the card is the preview of a pull request, which gets less than the app itself. */
  preview(cardId: string): boolean;
  /** The release that a rollback starts when the call names none, or null when kitshn cannot tell. */
  previousRelease(cardId: string): string | null;
  /**
   * What the card holds under this name: a secret or a plain value. undefined: not everybody who reads the request may
   * know.
   */
  held(cardId: string, key: string, use: "app" | "previews"): "secret" | "value" | null | undefined;
  /** When the version that runs now came, or null when kitshn does not know. */
  versionAt(cardId: string): number | null;
  /** The branch whose workflow builds the app again, or null for the default branch. */
  branch(cardId: string): string | null;
  /** Whether kitshn keeps a backup of the card. */
  backedUp(cardId: string): boolean;
  /** When that one was set. null: there is none, nobody knows when, or not everybody may know. */
  setAt(cardId: string, key: string, use: "app" | "previews"): number | null;
  /** When a backup run started, or null when kitshn keeps no such run. */
  backupTime(cardId: string, runId: string): number | null;
}

/** `label`: the words of kitshn in front of a value. `items`: the entries, when it is a list. */
export interface InputLine extends AskLine {
  readonly label?: string;
  readonly items?: readonly string[];
  /** It gives somebody else power or takes something away, so no row holds it. */
  readonly open?: true;
  /** It is new and gives somebody a right. It stands open too, unless its entry has a row of its own. */
  readonly rights?: true;
  /** The entry of a set that it is about, such as `Hook contact`. */
  readonly entry?: string;
  /** That entry is a new one, so nothing about it changes. */
  readonly fresh?: true;
  /** The input that it is about. */
  readonly of?: string;
  /** The call leaves this input out, so the app keeps what it has. The line does not say what that is. */
  readonly keeps?: true;
  /** The line compares the call with the card already, which is what is in force now. */
  readonly compared?: "same" | "change";
}
type Lines = readonly InputLine[];
/** `lines` uses the method syntax, so a place for a wide value takes a narrow one. */
interface Shown<V, I> {
  readonly at: "decides" | "details";
  lines(value: V, input: I, names: AskNames): Lines;
  /** The placeholder of `ask` that says this input, when it has another name. */
  readonly as?: string;
  /** The row that holds its lines on a page with rows. */
  thing?(value: V, input: I, names: AskNames): ThingFacts | null;
}
/** `place`, for what only a yes that lasts gives. Its lines go once somebody approved for once. */
export const lasting = <V, I>(place: Shown<V, I>): Shown<V, I> => ({
  ...place,
  lines: (value, input, names) =>
    place.lines(value, input, names).map((each) => ({ ...each, forGood: true })),
});
/** The place of one input. */
export type Place<V = never, I = never> =
  | Shown<V, I>
  /** The card or Room that the request is about, which the page names. */
  | { readonly at: "target" }
  | { readonly at: "out"; readonly why: string };

type KeysOf<I> = I extends unknown ? keyof I & string : never;
type FieldOf<I, K extends string> = I extends unknown ? (K extends keyof I ? I[K] : undefined) : never;
/** A place for every input of an op, of each of its forms. The order here is the order on the page. */
export type Shows<I> = { readonly [K in KeysOf<I>]-?: Place<FieldOf<I, K>, I> };
/** The `shows` of any op. */
export type AnyShows = Readonly<Record<string, Place>>;

export const TARGET = { at: "target" } as const satisfies Place;
export const leftOut = (why: string) => ({ at: "out", why }) as const satisfies Place;
export const PLUMBING = leftOut("It only connects this call to its answer.");
export const VERSION = leftOut("It only stops the call when the value changed in the meantime.");
export const MASKS = leftOut("It names the variables whose values kitshn hides in the output.");

/** A value that shows as it is. Anything else needs words of its own, so no JSON and no switch reaches the page. */
type Plain = string | number | null | undefined | readonly (string | number)[];
type Show<V, I> = {
  of(value: V, input: I, names: AskNames): Said | readonly Said[] | null;
}["of"];
const plain = (value: Plain): Said | null =>
  value === undefined ? null : value === null || value === "" ? word(showValue(value)) : said`${value}`;

/** `label`: the words of kitshn in front, which say the same in every version of an app (`versionChanges`). */
const inputLine = (kind: LineKind, before: string, { text, items }: Said): InputLine => {
  const whole = before + text;
  const list = items?.length === 0 ? showValue(null) : items?.join(", ");
  const label = list === undefined ? before : whole.slice(0, whole.length - list.length);
  return { text: whole, kind, ...(label === "" ? {} : { label }), ...(items ? { items } : {}) };
};
const listOf = (shown: Said | readonly Said[] | null) =>
  shown === null ? [] : shown instanceof Said ? [shown] : shown;
function placed(at: "decides" | "details") {
  const kind: LineKind = at === "decides" ? "decides" : "detail";
  /** `Label: value`. The label is kitshn's, so a value never stands alone. */
  function field(label: string): Shown<Plain, unknown>;
  function field<V, I>(label: string, show: Show<V, I>): Shown<V, I>;
  function field(label: string, show: Show<never, never> = plain as Show<never, never>): Shown<never, never> {
    return {
      at,
      lines: (value: never, input: never, names) =>
        listOf(show(value, input, names)).map((each) => inputLine(kind, `${label}: `, each)),
    };
  }
  return Object.assign(field, {
    /** Whole lines, for what a value means. Start them with words of kitshn. */
    line: <V, I>(show: Show<V, I>): Shown<V, I> => ({
      at,
      lines: (value, input, names) =>
        listOf(show(value, input, names)).map((each) => inputLine(kind, "", each)),
    }),
    /** A switch in words. Off says nothing unless `off` has words for it. */
    when: (on: string, off?: string): Shown<boolean | undefined, unknown> => ({
      at,
      lines: (value) => (value === true ? [{ text: on, kind }] : off ? [{ text: off, kind }] : []),
    }),
    /** Free names, such as variables: the names show and the values do not. */
    names: (label: string): Shown<Readonly<Record<string, unknown>> | null | undefined, unknown> => ({
      at,
      lines: (value) => namesOf(label, value).map((each) => inputLine(kind, "", each)),
    }),
    /** The same, for a call that leaves the app without any when it names none. */
    allNames: (label: string): Shown<Readonly<Record<string, unknown>> | undefined, unknown> => ({
      at,
      lines: (value) => namesOf(label, value ?? {}).map((each) => inputLine(kind, "", each)),
    }),
    /** The same for JSON of the caller, with the names at every depth. */
    fields: (label: string): Shown<unknown, unknown> => ({
      at,
      lines: (value) => fieldsOf(label, value).map(({ text }) => ({ text, kind })),
    }),
    /** The content of a file: its size, and that it does not show. */
    content: (label: string): Shown<string | undefined, unknown> => ({
      at,
      lines: (value) =>
        value === undefined
          ? []
          : [
              inputLine(
                kind,
                `${label} (kitshn does not show its content): `,
                sizeText(new TextEncoder().encode(value).length),
              ),
            ],
    }),
  });
}
/** On the first screen: it never folds, and Approve waits until it was read. */
export const decides = placed("decides");
export const details = placed("details");
/** A secret: Details say that there is one. */
export const secret = (label: string): Shown<string | undefined, unknown> => ({
  at: "details",
  lines: (value) => (value === undefined ? [] : [{ text: `${label}: ${HIDDEN}`, kind: "detail" }]),
});
/** `place`, which the placeholder `{name}` of the `ask` text says. */
export const saidAs = <V, I>(name: string, place: Shown<V, I>): Shown<V, I> => ({ ...place, as: name });

/** `place`, also when the `ask` text says the input, because the line says more: the time of a release tag. */
export const always = <V, I>(place: Shown<V, I>): Shown<V, I> => ({ ...place, as: "" });

export const sorted = (names: Iterable<string>) => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
export const namesOf = (
  label: string,
  value: Readonly<Record<string, unknown>> | null | undefined,
): readonly Said[] =>
  value === undefined || value === null
    ? []
    : [said`${word(label)} (values hidden): ${sorted(Object.keys(value))}`];

/** The names at every depth of a JSON value: `user.name`, and `items[].id` for the entries of a list. */
function fieldPaths(value: unknown, path = ""): readonly string[] {
  if (Array.isArray(value)) return value.flatMap((each) => fieldPaths(each, `${path}[]`));
  if (typeof value !== "object" || value === null) return path === "" ? [] : [path];
  const entries = Object.entries(value);
  if (entries.length === 0) return path === "" ? [] : [path];
  return entries.flatMap(([name, each]) => fieldPaths(each, path === "" ? name : `${path}.${name}`));
}
/** What shows of JSON of the caller: its names, or that there is a value. */
export const hiddenText = (value: unknown): Said =>
  typeof value === "object" && value !== null ? said`${sorted(new Set(fieldPaths(value)))}` : word(HIDDEN);
export const fieldsOf = (label: string, value: unknown): readonly Said[] =>
  value === undefined
    ? []
    : [
        said`${word(label)}${word(typeof value === "object" && value !== null ? " (values hidden)" : "")}: ${hiddenText(value)}`,
      ];
/** Names and values, for a record whose contract says that its values are no secret. */
export const pairsOf = (label: string, value: Readonly<Record<string, Word>> | undefined): readonly Said[] =>
  sorted(Object.keys(value ?? {})).map((name) => said`${word(label)} ${name}: ${value![name]!}`);

/** The lines of an object inside the input, from its own `Shows`. Each starts with `of`, unless it is null. */
export const inside = <V extends object>(
  of: Said | null,
  shows: Shows<V>,
  value: V,
  names: AskNames,
): Lines =>
  linesOf(shows as AnyShows, value, names).map((each) =>
    of === null
      ? each
      : {
          ...each,
          text: `${of.text} · ${each.text}`,
          ...(each.label === undefined ? {} : { label: `${of.text} · ${each.label}` }),
        },
  );
/** A place that makes lines of both kinds, for an input whose parts have places of their own. */
export const parts = <V, I>(
  lines: { of(value: V, input: I, names: AskNames): Lines }["of"],
): Shown<V, I> => ({ at: "decides", lines });
/** A first-screen line, or a line of Details, in `parts`. */
export const deciding = (each: Said): InputLine => inputLine("decides", "", each);
export const detail = (each: Said): InputLine => inputLine("detail", "", each);

/** The lines of `place`, in a row of the page. */
export const asRow = <V, I>(
  place: Shown<V, I>,
  thing: { of(value: V, input: I, names: AskNames): ThingFacts | null }["of"],
): Shown<V, I> => ({ ...place, thing });
const inRow = (thing: ThingFacts | null, lines: Lines): Lines =>
  thing === null
    ? lines
    : lines.map((each) => ({
        thing,
        // The short line can say all of it, such as an address.
        ...(each.text.endsWith(`: ${thing.short}`) ? { row: "" } : {}),
        ...each,
      }));

function linesOf(
  shows: AnyShows,
  input: object,
  names: AskNames,
  saidAlready: (name: string, value: unknown) => boolean = () => false,
): Lines {
  const values = input as Readonly<Record<string, unknown>>;
  return [
    ...Object.entries(shows).flatMap(([key, place]) =>
      place.at === "target" || place.at === "out" || saidAlready(place.as ?? key, values[key])
        ? []
        : inRow(
            place.thing?.(values[key] as never, input as never, names) ?? null,
            place.lines(values[key] as never, input as never, names),
          ).map((each) => ({ ...each, of: key })),
    ),
    // The contract of an outside plugin, or of a newer machine, is not known here. Say so, and never the value.
    ...sorted(
      Object.keys(values).filter((key) => !Object.hasOwn(shows, key) && !saidAlready(key, values[key])),
    ).map((key) =>
      line.decides(said`kitshn does not know what this input does (its value is hidden): ${key}`.text),
    ),
  ];
}

/**
 * What the inputs of a call tell its approver. The `ask` text says some of them itself, unless a title of its own takes
 * the place of that text (`titled`): what decides never depends on the title.
 */
export function inputLines(
  contract: Contract,
  input: unknown,
  names: AskNames,
  titled: boolean,
): readonly InputLine[] {
  return labeledLines(contract, input, names, titled).map(
    ({ text, kind, thing, row, entry, fresh, open, rights, same, forGood }) => ({
      text,
      kind,
      ...(thing ? { thing } : {}),
      ...(row === undefined ? {} : { row }),
      ...(entry === undefined ? {} : { entry }),
      ...(fresh ? { fresh } : {}),
      ...(open ? { open } : {}),
      ...(rights ? { rights } : {}),
      ...(same ? { same } : {}),
      ...(forGood ? { forGood } : {}),
    }),
  );
}
/** The same lines with what `versionChanges` compares. */
export function labeledLines(
  { shows, ask }: Contract,
  input: unknown,
  names: AskNames,
  titled: boolean,
): Lines {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
  return linesOf(shows, input, names, (name, value) => !titled && !!ask && saysValue(ask, name, value));
}
interface Contract {
  readonly shows: AnyShows;
  readonly ask?: AskTemplate | undefined;
}

/** The card of the call, for a place whose own part of the contract does not name it. */
export const targetOf = (input: unknown): string => (input as { readonly cardId: string }).cardId;
/** Who may open an app comes from its Wires and not from the call, so a page says when that is everybody. */
const OPEN_APP = line.open("Anyone on the internet can open this app. Everyone may view it.");
export const openApp = (cardId: string, names: AskNames): Lines => (names.open(cardId) ? [OPEN_APP] : []);
/** `access/signed-in`: the command that this change first lets strangers start. It decides, so it never folds. */
export const newStarts = (change: StartChange, names: AskNames): Lines =>
  [...new Set(names.starts(JSON.stringify(change)).map(({ text }) => text))].map(line.open);
/** Where an app answers, and whether that is the open internet. */
export const addresses = parts(
  (hosts: string | readonly string[] | undefined, input: unknown, names): readonly AskLine[] => {
    const list = hosts === undefined ? [] : typeof hosts === "string" ? [hosts] : hosts;
    return [deciding(said`Address: ${list}`), ...(list.length > 0 ? openApp(targetOf(input), names) : [])];
  },
);
export const stopsAt = (hosts: readonly string[]): Lines =>
  hosts.length === 0 ? [] : [deciding(said`It stops answering at: ${hosts}`)];
const stopsAnswering = (cardId: string, names: AskNames): Lines => stopsAt(names.hostnames(cardId));
/** The same for a call that removes it. The time of the version makes a newer one ask again. */
export const REMOVES = parts((cardId: string, _input: unknown, names) => {
  const at = names.versionAt(cardId);
  return [
    ...(at === null ? [] : [deciding(said`Removes the version from ${timeText(at)}.`)]),
    ...stopsAnswering(cardId, names),
  ];
});
/** The same for a deploy that keeps the addresses of the app when it names none. */
export const keptAddresses = parts((hosts: readonly string[] | undefined, input: unknown, names) =>
  addresses.lines(hosts ?? names.hostnames(targetOf(input)), input, names),
);
