// The rows of a request (`AskThing`), and what stands open above its buttons. What gives somebody else power, what
// nobody can take back and what lets somebody act as a machine never goes into a row. Lines that say the same about
// several things become one (`SameLine`).
import {
  visibleText,
  joined,
  line,
  thingKey,
  said,
  type AskLine,
  type AskThing,
  type SharedFacts,
  type ThingFacts,
  type Said,
  type SameLine,
  type ThingKind,
} from "@kitshn/core";

/** Each value of JSON with its name: `key: lamp, colors.0: red`. */
export const valuesText = (value: object, path = ""): Said =>
  joined(
    Object.entries(value).map(([name, each]: [string, unknown]) => {
      const of = path === "" ? name : `${path}.${name}`;
      if (typeof each === "object" && each !== null && Object.keys(each).length > 0)
        return valuesText(each, of);
      const text = typeof each === "string" ? each : JSON.stringify(each);
      return said`${of}: ${text === "" ? said`empty` : text}`;
    }),
    ", ",
  );
const joinWith = (word: string, all: readonly string[]) =>
  all.length < 2 ? all.join() : `${all.slice(0, -1).join(", ")} ${word} ${all.at(-1)}`;
export const listed = (all: readonly string[]) => joinWith("and", all);
const either = (all: readonly string[]) => joinWith("or", all);
/** A name of the caller in a sentence of kitshn. */
export const quoted = (name: string) => visibleText(JSON.stringify(name));

const KIND_WORDS: Readonly<Record<ThingKind, string>> = {
  files: "Files",
  settings: "Settings",
  hook: "Hook",
  webhook: "Webhook",
  button: "Button",
  function: "Function",
  command: "Command",
  action: "Action",
};
/** One without a name of its own is called by its kind. */
const calledIn = ({ kind, name }: AskThing) =>
  name === KIND_WORDS[kind] ? name : `${KIND_WORDS[kind]} ${said`${name}`.text}`;
/** Lines in the row of `thing`. In a plain list, as the command line prints it, each one names what it is about. */
export const about = (thing: ThingFacts, lines: readonly AskLine[]): AskLine[] =>
  lines.map((each) => ({
    ...each,
    thing,
    row: each.row ?? each.text,
    text: `${calledIn(thing)} · ${each.text}`,
  }));

/** The same words in the middle of a sentence. */
const inside = (who: string) => who.replace(/^(All|Both|This)/, (first) => first.toLowerCase());
const same = (kind: "differs" | "final", how: SameLine): AskLine => ({
  ...line[kind](how.says(how.names, how.does ?? [], how.names.length > 1)),
  same: how,
});

/** It runs on a machine itself. `it`: how a sentence calls it. `who`: whoever set it up, and could change what runs. */
export const fullAccess = (id: string, it: string, machine: Said, who: string): AskLine =>
  same("final", {
    key: `machine:${id}`,
    ofRows: true,
    names: [it],
    says: (names) =>
      `${listed(names)} can do everything on ${machine.text}, and ${who} could copy its key. That works until an owner connects ${machine.text} again.`,
  });
/** `what`: `a run did`, or `a call sent`. */
export const staysDone = (...what: readonly string[]): AskLine =>
  same("final", {
    key: "stays",
    last: true,
    names: [],
    does: what,
    says: (_names, does) => `Nothing takes back what ${either(does)}.`,
  });
/**
 * Whoever changes a key decides over what uses it: where a hook sends its data, how it checks its visitors, or who can
 * call a webhook, also from the internet.
 */
export const keyPower = (
  id: string,
  key: string,
  store: Said,
  use: "sends" | "checks" | "calls" | "calls-open",
  name: string,
): AskLine =>
  same("differs", {
    key: `key:${id}`,
    names: [said`${key}`.text],
    does: [`${use} ${quoted(name)}`],
    says(names, all) {
      const of = (each: string) =>
        listed(all.flatMap((one) => (one.startsWith(`${each} `) ? [one.slice(each.length + 1)] : [])));
      const [hooks, checks, webhooks, open] = [of("sends"), of("checks"), of("calls"), of("calls-open")];
      const does = [
        ...(hooks ? [`where the data of ${hooks} goes`] : []),
        ...(checks ? [`how the visitors of ${checks} are checked`] : []),
        ...(webhooks ? [`who can call ${webhooks}`] : []),
        ...(open ? [`who on the internet can call ${open}`] : []),
      ];
      return `Whoever can change ${either(names)} in ${store.text} decides ${listed(does)}.`;
    },
  });
