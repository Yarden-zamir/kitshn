// What a request says about a command, and what its approval covers. Both come from here, so an input that the page
// leaves out cannot be approved: `commandPage` takes every input of the call apart, and a new one fails to compile.
import {
  spanText,
  WAIT_TIMEOUT_MS,
  addressText,
  canonicalJson,
  httpActionKeyRefs,
  capabilityConfig,
  type AskNames,
  type CardId,
  type ExecOpInput,
  type RequestView,
} from "@kitshn/core";
import {
  HTTP_ACTION_TIMEOUT_MS,
  type ActionNotify,
  type HttpAction,
} from "../../../../kitshn/src/v3/recipe.ts";
import * as store from "../db/store.ts";
import { PREVIEW_PREFIX } from "../plugins/stores.ts";
import { operationReference } from "./operation-references.ts";
import { digest } from "../identity/session.ts";

type Shown = NonNullable<RequestView["command"]>;
type Facts = Shown["facts"][number][];
/** `covers`: what the approval rests on and not everybody may read, as a digest. It never reaches a page. */
export interface ShownCommand extends Shown {
  readonly covers: Covered & { readonly digest: string };
}

/** What an approval covers beside the page: the names of the keys, the version of the app, and all of its Action. */
interface Covered {
  readonly stores: readonly string[];
  readonly app: string | null;
  readonly action: string | null;
}
/** The keys that a process gets. A value for previews is no key of its own. */
const keysOf = (sql: SqlStorage, id: CardId) =>
  [...store.valueKeys(sql, id)].filter((key) => !key.startsWith(PREVIEW_PREFIX)).sort();
/** The version of the app that a deploy of kitshn put there, or null: kitshn does not know what runs. */
const versionOf = (sql: SqlStorage, app: string | null) => {
  const card = app === null ? null : store.getCard(sql, app as CardId);
  return (card && capabilityConfig(card, "workload")?.["deploy"]) ?? null;
};
/** The definition of the Action, of which the page does not show each part, such as the body of a call. */
const definitionOf = (sql: SqlStorage, { app, action }: Covered) => {
  const card = app === null || action === null ? null : store.getCard(sql, app as CardId);
  const actions = card && capabilityConfig(card, "actions");
  return actions?.[action!] ?? null;
};
const digestOf = (sql: SqlStorage, covered: Covered) =>
  digest(
    canonicalJson([
      covered.stores.map((id) => [id, keysOf(sql, id as CardId)]),
      versionOf(sql, covered.app),
      definitionOf(sql, covered),
    ]),
  );

/** For a page whose call holds all that counts. */
export const coversNothing = (sql: SqlStorage): ShownCommand["covers"] => {
  const covered = { stores: [], app: null, action: null };
  return { ...covered, digest: digestOf(sql, covered) };
};

/** Whether the command of a used request is still the one that everybody approved. */
export function stillCovered(sql: SqlStorage, request: string): boolean {
  const covers = operationReference(sql, request)?.review.spec.command?.covers;
  return covers === undefined || digestOf(sql, covers) === covers.digest;
}

/** Where the machine runs it, as kitshn knows it before the start. */
export interface CommandPlace {
  readonly machine: CardId;
  /** The word of the command that is a whole script, and its file name on the machine. */
  readonly script?: { readonly at: number; readonly name: string } | undefined;
  /** The user of the daemon, or null when the machine never said it. */
  readonly user: string | null;
  readonly service?: string | null;
  /** The folder, or null: `home` says which one that is. */
  readonly folder: string | null;
  readonly home: string;
  /** Whether it also gets the variables of the app that it runs in. */
  readonly inherits?: boolean;
  /** The app that it belongs to: another version of it is another command. */
  readonly app: CardId | null;
  /** The Action, by its name in the definition and its title. */
  readonly action?: { readonly name: string; readonly title: string } | undefined;
  /** The time limit in the definition of an Action. */
  readonly limit?: number | undefined;
  /** Whom kitshn tells at the end: the call, or the definition of an Action. */
  readonly notify: ActionNotify;
}

const tells = (notify: ActionNotify) =>
  `kitshn tells the one who asked${notify === "always" ? "" : ", but only of a failure"}`;

