// What a request says about a command, and what its approval covers. Both come from here, so an input that the page
// leaves out cannot be approved: `parts` takes every input of the call apart, and a new one fails to compile.
import {
  spanText,
  WAIT_TIMEOUT_MS,
  type AskNames,
  type CardId,
  type ExecOpInput,
  type RequestView,
} from "@kitshn/core";
import type { ActionNotify } from "../../../../kitshn/src/v3/recipe.ts";
import * as store from "../db/store.ts";
import { digest } from "../identity/session.ts";

type Shown = NonNullable<RequestView["command"]>;
type Facts = Shown["facts"][number][];
/** `covers`: what the approval rests on and not everybody may read, as a digest. It never reaches a page. */
export interface ShownCommand extends Shown {
  readonly covers: string;
}

/** Where the machine runs it, as kitshn knows it before the start. */
export interface CommandPlace {
  readonly machine: CardId;
  /** The user of the daemon, or null when the machine never said it. */
  readonly user: string | null;
  readonly service?: string | null;
  /** The folder, or null: `home` says which one that is. */
  readonly folder: string | null;
  readonly home: string;
  /** The version of the app that a deploy of kitshn put there, or null: kitshn does not know what runs. */
  readonly version: string | null;
  /** The time limit in the definition of an Action. */
  readonly limit?: number | undefined;
  /** Whom kitshn tells at the end: the call, or the definition of an Action. */
  readonly notify: ActionNotify;
}

/** Starts a script that the command only names, so what it does can change without the command. */
const SCRIPTS = /^(npm|pnpm|yarn|bun|make|just|task|npx|bunx)$/;

type Call = Omit<ExecOpInput<"exec.run">, "cardId" | "argv" | "env">;
export function commandPage(
  sql: SqlStorage,
  argv: readonly string[],
  variables: readonly string[],
  // Every option of a call. `key` belongs to the one Session, whose Pass holds it.
  { cwd: _folder, secrets, stdin, wait, timeoutMs, detach, notify: _tells, key: _session, ...none }: Call,
  at: CommandPlace,
): (names: AskNames) => ShownCommand {
  none satisfies Record<string, never>;
  const limits = [at.limit, wait === true ? (timeoutMs ?? WAIT_TIMEOUT_MS) : undefined];
  const limit = Math.min(...limits.filter((ms) => ms !== undefined));
  return (names) => {
    const facts: Facts = [{ label: "Machine", value: names.card(at.machine).text }];
    const add = (label: string, value: string | null | undefined | false) => {
      if (value) facts.push({ label, value });
    };
    add("As the user", at.user ?? "the one that kitshn runs as there");
    add("Service", at.service);
    add("Folder", at.folder ?? at.home);
    const keys = secrets.map((id) => ({ id, keys: [...store.valueKeys(sql, id)].sort() }));
    for (const { id, keys: held } of keys) {
      const seen = held.every((name) => names.held(id, name, "app") !== undefined);
      add(
        `Every key of ${names.card(id).text}`,
        held.length === 0
          ? "none now"
          : seen
            ? `${held.join(", ")} (values not shown)`
            : `${held.length}, whose names not everybody here may see`,
      );
    }
    if (SCRIPTS.test(argv[0] ?? ""))
      add(
        "Script",
        at.version ? "It runs what this version of the app holds." : "It runs whatever the script is then.",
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
    add(
      "When it ends",
      at.notify !== "never" &&
        `kitshn tells the one who asked${at.notify === "always" ? "" : ", but only of a failure"}`,
    );
    return {
      argv: [...argv],
      facts,
      variables: [...variables],
      input: stdin ? "typed" : "none",
      covers: digest(JSON.stringify([keys, at.version])),
    };
  };
}