/** The lines of a script, with each character that nobody can see. */
export const scriptText = (text: string) => text.split("\n").map(visibleText).join("\n");
/** `does`: `give it another address`. */
export const controlPower = (id: string, card: Said, does: string): AskLine =>
  same("differs", {
    key: `control:${id}`,
    names: [],
    does: [does],
    says: (_names, all) => `Whoever controls ${card.text} can ${listed(all)}.`,
  });
/** The code of a push or a tag is the code that somebody pushed. */
export const codePower = (id: string, it: string, repository: Said): AskLine =>
  same("differs", {
    key: `code:${id}`,
    ofRows: true,
    names: [it],
    says: (names) =>
      `Whoever can push to ${repository.text} writes the code of ${inside(listed(names))}. So can another repository, if an owner links it.`,
  });
export const joinsLater = (id: string, room: Said, code: boolean): AskLine =>
  same("differs", {
    key: `joins:${id}:${code}`,
    names: [],
    says: () =>
      `A card that joins ${room.text} later counts too${code ? ", with the code of its repository" : ""}.`,
  });
/** `it`: how a sentence calls what gets them. */
export const getsKeys = (id: string, it: string, store: Said, now?: string): AskLine =>
  same("differs", {
    key: `keys:${id}`,
    ofRows: true,
    names: [it],
    says: (names, _does, many) =>
      `${listed(names)} ${many ? "get" : "gets"} every key of ${store.text}, also new ones.${now === undefined ? "" : ` Now: ${now}`}`,
  });
/** GitHub shows a commit to everybody who can see its repository, with the run and what it wrote last. */
export const logsShow = (it: string): AskLine =>
  same("differs", {
    key: "logs",
    ofRows: true,
    names: [it],
    says: (names) =>
      `Whoever sees the commit on GitHub reads the end of the log of ${inside(listed(names))}.`,
  });
/** Another place runs the code, with other keys. */
export const runsAtGitHub = (it: string, workflow: Said, repository: Said): AskLine =>
  same("differs", {
    key: `github:${repository.text}:${workflow.text}`,
    ofRows: true,
    names: [it],
    says: (names) =>
      `If no machine can run ${inside(listed(names))}, GitHub Actions runs the workflow ${workflow.text}, with the keys of ${repository.text}.`,
  });
export const readsAnswer = (name: string, answers: Said): AskLine =>
  same("differs", {
    key: `answer:${answers.text}`,
    ofRows: true,
    names: [quoted(name)],
    says: (names) =>
      `Everybody on the internet who sends ${listed(names)} reads the answer of ${answers.text}.`,
  });
export const opensLater = line.differs(
  "Who may use the app can change later, also to everybody on the internet.",
);
/** Once for all that runs by itself. The page says it above the rows. */
export const onApprovals = (who: string) =>
  line.detail(`What runs by itself works on your approvals, as ${said`${who}`.text}. Nobody is asked again.`);
/** Another machine of a group can join, without a word to those who approved. */
export const joinsGroup = (it: string, who: string): AskLine =>
  same("differs", {
    key: `group:${who}`,
    ofRows: true,
    names: [it],
    says: (names) =>
      `${listed(names)} can also run on another machine of the group, once ${who} holds that one alone.`,
  });
export const webhookPower = (it: string): AskLine =>
  same("differs", {
    key: "webhook",
    ofRows: true,
    names: [it],
    says: (names) =>
      `Whoever has the address and token of ${inside(listed(names))} can start it, as often as they like.`,
  });
/** The page of an app presses its own button. */
export const pagePresses = (name: string): AskLine =>
  same("differs", {
    key: "presses",
    ofRows: true,
    names: [quoted(name)],
    says: (names) => `Whoever deploys the app can also press ${inside(listed(names))} for such a visitor.`,
  });