type Call = Omit<ExecOpInput<"exec.run">, "cardId" | "argv" | "script" | "env">;
export function commandPage(
  sql: SqlStorage,
  argv: readonly string[],
  variables: readonly string[],
  // Every option of a call. `key` belongs to the one Session, whose Pass holds it.
  {
    cwd: _folder,
    secrets,
    stdin,
    wait,
    timeoutMs,
    detach,
    notify: _tells,
    key: _session,
    stdinByDefault: _offered,
    input: exact,
    allowKeys = [],
    ...none
  }: Call,
  at: CommandPlace,
): (names: AskNames) => ShownCommand {
  none satisfies Record<string, never>;
  const limits = [at.limit, wait === true ? (timeoutMs ?? WAIT_TIMEOUT_MS) : undefined];
  const limit = Math.min(...limits.filter((ms) => ms !== undefined));
  const covered = { stores: secrets, app: at.app, action: at.action?.name ?? null };
  return (names) => {
    const facts: Facts = [];
    const add = (label: string, value: string | null | undefined | false) => {
      if (value) facts.push({ label, value });
    };
    add("Action", at.action?.title);
    add("Machine", names.card(at.machine).text);
    add("As the user", at.user ?? "the one that kitshn runs as there");
    add("Service", at.service);
    add("Variables", at.inherits && "also those of the running app");
    add("Folder", at.folder ?? at.home);
    const keys = secrets.map((id) => ({ id, keys: keysOf(sql, id) }));
    for (const { id, keys: held } of keys) {
      const seen = held.every((name) => names.held(id, name, "app") !== undefined);
      add(
        `Every key of ${names.card(id).text}`,
        held.length === 0
          ? "none now"
          : seen
            ? `${held.join(", ")} (not shown: what they hold when it runs counts)`
            : `${held.length}, whose names not everybody here may see`,
      );
    }
    add("Takes keys that change how programs start", allowKeys.join(", "));
    // A command names its programs and scripts, and each of them can change without the command.
    add(
      "What it runs",
      at.inherits && versionOf(sql, at.app)
        ? "programs and scripts as this version of the app holds them"
        : at.script
          ? "this script, and the programs in it as they are at that moment"
          : "programs and scripts as they are at that moment",
    );
    add("Stops after", Number.isFinite(limit) && spanText(limit).text);
    add("Goes on", detach === true && "when the one who asked is gone");
    add(
      "Starts",
      detach === true &&
        (stdin || variables.length > 0
          ? "when the one who asked sends it again"
          : "as soon as everybody approved, or up to an hour later if the machine is offline"),
    );
    add("Output", wait === true && "goes to the one who asked");
    add("When it ends", at.notify !== "never" && tells(at.notify));
    // Whoever approves may know that this command needs some.
    if (!stdin) facts.push({ label: "Input", value: "none" });
    return {
      argv: [...argv],
      ...(at.script === undefined ? {} : { script: { at: at.script.at, name: at.script.name } }),
      facts,
      variables: [...variables],
      input: exact ?? (stdin ? "typed" : "none"),
      covers: { ...covered, digest: digestOf(sql, covered) },
    };
  };
}

/** The page of an `http` Action. No machine takes part: kitshn makes the call. */
export function httpPage(
  sql: SqlStorage,
  app: CardId,
  name: string,
  action: HttpAction,
  notify: ActionNotify,
): () => ShownCommand {
  const covered = { stores: [], app, action: name };
  return () => {
    const facts: Facts = [
      { label: "Action", value: action.title },
      { label: "Who calls", value: "kitshn itself, not a machine" },
    ];
    const add = (label: string, values: readonly string[]) => {
      if (values.length > 0) facts.push({ label, value: values.join(", ") });
    };
    const headers = Object.keys(action.headers ?? {}).sort();
    add("Headers", headers.length > 0 ? [headers.join(", ") + " (their values are not shown)"] : []);
    add(
      "Sends the keys",
      httpActionKeyRefs(action).map(({ key }) => key),
    );
    if (action.body !== undefined)
      facts.push({
        label: "Sends a text",
        value: `a template of ${action.body.length} characters, not shown`,
      });
    facts.push({ label: "Stops after", value: spanText(action.timeoutMs ?? HTTP_ACTION_TIMEOUT_MS).text });
    add("When it ends", notify === "never" ? [] : [tells(notify)]);
    return {
      argv: [action.method ?? "GET", addressText(action.url).text],
      http: true,
      facts,
      variables: [],
      input: "none",
      covers: { ...covered, digest: digestOf(sql, covered) },
    };
  };
}

/** The page of a query that the caller wrote. */
export function queryPage(
  sql: SqlStorage,
  { text, values }: { readonly text: string; readonly values: Shown["facts"] },
): () => ShownCommand {
  return () => ({
    argv: [text],
    query: true,
    facts: values,
    variables: [],
    input: "none",
    covers: coversNothing(sql),
  });
}
