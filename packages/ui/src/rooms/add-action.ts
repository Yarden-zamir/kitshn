import {
  capabilityConfig,
  isJsonObject,
  keyRefsOf,
  machinePlace,
  placeholdersOf,
  previewOf,
  urlProblem,
  workloadDriver,
  type BuiltinInput,
  type Card,
  type JsonObject,
} from "@kitshn/core/client";
import { withAction } from "../viewers/key-health.ts";

type Definition = NonNullable<BuiltinInput<"actions.configure">["actions"]>[string];

export interface ActionDraft {
  title: string;
  level: Definition["level"];
  kind: NonNullable<Definition["kind"]>;
  command: string;
  service: string;
  method: NonNullable<Definition["method"]>;
  url: string;
  body: string;
  scheduled: boolean;
  frequency: "hourly" | "daily" | "custom";
  time: string;
  cron: string;
}

export function newAction(card: Card, scheduled: boolean): ActionDraft {
  return {
    title: "",
    level: "control",
    kind: machinePlace(card) === null ? "http" : "command",
    command: "",
    service: "",
    method: "GET",
    url: "",
    body: "",
    scheduled: scheduled && previewOf(card) === null,
    frequency: "daily",
    time: "03:00",
    cron: "0 3 * * *",
  };
}

/** Keep the full title on the button. Use code points for names outside the Latin alphabet. */
function actionName(title: string): string {
  const words = title.toLowerCase().match(/[a-z0-9]+/g);
  const name = words?.join("_") ?? Array.from(title, (char) => char.codePointAt(0)).join("_");
  return (/^[a-z]/.test(name) ? name : `action_${name}`).slice(0, 40);
}

/** Start the program directly. Quotes group words into a single argument. There is no shell expansion. */
function commandArgs(command: string): string[] | { error: string } {
  const args: string[] = [];
  let quote = "";
  let word: string | null = null;
  for (const char of command) {
    if (quote !== "") {
      if (char === quote) quote = "";
      else word = (word ?? "") + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char.trim() !== "") word = (word ?? "") + char;
    else if (word !== null) {
      args.push(word);
      word = null;
    }
  }
  if (quote !== "") return { error: "Close the quote in the command." };
  if (word !== null) args.push(word);
  if (!args.length) return { error: "Enter a command." };
  if (args.includes("")) return { error: "Remove the empty argument." };
  if (args.length > 256 || args.some((arg) => arg.length > 4096))
    return { error: "Use up to 256 words of at most 4,096 characters each." };
  if (args.some((arg) => placeholdersOf(arg).length > 0))
    return { error: "Use fixed arguments here. Define parameters in a recipe." };
  return args;
}

function scheduleOf(draft: ActionDraft): string | { error: string } {
  if (draft.frequency === "hourly") return "0 * * * *";
  if (draft.frequency === "daily") {
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(draft.time))
      return { error: "Enter a UTC time from 00:00 to 23:59." };
    const [hour, minute] = draft.time.split(":").map(Number);
    return `${minute} ${hour} * * *`;
  }
  // As in the Active Site editor, leave the full cron parser and calendar checks to the Worker.
  const fields = draft.cron.trim().split(/\s+/);
  if (fields.length !== 5 || fields.some((part) => !/^[0-9*,/-]+$/.test(part)))
    return { error: "Use five cron fields for minute, hour, day, month and weekday." };
  return fields.join(" ");
}

/** Rebuild the full set from the current card at submit time. Never replace an existing action. */
export function addAction(card: Card, draft: ActionDraft): { actions: JsonObject } | { error: string } {
  const current = capabilityConfig(card, "actions") ?? {};
  if (Object.keys(current).length >= 20) return { error: "This card already has the maximum of 20 actions." };
  if (!Object.values(current).every(isJsonObject))
    return { error: "Kitshn cannot read all actions on this card. Check the existing actions first." };
  const title = draft.title.trim();
  if (!title) return { error: "Give the action a name." };
  const name = actionName(title);
  if (Object.hasOwn(current, name))
    return { error: "This card already uses that action name. Choose another." };
  if (draft.scheduled && previewOf(card) !== null)
    return { error: "Preview cards cannot run actions on a schedule." };
  const schedule = draft.scheduled ? scheduleOf(draft) : null;
  if (schedule !== null && typeof schedule !== "string") return schedule;
  const base = { title, level: draft.level, ...(schedule === null ? {} : { schedule }) };
  let action: Definition;
  if (draft.kind === "command") {
    if (machinePlace(card) === null) return { error: "Place this card on a machine to run a command." };
    const run = commandArgs(draft.command);
    if ("error" in run) return run;
    const service = draft.service.trim();
    if (service && workloadDriver(card) !== "compose") return { error: "Only Compose apps have services." };
    if (service.startsWith("-")) return { error: "A service name cannot start with a dash." };
    action = { ...base, run, ...(service ? { service } : {}) };
  } else {
    const url = draft.url.trim();
    if (!URL.canParse(url) || url.includes("#") || keyRefsOf(url).length > 0)
      return { error: "Enter a public HTTPS URL without a fragment or a key." };
    const problem = urlProblem(new URL(url), false);
    if (problem !== null) return { error: problem };
    const method = draft.method;
    action = {
      ...base,
      kind: "http",
      method,
      url,
      ...(method === "POST" && draft.body ? { body: draft.body } : {}),
    };
  }
  return withAction(card, name, action, null);
}