/** A list of so many names reads slower than what is missing from it. */
const LONG_LIST = 5;
function shortly(names: readonly string[], rows: readonly string[]): readonly string[] {
  // A hook and a button can share a name. Then no word for all of them is sure.
  if (new Set(rows).size < rows.length) return names;
  const others = rows.filter((name) => !names.includes(name));
  if (names.length < 2 || !names.every((name) => rows.includes(name))) return names;
  if (others.length === 0) return [names.length === 2 ? "Both" : `All ${names.length}`];
  return names.length >= LONG_LIST && others.length <= 2
    ? [`${names.length} of the ${rows.length} (all but ${listed(others)})`]
    : names;
}

/**
 * Lines that say the same about several things become one that names all of them, where the first of them stood.
 * `rows`: the names of all that runs something, so it says "All" only when it is true for each of them.
 */
export function oneForAll(lines: readonly AskLine[], rows: readonly string[]): readonly AskLine[] {
  const groups = Map.groupBy(
    lines.filter(({ same }) => same),
    ({ same }) => same!.key,
  );
  const merged = lines.flatMap((each) => {
    if (!each.same) return [each];
    const group = groups.get(each.same.key)!;
    if (group[0] !== each) return [];
    const union = (of: (line: AskLine) => readonly string[] | undefined) => [
      ...new Set(group.flatMap((one) => of(one) ?? [])),
    ];
    const names = union(({ same }) => same!.names);
    // The last one can know more, such as which keys there are now.
    const text = group.at(-1)!.same!.says(
      each.same.ofRows ? shortly(names, rows) : names,
      union(({ same }) => same!.does),
      names.length > 1,
    );
    return [{ ...each, text }];
  });
  const last = (each: AskLine) => each.same?.last === true;
  return [...merged.filter((each) => !last(each)), ...merged.filter(last)];
}
/** What still fits on one screen as plain lines needs no rows. */
const PLAIN_LINES = 5;
/** The one value that all of them have. */
const shared = <T>(all: readonly (T | undefined)[]): T | undefined =>
  all.length > 0 && all.every((each) => each !== undefined && each === all[0]) ? all[0] : undefined;
/** The rows of a page, and what stands once above them. */
export function rowsOf(lines: readonly AskLine[]) {
  const all = new Map<string, ThingFacts>();
  for (const { thing } of lines)
    if (thing) all.set(thingKey(thing), { ...all.get(thingKey(thing)), ...thing });
  const alone = [...all.values()].every(({ group }) => group === "now");
  if (alone) for (const [key, { beside }] of all) if (beside) all.delete(key);
  const facts = [...all.values()];
  const simple =
    alone && (facts.length === 0 || lines.filter(({ kind }) => kind !== "detail").length <= PLAIN_LINES);
  if (simple) return { things: [], shared: null, at: new Map<string, number>() };
  const runs = facts.filter(({ group }) => group === "runs");
  const on = shared(runs.map((each) => each.on));
  // A new one, or one that starts again, has code that nobody read about, and its own mark says so.
  const known = runs.filter(
    ({ kind, news }) => kind === "function" && news !== "new" && news !== "starts again",
  );
  const code = known.length > 1 ? shared(known.map((each) => each.code)) : undefined;
  const things = facts.map(({ on: _on, brief, code: own, beside: _beside, ...thing }): AskThing => {
    const { news: mark, ...rest } = thing;
    const news = own !== undefined && own === code && mark === "new code" ? undefined : mark;
    return {
      ...rest,
      ...(on !== undefined && brief !== undefined && thing.group === "runs" ? { short: brief } : {}),
      ...(news === undefined ? {} : { news }),
    };
  });
  const both: SharedFacts = { ...(on === undefined ? {} : { on }), ...(code === undefined ? {} : { code }) };
  return {
    things,
    shared: Object.keys(both).length === 0 ? null : both,
    at: new Map([...all.keys()].map((key, index) => [key, index])),
  };
}
