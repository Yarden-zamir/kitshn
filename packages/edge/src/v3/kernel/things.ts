// The rows of a request (`AskThing`), and what stands open above its buttons. What gives somebody else power, what
// nobody can take back and what lets somebody act as a machine never goes into a row. Lines that say the same about
// several things become one (`SameLine`).
import {
  line,
  said,
  type AskLine,
  type AskThing,
  type Said,
  type SameLine,
  type ThingKind,
} from "@kitshn/core";

const joinWith = (word: string, all: readonly string[]) =>
  all.length < 2 ? all.join() : `${all.slice(0, -1).join(", ")} ${word} ${all.at(-1)}`;
export const listed = (all: readonly string[]) => joinWith("and", all);
const either = (all: readonly string[]) => joinWith("or", all);
/** A name of the caller in a sentence of kitshn. */
export const quoted = (name: string) => JSON.stringify(name);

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
export const about = (thing: AskThing, lines: readonly AskLine[]): AskLine[] =>
  lines.map((each) => ({
    ...each,
    thing,
    row: each.text,
    text: `${calledIn(thing)} · ${each.text}`,
  }));

const same = (kind: "differs" | "final", how: SameLine): AskLine => ({
  ...line[kind](how.says(how.names, how.does ?? [])),
  same: how,
});

/** It runs on a machine itself. `it`: how a sentence calls it. `who`: whoever set it up, and could change what runs. */
export const fullAccess = (id: string, it: string, machine: Said, who: string): AskLine =>
  same("final", {
    key: `machine:${id}`,
    names: [it],
    says: (names) =>
      `${listed(names)} can do everything on ${machine.text} that the user of kitshn there can. ${who} could copy the key of ${machine.text} and act as ${machine.text} until an owner connects it again.`,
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
/** Whoever changes a key decides over what uses it. `does`: `where the data of "contact" goes`. */
export const keyPower = (id: string, key: string, store: Said, does: string): AskLine =>
  same("differs", {
    key: `key:${id}`,
    names: [said`${key}`.text],
    does: [does],
    says: (names, all) =>
      `Whoever can change ${either(names)} in ${store.text} decides ${listed(all)}, and nobody is asked again.`,
  });
/** `does`: `give it another address`. */
export const controlPower = (id: string, card: Said, does: string): AskLine =>
  same("differs", {
    key: `control:${id}`,
    names: [],
    does: [does],
    says: (_names, all) => `Whoever controls ${card.text} can ${listed(all)}, and nobody is asked again.`,
  });
/** The code of a push or a tag is the code that somebody pushed. */
export const codePower = (id: string, it: string, repository: Said): AskLine =>
  same("differs", {
    key: `code:${id}`,
    names: [it],
    says: (names) =>
      `Whoever can push to ${repository.text} writes the code of ${listed(names).replace(/^All/, "all")}. If an owner links ${repository.text} to another repository, the code of that one runs.`,
  });
export const joinsLater = (id: string, room: Said, code: boolean): AskLine =>
  same("differs", {
    key: `joins:${id}:${code}`,
    names: [],
    says: () =>
      `A card that joins ${room.text} later counts too${code ? ", with the code of its repository" : ""}.`,
  });
/** `it`: how a sentence calls what gets them. */
export const getsKeys = (id: string, it: string, store: Said, now: string): AskLine =>
  same("differs", {
    key: `keys:${id}`,
    names: [it],
    says: (names) =>
      `${listed(names)} ${names.length > 1 ? "get" : "gets"} every key of ${store.text}, also a new one, with what it holds then. Now: ${now}`,
  });
export const opensLater = line.differs(
  "Who may open and use the app can change later, also to everybody on the internet.",
);
/** Once for all that runs by itself. The page says it above the rows. */
export const onApprovals = (who: string) =>
  line.detail(`What runs by itself works on your approvals, as ${said`${who}`.text}. Nobody is asked again.`);
