// The command registry of the CLI: one entry per command, with its group, synopsis, flags, examples and what each
// word completes to. `kitshn --help`, `kitshn <command> --help`, the "did you mean" of an unknown command and the shell
// completion (completion.ts) all read it. It imports only a generated list, so the daemon binary loads it for `--help`
// with no app CLI (K-629). The flags of the app commands must match `OPTIONS` of cli.ts and `SSH_AGENT_OPTIONS` of ssh-agent.ts:
// help.test.ts checks both ways.
import { readinessOperations } from "@kitshn/core/readiness";

/** The commands of a binary: `app` for the `kitshn` npm CLI, `daemon` for the daemon binary, which runs both. */
export type Scope = "app" | "daemon";

export const GROUPS = [
  "Find & use",
  "Publish & access",
  "Machines & remote",
  "Apps & recipes",
  "Secrets & devices",
  "Tools & API",
  "Daemon & setup",
  "Shell",
] as const;
export type Group = (typeof GROUPS)[number];

/**
 * What a word completes to: names from kitshn (completion.ts), `file` and `dir` of the shell, a fixed list, or free
 * text. Every flag with a value and every word of a command has one: help.test.ts goes through all of them.
 */
export type Completes =
  | "machine"
  | "card"
  | "member"
  | "level"
  | "action-card"
  | "action"
  | "store"
  | "stores"
  | "store-key"
  | "wire-op"
  | "op"
  | "tool"
  | "room"
  | "ask"
  | "job"
  | "wire"
  /** What `ls` and `show` find: a card, or the kind that `--kind` names. */
  | "target"
  /** `<param>=<value>` of the Action before it. */
  | "param"
  | "command"
  | "shell"
  | "file"
  | "dir"
  /** `cp`: a local path, or `<machine>:<path>`. */
  | "cp-end"
  /** `ssh`: `<machine>`, or `<user>@<machine>`. */
  | "ssh-end"
  /** A card of one of these kinds (`cardLook`). */
  | { readonly look: readonly string[] }
  /** One of these and nothing else. */
  | { readonly values: readonly string[] }
  /** Any text, such as one of these. */
  | { readonly like: readonly string[] }
  /** Any text. The shell shows what goes here: this, or the `about` of a flag. */
  | { readonly text: string }
  | "text";

export type FlagSpec = {
  readonly requiresTarget?: true;
  /** The long name, without `--`. */
  readonly name: string;
  readonly short?: string;
  readonly multiple?: true;
  /** The flags that make no sense next to this one, for completion. `--` stands for a command after it. */
  readonly not?: readonly string[];
  /** Subcommand names that use this flag. An empty name means the parent form. */
  readonly only?: readonly string[];
  readonly about: string;
} & (
  | {
      /** The placeholder of its value; a flag with none is a switch. */
      readonly value: string;
      /** The value of a bare flag. The next word is its value only if it is a time (`withDefaults`). */
      readonly bare?: string;
      readonly completes: Completes;
    }
  | { readonly value?: undefined; readonly bare?: undefined; readonly completes?: undefined }
);

interface Operands {
  /** Positional count after the command or subcommand. Defaults to zero. */
  readonly arity?: number | readonly [min: number, max: number];
  /** A command or completion words may follow the literal -- separator. */
  readonly passthrough?: true;
}

export interface SubSpec extends Operands {
  readonly name: string;
  readonly about: string;
  /** What each positional completes to. The last one repeats while the arity takes more. */
  readonly args?: readonly Completes[];
}

export interface CommandSpec extends Operands {
  readonly name: string;
  readonly scope: Scope;
  readonly group: Group;
  /** One line for the overview. */
  readonly summary: string;
  /** Calls Kitshn and needs an identity for remote operations. */
  readonly server: boolean;
  /** Limit shared server flags to those consumed by this handler. */
  readonly serverFlags?: readonly string[];
  /** The synopsis lines, without the leading `kitshn `. */
  readonly usage: readonly string[];
  /** Required unless the parent declares its own arity. */
  readonly subcommands?: readonly SubSpec[];
  /** What each positional completes to, when the first word is no subcommand. */
  readonly args?: readonly Completes[];
  readonly flags: readonly FlagSpec[];
  readonly examples: readonly string[];
  readonly notes?: readonly string[];
  /** Left out of the overview and of command completion. */
  readonly hidden?: true;
}

/** Validate the fetch destination before setup can touch any local files. */
export function isServerUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
}
export const serverUrlError = (source: "--server" | "KITSHN_SERVER") =>
  source + " takes an HTTP or HTTPS URL without embedded credentials.";

export const WAIT_FLAG = "wait-for-approval";
/** The same for a whole shell or agent. */
export const WAIT_ENV = "KITSHN_WAIT_FOR_APPROVAL";
/** A request stays open for a day at most. */
export const APPROVAL_MAX_S = 86_400;

/** The flags of every command that calls kitshn. */
export const SERVER_FLAGS: readonly FlagSpec[] = [
  {
    name: "server",
    value: "url",
    completes: "text",
    about: "the HTTP or HTTPS URL of the kitshn server (default: KITSHN_SERVER)",
  },
  { name: "passkey", about: "call through the passkey route (after kitshn login --passkey)" },
  {
    name: "intent",
    value: "text",
    completes: "text",
    about: "tell the approver why, if the call waits for approval",
  },
  {
    name: WAIT_FLAG,
    value: "s",
    bare: "300",
    completes: { like: ["120", "600"] },
    about: "wait this many seconds for each approval, then go on (default 300, maximum 86400)",
  },
];
/** One of them for a part of a command. */
const serverFlag = (name: string) => SERVER_FLAGS.find((flag) => flag.name === name)!;

/** `--as-machine` of the daemon binary: act as this whole machine, with the token of machine.json. */
export const AS_MACHINE_FLAG: FlagSpec = {
  name: "as-machine",
  about: "act as this whole machine (joined machines only)",
};

export const HELP_FLAG: FlagSpec = { name: "help", short: "h", about: "show this help" };

const SHELLS = ["zsh", "bash", "fish", "powershell"] as const;

/** The guides of `kitshn skill show`. No binary holds the folder, so help.test.ts compares them with it. */
const SKILL_GUIDES = [
  "actions",
  "active-sites",
  "app-identity",
  "approval-details",
  "cards",
  "combined-approvals",
  "commit-builds",
  "connected-apps",
  "copy-site",
  "views",
  "visitor-limits",
  "deploy-app",
  "events",
  "google-login",
  "infrastructure",
  "local-cli",
  "machines",
  "places",
  "proxies",
  "remote",
  "site-examples",
];

const DIR: FlagSpec = { name: "dir", value: "app", about: "the app folder (default: .)", completes: "dir" };
const JSON_FLAG: FlagSpec = { name: "json", about: "print JSON" };
const TIMEOUT: FlagSpec = {
  name: "timeout",
  value: "s",
  completes: { like: ["60", "300"] },
  about: "limit the command to this many seconds (without --detach)",
};
const SECRETS: FlagSpec = {
  name: "secrets",
  value: "store",
  multiple: true,
  about: "put the keys of a store in the env (repeat, or a,b)",
  completes: "stores",
};
const DETACH: FlagSpec = {
  name: "detach",
  about: "start it as a Job and return its id",
  not: ["timeout", "sync", "no-stdin", "stdin"],
};
const NOTIFY: FlagSpec = {
  name: "notify",
  about: "push to you, or to the person who joined your machine, when it ends",
};
const CONFIG: FlagSpec = {
  name: "config",
  value: "machine.json",
  about: "the machine file",
  completes: "file",
};
const DATA: FlagSpec = {
  name: "data",
  value: "folder",
  about: "the data folder of the daemon",
  completes: "dir",
};
const SOCKET: FlagSpec = {
  name: "socket",
  value: "path",
  about: "the plugin socket (default: KITSHN_PLUGINS_SOCKET)",
  completes: "file",
};
/** On server reads both flags select the same daemon socket. */
export function readSocketProblem(seen: ReadonlySet<string>) {
  if (!seen.has("socket") && !seen.has("data")) return null;
  if (seen.has("as-machine")) return "--as-machine reads machine.json directly. Omit --socket and --data.";
  if (seen.has("socket") && seen.has("data")) return "Select the daemon with either --socket or --data.";
  return null;
}

/** The identity of a read command of the daemon binary. */
const IDENTITY_NOTES = [
  "It acts as you after kitshn login, or as this machine with --as-machine.",
  "Use --socket or --data only for an attested call through the daemon when machine.json is unreadable. On Windows use --socket.",
  "Scripts: KITSHN_TOKEN=<id>:<secret>, or KITSHN_ATTEST / KITSHN_ATTEST_FILE (through the daemon on KITSHN_PLUGINS_SOCKET for a user that cannot read machine.json).",
];
const DAEMON_SERVER: FlagSpec = {
  name: "server",
  value: "url",
  completes: "text",
  about: "the HTTP or HTTPS URL of the kitshn server (default: machine.json)",
};

/** The facts of `show <card> --json`. A test compares them with what it prints. */
export const SHOW_FIELDS = [
  "id",
  "label",
  "look",
  "room",
  "status",
  "machine",
  "version",
  "addresses",
  "repository",
  "access",
  "visitorLimits",
  "hidden",
  "actions",
] as const;

const TARGET_KIND: FlagSpec = {
  name: "kind",
  value: "kind",
  completes: { values: ["card", "machine", "site", "page", "vault", "action", "room", "member"] },
  about: "limit to one kind. A page is a Site or a single file",
};
const WIRE_FLAGS: readonly FlagSpec[] = [
  {
    name: "level",
    value: "level",
    completes: "level",
    about: "view, use or control",
  },
  {
    name: "until",
    value: "time",
    completes: { like: ["1h", "3d", "friday"] },
    not: ["permanent"],
    about: 'end the access: 3d, friday (the end of that day here), "friday 18:00" or 2099-01-01T12:00Z',
  },
  { name: "permanent", about: "set no expiry" },
  {
    name: "op",
    value: "pattern",
    multiple: true,
    completes: "wire-op",
    about: "replace the operation list with these patterns (repeat once per pattern)",
  },
  { name: "unrestricted", about: "clear the operation filter for this level", not: ["op"] },
  {
    name: "approver",
    value: "member",
    completes: "member",
    about: "require approval from this Member",
  },
  { name: "no-approver", about: "clear the approver", not: ["approver"] },
  {
    name: "ask-at-page",
    about: "ask the person at the page of kitshn before each change",
    not: ["approver", "no-approver"],
  },
  { name: "require-passkey", about: "require a passkey to use this Wire" },
  { name: "no-require-passkey", about: "clear the Wire’s passkey requirement", not: ["require-passkey"] },
];
const ACCESS_CONDITIONS = ["grant", "edit"] as const;
const ACCESS_CHANGES = [...ACCESS_CONDITIONS, "revoke"];

export const COMMAND_SPECS: readonly CommandSpec[] = [
  {
    name: "ls",
    scope: "app",
    group: "Find & use",
    summary: "find visible cards, Actions, Rooms and Members",
    server: true,
    serverFlags: ["server"],
    arity: [0, 1],
    usage: ["ls [query] [--kind <kind>] [--cursor <number>] [--json]"],
    args: ["target"],
    flags: [
      TARGET_KIND,
      { name: "cursor", value: "number", completes: "text", about: "continue from the previous list" },
      JSON_FLAG,
    ],
    examples: ["kitshn ls groceries", "kitshn ls --kind machine", "kitshn ls --kind page"],
    notes: [
      "Search reads your visible map, and never opens a request. A match does not grant access.",
      "With --kind machine, each line says whether the machine is online, else since when it is offline, and its version of kitshn. --json has them as online, offlineSince and version.",
    ],
  },
  {
    name: "show",
    scope: "app",
    group: "Find & use",
    summary: "the status, version, address and access of a card, or the inputs of an Action",
    server: true,
    serverFlags: ["server"],
    arity: [1, 2],
    usage: ["show <target> [--kind <kind>] [--json]", "show <card> <action> [--json]"],
    args: ["target", "action"],
    flags: [TARGET_KIND, JSON_FLAG],
    examples: ["kitshn show groceries", "kitshn show my-box", "kitshn show groceries search"],
    notes: [
      "Use an exact ID, unique name or host. Choose the card and Action to see the required inputs.",
      "It reads what you may see, and never opens a request. What you may not see is called hidden.",
      `--json of a card: ${SHOW_FIELDS.join(", ")}. A time is in UTC, and null means that kitshn does not know it. hidden names each fact that you may not see, or only in part. access.complete is false when others can have access too, and access.signedIn is true when whoever signs in can open it.`,
    ],
  },
  {
    name: "ready",
    scope: "app",
    group: "Find & use",
    summary: "check an operation without starting it",
    server: true,
    serverFlags: ["server"],
    arity: [0, 3],
    subcommands: [
      { name: "wire.set", arity: 2, args: ["card", "member"], about: "check an explicit Card grant" },
      { name: "wire.delete", arity: 1, args: ["wire"], about: "check the removal of a Wire" },
    ],
    args: [{ values: readinessOperations }, "card", { text: "a TCP port, a release or a Member" }],
    usage: [
      "ready wire.set <card-id> <member-id> --level <level> (--until <time> | --permanent) [flags]",
      "ready [<operation> <card-id> [<value>]] [--json]",
      "ready wire.delete <wire-id> [--json]",
    ],
    flags: [JSON_FLAG, ...WIRE_FLAGS.map((flag) => ({ ...flag, only: ["wire.set"] }))],
    examples: [
      "kitshn ready exec.run kitchen",
      "kitshn ready wire.set menu sam --level use --until 2099-01-01T12:00Z",
      "kitshn ready card.delete old-forum",
      "kitshn ready release.activate menu r1 --json",
    ],
    notes: [
      "Run without arguments to list checks. The value is a TCP port for exec.forward or a release revision. Use access grant conditions for wire.set. Never include commands or credentials.",
      "A check exits 0 for ready or complete and 1 for any other decision. Invalid arguments exit 2.",
    ],
  },
  {
    name: "usage",
    scope: "app",
    group: "Find & use",
    summary: "show what used the Cloudflare plan today",
    server: true,
    serverFlags: ["server"],
    usage: ["usage [--json]", "usage --plan free|paid [--json]"],
    flags: [
      {
        name: "plan",
        value: "free|paid",
        completes: { values: ["free", "paid"] },
        about: "say which plan the Cloudflare account has, instead of reading",
      },
      JSON_FLAG,
    ],
    examples: ["kitshn usage", "kitshn usage --plan paid"],
    notes: [
      "Requires control of the top Room. Local counts can miss work before hibernation.",
      "Cloudflare does not tell which plan the account has, so kitshn takes the free one until an owner says paid. Then it stops the warnings about daily limits and estimates the month. It changes nothing at Cloudflare.",
    ],
  },
  {
    name: "whoami",
    scope: "app",
    group: "Find & use",
    summary: "show the server and current Member",
    server: true,
    serverFlags: ["server"],
    usage: ["whoami [--json]"],
    flags: [JSON_FLAG],
    examples: ["kitshn whoami"],
  },
  // ── Apps & recipes ──
  {
    name: "check",
    scope: "app",
    group: "Apps & recipes",
    summary: "run and check kitshn.recipe.ts",
    server: false,
    usage: ["check [--dir <app>] [--server <url>]"],
    flags: [
      DIR,
      {
        name: "server",
        value: "url",
        completes: "text",
        about: "also check plugin configs, env values and the stored recipe",
      },
      serverFlag(WAIT_FLAG),
    ],
    examples: ["kitshn check", "kitshn check --dir apps/web --server https://kitshn.example.com"],
  },
  {
    name: "types",
    scope: "app",
    group: "Apps & recipes",
    summary: "write kitshn-env.d.ts for the editor",
    server: false,
    usage: ["types [--sites] [--dir <app>] [--server <url>]"],
    flags: [
      DIR,
      { name: "sites", about: "evaluate the recipe and include Active Site browser types" },
      {
        name: "server",
        value: "url",
        completes: "text",
        about: "add the Rooms, Members, store keys and plugins of that kitshn",
      },
      serverFlag(WAIT_FLAG),
    ],
    examples: ["kitshn types", "kitshn types --server https://kitshn.example.com"],
  },
  {
    name: "try",
    scope: "app",
    group: "Apps & recipes",
    summary: "run one app on 127.0.0.1 with env from .env.local",
    server: false,
    usage: [
      "try [--dir <app>] [--app <key>] [--port <n>] [--env KEY=VALUE]... [--check] [--no-build] [--upstream <url>] [--server <url>]",
    ],
    flags: [
      DIR,
      { name: "app", value: "key", completes: "text", about: "the app of the recipe to run" },
      { name: "port", value: "n", completes: "text", about: "the local port" },
      {
        name: "env",
        value: "KEY=VALUE",
        completes: "text",
        multiple: true,
        about: "an env value over .env.local (repeat)",
      },
      { name: "check", about: "stop after the route check" },
      {
        name: "upstream",
        value: "url",
        completes: { like: ["http://localhost:5173", "http://localhost:3000"] },
        about: "serve an Active Site with a local HTTP dev server instead of its build",
      },
      { name: "no-build", about: "skip the build command of a site or cf-app" },
      {
        name: "server",
        value: "url",
        completes: "text",
        about: "warn about values that the stored recipe does not trust",
      },
      serverFlag(WAIT_FLAG),
    ],
    examples: ["kitshn try", "kitshn try --app web --port 3000 --env DEBUG=1", "kitshn try --check"],
  },
  {
    name: "deploy",
    scope: "app",
    group: "Apps & recipes",
    summary: "deploy each app of the recipe",
    server: true,
    usage: ["deploy [--dir <app>] [--app <key>] [--room <room> | --to <card>]"],
    flags: [
      DIR,
      { name: "app", value: "key", completes: "text", about: "deploy only this app of the recipe" },
      {
        name: "room",
        value: "room",
        about: "the Room of the new card at the first deploy (default: Private)",
        completes: "room",
        not: ["to"],
      },
      {
        name: "to",
        value: "card",
        about: "deploy one app to this card",
        completes: { look: ["site", "compose", "cf-worker", "service"] },
        not: ["room"],
      },
    ],
    notes: [
      "The first deploy from a computer makes the card. The app is named by the GitHub repository of the Git remote and its key, else by the folder on this computer.",
      "A card that GitHub Actions deploys changes only with --to.",
      "Without --app, deploy targets every app in the recipe. To validate without deploying, use kitshn check.",
      "In GitHub Actions, --wait-for-approval changes nothing: kitshn starts the run again after the approval.",
      "A production deploy also keeps the subscriptions of the recipe in step, as you: it creates, changes and deletes the ones that it made before.",
    ],
    examples: ["kitshn deploy", "kitshn deploy --app web", "kitshn deploy --app api --wait-for-approval 120"],
  },
  {
    name: "apply",
    scope: "app",
    group: "Apps & recipes",
    summary: "put the service and Actions apps of the recipe on this machine",
    server: true,
    usage: ["apply [--dir <dir>] [--app <key>] [--machine <name>]"],
    flags: [
      DIR,
      { name: "app", value: "key", completes: "text", about: "apply only this app of the recipe" },
      {
        name: "machine",
        value: "name",
        about: "the machine of the cards (default: this machine)",
        completes: "machine",
      },
    ],
    notes: [
      "A service app keeps a process running on the machine; a card-actions app sets the Actions of a card. apply finds the card named by the app key on the machine, or makes it, then sets it. Other apps go with kitshn deploy.",
      "apply keeps the subscriptions of those apps in step, as kitshn deploy does.",
    ],
    examples: ["kitshn apply --dir ~/dotfiles", "kitshn apply --app sync"],
  },
  {
    name: "redeploy",
    scope: "app",
    group: "Apps & recipes",
    summary: "deploy an app again with its current store values",
    server: true,
    arity: 1,
    usage: ["redeploy <card> [--rebuild]"],
    args: [{ look: ["compose", "service", "cf-worker", "site"] }],
    flags: [{ name: "rebuild", about: "build the images again" }],
    examples: ["kitshn redeploy my-app-prod", "kitshn redeploy my-app-prod --rebuild"],
  },
  {
    name: "rollback",
    scope: "app",
    group: "Apps & recipes",
    summary: "start a release that the machine keeps, with no rebuild",
    server: true,
    arity: 1,
    usage: ["rollback <card> [--release <tag>] [--dir <app>]"],
    args: [{ look: ["compose"] }],
    flags: [
      {
        name: "release",
        value: "tag",
        completes: "text",
        about: "the release (default: the one before the active one)",
      },
      DIR,
    ],
    examples: ["kitshn rollback my-app-prod", "kitshn rollback my-app-prod --release r-41"],
  },
  {
    name: "restart",
    scope: "app",
    group: "Apps & recipes",
    summary: "restart the running containers of a Compose app",
    server: true,
    arity: 1,
    usage: ["restart <card> [--service <name>]"],
    args: [{ look: ["compose"] }],
    flags: [
      { name: "service", value: "name", completes: "text", about: "restart only this Compose service" },
    ],
    examples: ["kitshn restart my-app-prod", "kitshn restart my-app-prod --service worker"],
  },
  {
    name: "logs",
    scope: "app",
    group: "Apps & recipes",
    summary: "the logs of a card",
    server: true,
    arity: 1,
    usage: ["logs <card> [--plugin <kind>] [--live | --tail <n>] [--dir <app>]"],
    args: [{ look: ["compose", "service", "cf-worker"] }],
    flags: [
      {
        name: "plugin",
        value: "kind",
        completes: { like: ["compose", "service", "cf-app"] },
        not: ["dir"],
        about: "the plugin of the card, such as compose",
      },
      { name: "live", about: "follow new lines" },
      {
        name: "tail",
        value: "n",
        completes: { like: ["50", "200", "1000"] },
        not: ["live"],
        about: "Compose and supervised service history (1 to 5000 lines, default 200)",
      },
      DIR,
    ],
    examples: ["kitshn logs my-app-prod", "kitshn logs my-app-prod --plugin compose --tail 50"],
  },
  {
    name: "connection",
    scope: "app",
    group: "Machines & remote",
    summary: "check the Session route without starting a Job",
    serverFlags: ["server"],
    server: true,
    arity: 1,
    usage: ["connection <machine> [--json]"],
    args: ["machine"],
    flags: [JSON_FLAG],
    examples: ["kitshn connection my-box"],
  },
  {
    name: "stats",
    scope: "app",
    group: "Apps & recipes",
    summary: "CPU, memory and disk of a machine or a Compose app",
    server: true,
    arity: 1,
    usage: ["stats <card> [--window 1h|6h|24h] [--kind place|compose] [--json]"],
    args: [{ look: ["place", "compose"] }],
    flags: [
      {
        name: "window",
        value: "1h|6h|24h",
        about: "the time window (default 6h)",
        completes: { values: ["1h", "6h", "24h"] },
      },
      {
        name: "kind",
        value: "place|compose",
        about: "the kind of the card",
        completes: { values: ["place", "compose"] },
      },
      JSON_FLAG,
    ],
    examples: ["kitshn stats my-box", "kitshn stats my-app-prod --window 24h"],
  },
  {
    name: "access",
    scope: "app",
    group: "Publish & access",
    summary: "see who can use a card and manage its access",
    server: true,
    arity: 1,
    args: ["card"],
    usage: [
      "access <card> [--json]",
      "access grant <card> <address|member|machine:name>... --level <level> (--until <time> | --permanent) [flags]",
      "access edit <wire-id> [flags]",
      "access revoke <wire-id> [--preview] [--json]",
    ],
    subcommands: [
      {
        name: "grant",
        // A card and up to `SHARE_MAX` people.
        arity: [2, 21],
        args: ["card", "member"],
        about: "share a Card with people by email address, a machine as machine:<name>, or a Member by ID",
      },
      { name: "edit", arity: 1, args: ["wire"], about: "change at least one condition on an existing Wire" },
      { name: "revoke", arity: 1, args: ["wire"], about: "remove one Wire by its exact ID" },
    ],
    flags: [
      JSON_FLAG,
      {
        name: "confirm",
        value: "review",
        completes: "text",
        not: ["preview"],
        only: ACCESS_CHANGES,
        about: "submit the exact personal sharing review",
      },
      { name: "preview", only: ACCESS_CHANGES, about: "review a change without submitting it" },
      ...WIRE_FLAGS.map((flag) => ({ ...flag, only: ACCESS_CONDITIONS })),
      { ...serverFlag(WAIT_FLAG), only: ACCESS_CHANGES },
      { ...serverFlag("intent"), only: ACCESS_CHANGES },
    ],
    examples: [
      "kitshn access groceries",
      "kitshn access grant menu dana@example.com --level view --until friday",
      "kitshn access grant groceries alex --level use --until 2099-01-01T12:00Z --op action.search --preview",
      "kitshn access edit wire-1 --require-passkey --preview",
      "kitshn access revoke wire-1 --preview",
    ],
    notes: [
      "An address that nobody has becomes a guest in the same change, with one approval and one Undo. A guest opens only what is shared with them and leaves with their last share. kitshn sends no email: send the printed invitation yourself. --json has it as people[].invitation.",
      "With personal sharing, preview the effects and replace --preview with --confirm <review>. Use requests sharing-status <id> after interruption.",
      "Use a direct card Wire ID for edits and revocations. Inherited Room Wires are read-only here. Edits keep conditions you omit.",
      "Use action.<name> for an Action and secrets.read.<key> or values.read.<key> for one key.",
      "Other Wires may still grant access. Run kitshn access <card> again to check.",
    ],
  },
  {
    name: "publish",
    scope: "app",
    group: "Publish & access",
    summary: "turn a file or a folder into an address",
    server: true,
    arity: 1,
    usage: [
      "publish <file|folder> [--name <name>] [--room <room>] [--public] [--new] [--json]",
      "publish <file|folder> --to <page|address>",
      "publish <file|folder> --view <name> --may <what> [--may-without-asking <what>] [--loads <website>]",
    ],
    args: ["file"],
    flags: [
      {
        name: "to",
        value: "page",
        about: "publish a new version of this page",
        completes: { look: ["site", "file"] },
        not: ["new", "name", "room", "public"],
      },
      { name: "new", about: "make another page from the same path" },
      {
        name: "name",
        value: "name",
        completes: "text",
        about: "the name of a new page (default: the name of the path)",
      },
      { name: "room", value: "room", about: "the Room of a new page (default Private)", completes: "room" },
      { name: "public", about: "choose a Room that everyone can open already" },
      {
        name: "view",
        value: "name",
        completes: "text",
        about: "the page is a view of kitshn with this name, beside Map and List",
      },
      {
        name: "may",
        value: "what",
        completes: "text",
        multiple: true,
        about:
          'what the view may do, and on which Room or card: "view Home lab", "compose.restart Home lab", "screen.open". kitshn asks the person before each change',
      },
      {
        name: "may-without-asking",
        value: "what",
        completes: "text",
        multiple: true,
        about: "the same, without a question before each change",
      },
      {
        name: "loads",
        value: "website",
        completes: "text",
        multiple: true,
        about: "a website that the view may load from",
      },
      { name: "json", about: "print the page, its address, its version and who can open it" },
    ],
    examples: [
      "kitshn publish ./dist",
      "kitshn publish notes.md --room Team",
      "kitshn publish ./dist --to report.example.com",
    ],
    notes: [
      "The same path updates the same page. A taken name gets another address.",
      "To choose the address, also in a new domain, publish first and then run: kitshn address <page> <hostname>. It asks for a domain that kitshn does not have.",
      "Exit 3: the page waits for an approval. Run the same command again after it.",
      "Hidden files, links and node_modules stay out. The command names what it left out.",
    ],
  },
  {
    name: "address",
    scope: "app",
    group: "Publish & access",
    summary: "give a page another address",
    server: true,
    arity: 2,
    usage: ["address <page|address> <hostname> [--json]"],
    args: [{ look: ["site", "file"] }, { text: "the whole new address, such as report.example.com" }],
    flags: [{ name: "json", about: "print the page, its address and the one before" }],
    examples: ["kitshn address report trip.example.com", "kitshn address old.example.com new.example.com"],
    notes: [
      "The old address stops answering at once. Nothing else about the page changes.",
      "Of several addresses it replaces the main one, which is the first. The others stay.",
      "Exit 3: the change waits for an approval. Run the same command again after it.",
      "The address of an app from a recipe changes in its recipe.",
    ],
  },
  {
    name: "domains",
    scope: "app",
    group: "Publish & access",
    summary: "show, check, add or remove the domains that kitshn publishes at",
    server: true,
    arity: [0, 2],
    usage: ["domains [check|add|remove <domain|address>] [--json]"],
    args: [
      { values: ["check", "add", "remove"] },
      { text: "a domain, or an address in it such as app.example.com" },
    ],
    flags: [{ name: "json", about: "print the answer of kitshn" }],
    examples: ["kitshn domains", "kitshn domains add app.example.com --wait-for-approval 600"],
    notes: [
      "Without a share for it, an owner is asked. Exit 3: run the same command again after the yes.",
      "A yes gives you every free address of the domain for a day. deploy, address and share ask for a domain by themselves.",
      "If kitshn cannot do it, such as buying a domain, it says what a person has to do and where.",
      "remove works only while nothing uses the domain.",
    ],
  },
  {
    name: "limits",
    scope: "app",
    group: "Publish & access",
    summary: "show or change how much visitors can write to a Site",
    server: true,
    arity: 1,
    usage: ["limits <site|address> [--per-minute <n>] [--per-day <n>] [--per-visitor <n>] [--json]"],
    args: [{ look: ["site"] }],
    flags: [
      {
        name: "per-minute",
        value: "n",
        completes: { like: ["30", "60", "off", "default"] },
        about: "writes a minute from one visitor (default 30)",
      },
      {
        name: "per-day",
        value: "n",
        completes: { like: ["2000", "10000", "off", "default"] },
        about: "writes a day from all visitors together (default 2000)",
      },
      {
        name: "per-visitor",
        value: "n",
        completes: { like: ["200", "1000", "off", "default"] },
        about: "writes a day from one visitor (default 200)",
      },
      { name: "json", about: "print the three values" },
    ],
    examples: ["kitshn limits board", "kitshn limits board --per-day 10000 --per-visitor off"],
    notes: [
      "Visitors are people who are no Members: without a login, or by a Wire to Anyone who signs in.",
      "off sets no limit. default goes back to the value of kitshn.",
      "Without a flag it changes nothing. A change needs control of the Site and keeps its other settings.",
      "The next deploy of a recipe sets its own values again. There the setting is visitorLimits.",
    ],
  },
  {
    name: "share",
    scope: "app",
    group: "Publish & access",
    summary: "share a local port for a while",
    server: true,
    arity: 1,
    usage: [
      "share <port> [--ttl <dur>] [--machine <name>] [--room <room>] [--hostname <name>] [--public]",
      "share localhost:<port> --card <id> --hostname <name>",
    ],
    args: [{ text: "the local port to share, such as 3000" }],
    flags: [
      {
        name: "ttl",
        value: "dur",
        completes: { like: ["1h", "1d", "7d"] },
        about: "how long a port share lives (default 1h)",
      },
      { name: "machine", value: "name", about: "the machine that runs the port", completes: "machine" },
      { name: "room", value: "room", about: "the Room of the temporary card", completes: "room" },
      { name: "hostname", value: "name", completes: "text", about: "the hostname of the share" },
      { name: "public", about: "let anyone open the temporary port share" },
      {
        name: "card",
        value: "id",
        about: "give a local-port card that stays an address",
        completes: "card",
        not: ["ttl", "room", "public", "machine"],
      },
    ],
    examples: ["kitshn share 3000", "kitshn share 3000 --ttl 30m --public"],
  },
  // ── Machines & remote ──
  {
    name: "run",
    scope: "app",
    group: "Machines & remote",
    summary: "run a command as the machine daemon’s OS user",
    server: true,
    arity: [1, Infinity],
    passthrough: true,
    usage: [
      "run <machine> [-n] [--cwd <dir>] [--env K=V]... [--secrets <store>]... [--allow <KEY>]... [--detach] [--notify] [--json] [--timeout <s>] (-- <command...> | --sh <line> | --script <file> [-- <arguments...>])",
      "run <machine> --sync [--dir <path>] [--out <path>]... [--cwd <subdir>] [--timeout <s>] (-- <command...> | --sh <line>)",
    ],
    args: ["machine"],
    flags: [
      {
        name: "sh",
        value: "line",
        completes: "text",
        not: ["--"],
        about: "run one quoted line in /bin/sh on Linux or macOS",
      },
      {
        name: "script",
        value: "file",
        completes: "file",
        not: ["sh", "sync"],
        about:
          "run a whole local script on Linux or macOS with the program of its first line, else sh (- for stdin)",
      },
      { name: "no-stdin", short: "n", about: "send no stdin", not: ["json"] },
      {
        name: "stdin",
        about: "send stdin also to a command that waits for approvals, which its request then says",
        not: ["json", "no-stdin"],
      },
      {
        name: "stdin-file",
        value: "path",
        completes: "file",
        about: "send this file as the whole stdin; the machine starts nothing if other bytes arrive",
        not: ["json", "stdin", "no-stdin"],
      },
      { name: "cwd", value: "dir", completes: "text", about: "the folder on the machine" },
      { name: "env", value: "K=V", completes: "text", multiple: true, about: "an env value (repeat)" },
      SECRETS,
      {
        name: "allow",
        value: "KEY",
        completes: "text",
        multiple: true,
        about: "with --secrets: take this key although it changes how programs start, such as NODE_OPTIONS",
      },
      DETACH,
      NOTIFY,
      { name: "json", about: "wait on kitshn and print the result, with no stdin" },
      TIMEOUT,
      {
        name: "sync",
        about: "send this folder to a scratch folder and run there",
        not: ["json", "no-stdin"],
      },
      { name: "dir", value: "path", about: "with --sync: the folder to send (default: .)", completes: "dir" },
      {
        name: "out",
        value: "path",
        completes: "file",
        multiple: true,
        about: "with --sync: a path to copy back (repeat)",
      },
    ],
    examples: [
      "kitshn run my-box -- df -h",
      "kitshn run my-box --timeout 60 --sh 'pwd; ls'",
      "kitshn run my-box --script deploy.sh -- staging",
      "kitshn run my-box --secrets personal -- ./deploy.sh",
      "kitshn run my-box --sync --out dist -- npm run build",
    ],
    notes: [
      "It exits with the remote exit code, and 255 when kitshn itself fails.",
      "A script goes to the machine as it is, up to 64 KB, and no file of it stays there. Words after -- are its arguments.",
      "On Linux and macOS a command also finds the folders of your login shell, after those of the system. So a tool that the system has in an older version, such as bash on macOS, still comes first.",
    ],
  },
  {
    name: "draft",
    scope: "app",
    group: "Find & use",
    summary: "prepare a detached Action for review on the map without running it",
    server: true,
    serverFlags: ["server"],
    arity: [2, Infinity],
    usage: ["draft <card-id> <action> [<param>=<value>]... --detach [--json]"],
    args: ["action-card", "action", "param"],
    flags: [{ ...DETACH, about: "required to preserve the map's detached execution mode" }, JSON_FLAG],
    examples: ["kitshn draft groceries search area=dairy --detach"],
    notes: [
      "Only transferable integers and declared choices are supported. Paste the generated command into the map palette. The person submitting the form uses their own access.",
    ],
  },
  {
    name: "do",
    scope: "app",
    group: "Find & use",
    summary: "run an Action of a card",
    server: true,
    arity: [2, Infinity],
    usage: [
      "do <card> <action> [<param>=<value>]... [--secrets <store>]... [--stdin] [--detach] [--notify] [--json] [--timeout <s>]",
    ],
    args: ["action-card", "action", "param"],
    flags: [
      SECRETS,
      { name: "stdin", about: "send stdin to the Action", not: ["json"] },
      {
        name: "stdin-file",
        value: "path",
        completes: "file",
        about: "send this file as the whole stdin; the machine starts nothing if other bytes arrive",
        not: ["json", "stdin"],
      },
      DETACH,
      NOTIFY,
      JSON_FLAG,
      TIMEOUT,
    ],
    examples: ["kitshn do my-app-prod migrate", "kitshn do my-app-prod backup target=s3 --detach"],
  },
  {
    name: "ssh",
    scope: "app",
    group: "Machines & remote",
    summary: "open an SSH session as the daemon’s OS user",
    server: true,
    arity: [1, Infinity],
    passthrough: true,
    usage: ["ssh [<user>@]<machine> [--user <name>] [-- <command...>]"],
    args: ["ssh-end"],
    flags: [{ name: "user", value: "name", completes: "text", about: "must match the daemon’s OS user" }],
    examples: ["kitshn ssh my-box", "kitshn ssh my-box -- whoami"],
    notes: [
      "Omit the username to use the daemon’s account. Both user@machine and --user reject other accounts and root.",
    ],
  },
  {
    name: "forward",
    scope: "app",
    group: "Machines & remote",
    summary: "forward a TCP port of a machine to localhost",
    server: true,
    arity: 2,
    usage: ["forward <machine> <port>[:<local>]"],
    args: ["machine", { text: "the port there, such as 8080 or 8080:9090" }],
    flags: [],
    examples: ["kitshn forward my-box 5432", "kitshn forward my-box 8080:9090"],
  },
  {
    name: "connect",
    scope: "app",
    group: "Machines & remote",
    summary: "connect to a port card on localhost",
    server: true,
    arity: 1,
    usage: ["connect <port card> [--port <local>]"],
    args: [{ look: ["port"] }],
    flags: [{ name: "port", value: "local", completes: "text", about: "the local port" }],
    examples: ["kitshn connect postgres", "kitshn connect postgres --port 15432"],
  },
  {
    name: "cp",
    scope: "app",
    group: "Machines & remote",
    summary: "copy a file or folder to or from a machine",
    server: true,
    arity: 2,
    usage: ["cp <from> <to>"],
    args: ["cp-end", "cp-end"],
    flags: [],
    examples: [
      "kitshn cp ./dist my-box:/srv/app",
      "kitshn cp my-box:/var/log/app.log .",
      "kitshn cp notes.txt my-box:/tmp/today.txt",
    ],
    notes: [
      "One side is <machine>:<path>.",
      "A file goes into <to> if that is a folder or ends with /. Else <to> is its new path. Missing folders are made.",
      "A folder goes into the folder <to>.",
    ],
  },
  {
    name: "send",
    scope: "app",
    group: "Machines & remote",
    summary: "send a file to a machine's kitshn inbox",
    server: true,
    arity: 2,
    usage: ["send <path> <machine> [--name <file>] [--offline [--ttl <dur>]]"],
    args: ["file", "machine"],
    flags: [
      { name: "name", value: "file", completes: "text", about: "the file name there" },
      { name: "offline", about: "queue it in kitshn until the machine connects (at most 100 MB)" },
      {
        name: "ttl",
        value: "dur",
        completes: { like: ["2d", "7d", "14d"] },
        about: "with --offline: how long it waits (default 7d, 1h to 14d)",
      },
    ],
    examples: ["kitshn send report.pdf laptop", "kitshn send build.zip my-box --offline --ttl 2d"],
  },
  {
    name: "jobs",
    scope: "app",
    group: "Machines & remote",
    summary: "the Jobs of a card or machine",
    server: true,
    arity: [1, 2],
    usage: [
      "jobs <card> [<jobId>] [--json]",
      "jobs logs <card> <jobId> [--follow]",
      "jobs attach <card> <jobId> [--stdin]",
      "jobs stop <card> <jobId>",
    ],
    subcommands: [
      { name: "logs", arity: 2, about: "read the output of a Job", args: ["card", "job"] },
      { name: "attach", arity: 2, about: "attach to a running Job", args: ["card", "job"] },
      { name: "stop", arity: 2, about: "stop a Job", args: ["card", "job"] },
    ],
    args: ["card", "job"],
    flags: [
      { ...JSON_FLAG, only: [""] },
      {
        name: "follow",
        only: ["logs"],
        about: "with logs: wait for the end, then exit with the code of the command",
      },
      { name: "stdin", only: ["attach"], about: "with attach: send stdin" },
    ],
    examples: ["kitshn jobs my-box", "kitshn jobs logs my-box j-123 --follow"],
  },
  // ── Secrets & devices ──
  {
    name: "vault",
    scope: "app",
    group: "Publish & access",
    summary: "read and set the keys of your stores",
    server: true,
    usage: [
      "vault list [<store>]",
      "vault run <store>[,<store>...] [--allow <KEY>] -- <command...>",
      "vault get <store> <KEY>",
      "vault set <store> <KEY> [--raw]   (the value comes from stdin)",
      "vault delete <store> <KEY>",
    ],
    subcommands: [
      {
        name: "list",
        arity: [0, 1],
        about: "the stores that you see, or the key names of one store",
        args: ["store"],
      },
      {
        name: "run",
        arity: [1, Infinity],
        passthrough: true,
        about: "run a command with the keys of stores in its env",
        args: ["stores"],
      },
      { name: "get", arity: 2, about: "print one value, with no newline", args: ["store", "store-key"] },
      { name: "set", arity: 2, about: "set a key from stdin", args: ["store", "store-key"] },
      { name: "delete", arity: 2, about: "delete a key", args: ["store", "store-key"] },
    ],
    flags: [
      { name: "raw", only: ["set"], about: "with set: keep the trailing newline" },
      {
        name: "allow",
        value: "KEY",
        only: ["run"],
        multiple: true,
        completes: "text",
        about: "with run: take this key although it changes how programs start, such as NODE_OPTIONS",
      },
    ],
    examples: [
      "kitshn vault list personal",
      "kitshn vault run personal,work -- npm test",
      'printf %s "$TOKEN" | kitshn vault set personal GITHUB_TOKEN',
    ],
    notes: [
      "A later store wins a key that two give.",
      "run stops before the command when a store sets a variable such as PATH, BASH_ENV or NODE_OPTIONS. --allow takes one such key.",
      "run shows each secret (never a plain value) as [secret] in output to a pipe, a file or a CI log; in GitHub Actions it also writes ::add-mask:: lines on stderr, which KITSHN_NO_GH_MASK=1 turns off.",
      "A store whose card keeps an offline cache is also kept, encrypted under a key in the keychain of this computer; get and run read that copy only while kitshn cannot be reached, and set or delete drop it.",
    ],
  },
  {
    name: "clip",
    scope: "app",
    group: "Secrets & devices",
    summary: "put text on the clipboard of all your devices",
    server: true,
    usage: ["clip [--ttl <dur>] [--once] [--to <machine> | --card <id>] [--json]", "clip --clear"],
    flags: [
      {
        name: "ttl",
        value: "dur",
        completes: { like: ["30s", "2m", "15m"] },
        about: "how long it stays (default 2m, 5s to 15m)",
      },
      { name: "once", about: "gone after the first paste" },
      {
        name: "to",
        value: "machine",
        about: "put it on that machine's clipboard",
        completes: "machine",
        not: ["card"],
      },
      { name: "card", value: "id", about: "use this clipboard card", completes: { look: ["place"] } },
      { name: "clear", about: "delete it now", not: ["ttl", "once"] },
      JSON_FLAG,
    ],
    examples: ["echo hello | kitshn clip", "kitshn clip --to laptop --once", "kitshn clip --clear"],
  },
  {
    name: "paste",
    scope: "app",
    group: "Secrets & devices",
    summary: "print the shared clipboard",
    server: true,
    usage: ["paste [--from <machine> | --card <id>] [--clear] [--copy|-c] [--json]"],
    flags: [
      {
        name: "from",
        value: "machine",
        about: "read that machine's clipboard",
        completes: "machine",
        not: ["card"],
      },
      { name: "card", value: "id", about: "read this clipboard card", completes: { look: ["place"] } },
      { name: "clear", about: "delete it after the read" },
      { name: "copy", short: "c", about: "also put it on this computer's clipboard" },
      JSON_FLAG,
    ],
    examples: ["kitshn paste", "kitshn paste | gh auth login --with-token", "kitshn paste --from laptop -c"],
    notes: ["It exits 1 when the clipboard is empty or expired."],
  },
  {
    name: "ssh-agent",
    scope: "app",
    group: "Secrets & devices",
    summary: "an SSH agent whose keys stay on another machine",
    server: true,
    arity: 0,
    passthrough: true,
    usage: [
      "ssh-agent --target <machine> [--for login|sign] [--key <fingerprint>] [--socket <path>] [--ask-timeout <s>] [--env] [-- <command...>]",
      "ssh-agent init [--data <dir>] [--comment <label>] [--force]",
      "ssh-agent list [--target <machine> | --data <dir>] [--json]",
    ],
    subcommands: [
      { name: "init", about: "make the key that this machine's daemon signs with" },
      { name: "list", about: "the keys of a machine, or of this machine" },
    ],
    flags: [
      {
        name: "target",
        only: ["", "list"],
        value: "machine",
        about: "the machine that holds the keys",
        completes: "machine",
      },
      { name: "socket", only: [""], value: "path", about: "the agent socket", completes: "file" },
      {
        name: "ask-timeout",
        only: [""],
        value: "s",
        completes: { like: ["120", "600"] },
        about: "how long a signature waits for its approval while the command runs (default 120)",
      },
      {
        name: "for",
        only: [""],
        value: "login|sign",
        completes: { like: ["login", "sign"] },
        about: "with several approvals: what the key is for, if the command does not show it",
      },
      {
        name: "key",
        only: [""],
        value: "fingerprint",
        completes: { like: ["SHA256:"] },
        about: "with several approvals: which key, if the machine offers several",
      },
      { name: "env", only: [""], about: "print SSH_AUTH_SOCK for a shell", not: ["--"] },
      {
        name: "data",
        only: ["init", "list"],
        value: "dir",
        about:
          "with init or local list: the data folder of the daemon. The kitshn of a joined machine knows it, kitshn.mjs needs it",
        completes: "dir",
      },
      {
        name: "comment",
        only: ["init"],
        value: "label",
        completes: "text",
        about: "with init: the key comment",
      },
      { name: "force", only: ["init"], about: "with init: replace the key" },
      { ...JSON_FLAG, only: ["list"] },
    ],
    examples: [
      "kitshn ssh-agent --target my-box -- git push",
      'eval "$(kitshn ssh-agent --target my-box --env)"',
      "kitshn ssh-agent init",
    ],
  },
  {
    name: "git-cred",
    scope: "app",
    group: "Secrets & devices",
    summary: "a git credential helper with short-lived GitHub tokens",
    server: true,
    usage: ["git-cred [--write] get", "git-cred store|erase"],
    subcommands: [
      { name: "get", about: "answer git's credential request on stdin" },
      { name: "store", about: "ignore storage requests" },
      { name: "erase", about: "ignore removal requests" },
    ],
    flags: [{ name: "write", about: "a token that can push" }],
    examples: [
      "git config --global credential.https://github.com.helper '!kitshn git-cred'",
      "git config --global credential.https://github.com.useHttpPath true",
    ],
  },
  {
    name: "login",
    scope: "app",
    group: "Secrets & devices",
    summary: "sign in as yourself in the browser",
    server: true,
    serverFlags: ["server", "passkey"],
    usage: ["login [--passkey] [--server <url>]"],
    flags: [],
    examples: ["kitshn login", "kitshn login --passkey", "kitshn login --server https://kitshn.example.com"],
    notes: [
      "It needs cloudflared: on PATH, in the kitshn data folder of a joined machine, or named by KITSHN_CLOUDFLARED.",
      "On older installations, --passkey also signs in to the passkey route. With identity requests, verify each prompt on your signed-in device.",
    ],
  },
  {
    name: "export",
    scope: "app",
    group: "Secrets & devices",
    summary: "write a copy of the whole kitshn to a file",
    server: true,
    serverFlags: ["server"],
    usage: ["export > <file>"],
    flags: [],
    examples: ["kitshn export > kitshn.json"],
    notes: [
      "Only an owner can export, with their own login. Each run asks for a passkey in the browser.",
      "The copy holds people, access, cards, settings and encrypted secrets. Every owner gets a message.",
    ],
  },
  // ── Tools & API ──
  {
    name: "op",
    scope: "app",
    group: "Tools & API",
    summary: "call any kernel or plugin op",
    server: true,
    arity: [1, 2],
    usage: ["op <name> [<json input> | --input <file|->] [--body <file>] [--json]"],
    args: ["op", { text: "the input as JSON" }],
    flags: [
      {
        name: "input",
        value: "file|-",
        about: "read the JSON input from a file, or stdin with -",
        completes: "file",
      },
      { ...JSON_FLAG, about: "print JSON (the default)" },
      { name: "body", value: "file", about: "the raw body of a bytes op", completes: "file" },
    ],
    examples: [
      "kitshn op state.read",
      'kitshn op card.move \'{"cardId":"a","toRoomId":"r"}\'',
      "kitshn op site.upload_add --input in.json --body cat.png",
    ],
  },
  {
    name: "tool",
    scope: "app",
    group: "Tools & API",
    summary: "list or call the MCP tools of kitshn",
    server: true,
    serverFlags: ["server"],
    usage: [
      "tool list [--json]",
      "tool call <tool> [<json> | --input <file|->] [--arg key=value]... [--json]",
    ],
    subcommands: [
      { name: "list", about: "the MCP tools, one per line" },
      {
        name: "call",
        arity: [1, 2],
        about: "call one MCP tool",
        args: ["tool", { text: "the input as JSON" }],
      },
    ],
    flags: [
      JSON_FLAG,
      {
        ...serverFlag("intent"),
        only: ["call"],
        about: "with call: tell the approver why. Omit this flag when the input includes _intent",
      },
      { ...serverFlag(WAIT_FLAG), only: ["call"] },
      {
        name: "input",
        only: ["call"],
        value: "file|-",
        about: "read the JSON input from a file, or stdin with -",
        completes: "file",
      },
      {
        name: "arg",
        only: ["call"],
        value: "key=value",
        completes: "text",
        multiple: true,
        about: "set one argument (a JSON literal, else text)",
      },
    ],
    examples: [
      "kitshn tool list",
      "kitshn tool call state.read",
      "kitshn tool call card.move --arg cardId=a --arg toRoomId=r",
    ],
  },
  {
    name: "mcp",
    scope: "app",
    group: "Tools & API",
    summary: "the one stdio MCP server of this machine: the tools of kitshn and of the local mesh",
    server: true,
    serverFlags: ["server"],
    usage: ["mcp"],
    flags: [],
    notes: [
      "The catalog holds every tool of kitshn's /mcp, plus local_mesh_list and local_mesh_fetch, which reach the cards of this machine. They use the link socket of the daemon, so they work with the loopback mesh off too. Only without that socket, as on Windows, do they need the mesh, and KITSHN_MESH_PORT=off leaves them out then. A caller with an attestation (KITSHN_ATTEST or KITSHN_ATTEST_FILE) never gets them.",
    ],
    examples: ['{"mcpServers":{"kitshn":{"command":"kitshn","args":["mcp"]}}}'],
  },
  {
    name: "requests",
    scope: "app",
    group: "Publish & access",
    summary: "read and answer requests as yourself",
    server: true,
    serverFlags: ["server"],
    arity: 0,
    usage: [
      "requests [inbox] [--json]",
      "requests read <id> [--json]",
      "requests sharing-status <id> [--json]",
      "requests answer <id> <row> deny [--json]",
      "requests answer <id> <row> approve --confirm <value> [--json]",
    ],
    subcommands: [
      { name: "inbox", arity: 0, about: "list your requests" },
      {
        name: "sharing-status",
        arity: 1,
        args: [{ text: "the id of the request" }],
        about: "check a sharing receipt under the original login",
      },
      { name: "read", arity: 1, args: ["ask"], about: "review one request and its effects" },
      {
        name: "answer",
        arity: 3,
        args: ["ask", { text: "the row, as kitshn requests read shows it" }, { values: ["approve", "deny"] }],
        about: "approve or deny one eligible row",
      },
    ],
    flags: [
      JSON_FLAG,
      {
        name: "confirm",
        value: "value",
        completes: "text",
        only: ["answer"],
        about: "the value that requests read prints below the whole request",
      },
    ],
    examples: [
      "kitshn requests",
      "kitshn requests read request-123",
      "kitshn requests answer request-123 row-1 approve --confirm 3f9ab2c4d5e6f708",
    ],
    notes: [
      "An approval covers the whole request, so it needs the value of the request as you read it. A request that changed has another one. Saying no needs none.",
      "To verify a request of your own, open its link on a device where you are signed in.",
    ],
  },
  {
    name: "asks",
    scope: "app",
    group: "Publish & access",
    summary: "your open requests, or look at one, wait for it or take it back",
    server: true,
    serverFlags: ["server", "passkey", "intent"],
    arity: 0,
    usage: [
      "asks [--json]",
      "asks show <askId|link> [--json]",
      "asks wait <askId|link> [--timeout <s>] [--json]",
      "asks cancel <askId|link> [--json]",
    ],
    subcommands: [
      {
        name: "show",
        arity: 1,
        about:
          "what it is about, its state and what to do next. One that several people decide: for a week after its end",
        args: ["ask"],
      },
      {
        name: "wait",
        arity: 1,
        about: "wait: exit 0 approved, 1 denied or expired, 2 no such Ask, 3 still waiting",
        args: ["ask"],
      },
      { name: "cancel", arity: 1, about: "take back a request that did not run yet", args: ["ask"] },
    ],
    flags: [
      JSON_FLAG,
      {
        name: "timeout",
        only: ["wait"],
        value: "s",
        completes: { like: ["60", "300"] },
        about: "with wait: how long to wait, in seconds",
      },
    ],
    examples: ["kitshn asks", "kitshn asks show ask-123", "kitshn asks wait ask-123 --timeout 300"],
  },
  {
    name: "state",
    scope: "daemon",
    group: "Find & use",
    summary: "the Rooms, cards, places, Wires and Asks you reach",
    server: true,
    usage: ["state [--json] [--as-machine] [--config <machine.json>] [--server <url>]"],
    flags: [JSON_FLAG, serverFlag(WAIT_FLAG), AS_MACHINE_FLAG, CONFIG, DATA, SOCKET, DAEMON_SERVER],
    examples: ["kitshn state", "kitshn state --as-machine --json"],
    notes: IDENTITY_NOTES,
  },
  {
    name: "inspect",
    scope: "daemon",
    group: "Find & use",
    summary: "the diagnostics of a card, or of the whole kitshn",
    server: true,
    arity: [0, 1],
    usage: ["inspect [<card>] [--json] [--as-machine] [--config <machine.json>] [--server <url>]"],
    args: ["card"],
    flags: [JSON_FLAG, serverFlag(WAIT_FLAG), AS_MACHINE_FLAG, CONFIG, DATA, SOCKET, DAEMON_SERVER],
    examples: ["kitshn inspect", "kitshn inspect my-app-prod --json"],
    notes: IDENTITY_NOTES,
  },
  {
    name: "plugins",
    scope: "daemon",
    group: "Tools & API",
    summary: "the edge and machine plugins and their ops",
    server: true,
    usage: ["plugins [--json] [--as-machine] [--config <machine.json>] [--server <url>]"],
    flags: [JSON_FLAG, serverFlag(WAIT_FLAG), AS_MACHINE_FLAG, CONFIG, DATA, SOCKET, DAEMON_SERVER],
    examples: ["kitshn plugins"],
    notes: IDENTITY_NOTES,
  },
  {
    name: "ops",
    scope: "daemon",
    group: "Tools & API",
    summary: "the ops that you can call, or the input of one",
    server: true,
    arity: [0, 1],
    args: ["op"],
    usage: ["ops [<name>] [--json] [--as-machine] [--config <machine.json>] [--server <url>]"],
    flags: [JSON_FLAG, AS_MACHINE_FLAG, CONFIG, DATA, SOCKET, DAEMON_SERVER],
    examples: ["kitshn ops", "kitshn ops card.move", "kitshn ops --json"],
    notes: ["An op that takes a file shows its command: kitshn op <name> --body <file>.", ...IDENTITY_NOTES],
  },
  // ── Daemon & setup ──
  {
    name: "status",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "this machine, its key and its daemon",
    server: false,
    usage: ["status [--json] [--config <machine.json>] [--data <folder> | --socket <path>]"],
    flags: [JSON_FLAG, DATA, CONFIG, SOCKET],
    examples: ["kitshn status", "kitshn status --json"],
  },
  {
    name: "mesh",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "the http://<card>.kitshn.localhost URLs this machine reaches",
    server: false,
    usage: ["mesh [--json] [--data <folder> | --socket <path>]"],
    flags: [JSON_FLAG, DATA, SOCKET],
    examples: ["kitshn mesh"],
    notes: [
      "The mesh is on by default (port 4783); KITSHN_MESH_PORT=off on the daemon service turns it off.",
    ],
  },
  {
    name: "join",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "join this machine to kitshn",
    server: false,
    arity: 1,
    args: [{ text: "the code that the map shows" }],
    usage: ["join <code> --server <address>"],
    flags: [
      {
        name: "server",
        value: "address",
        completes: "text",
        about: "the HTTP or HTTPS URL of the kitshn server",
      },
    ],
    examples: ["kitshn join <code> --server https://kitshn.example.com"],
    notes: [
      "Run as the account that will own the daemon. After registration, run kitshn service install and kitshn skill install. The map command includes these steps.",
    ],
  },
  {
    name: "service",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "install, restart or read the daemon service",
    server: false,
    usage: [
      "service install",
      "service uninstall",
      "service restart [--tunnel]",
      "service logs [--tunnel] [--follow] [--lines <n>]",
    ],
    subcommands: [
      { name: "install", about: "run the daemon as a user service" },
      { name: "uninstall", about: "remove both user services and keep configuration and data" },
      { name: "restart", about: "restart the daemon (or the tunnel) service" },
      { name: "logs", about: "show the daemon or tunnel log" },
    ],
    flags: [
      { name: "tunnel", only: ["logs", "restart"], about: "the tunnel service instead of the daemon" },
      { name: "follow", only: ["logs"], short: "f", about: "with logs: follow new lines" },
      {
        name: "lines",
        only: ["logs"],
        value: "n",
        completes: { like: ["100", "1000"] },
        about: "with logs: how many lines (default 100)",
      },
    ],
    examples: ["kitshn service install", "kitshn service logs --follow", "kitshn service restart --tunnel"],
  },
  {
    name: "skill",
    scope: "app",
    group: "Apps & recipes",
    summary: "read the agent guide or one task guide",
    server: false,
    usage: ["skill show [guide]"],
    flags: [],
    subcommands: [
      {
        name: "show",
        about: "read the installation guide or an offline copy",
        arity: [0, 1],
        args: [{ like: SKILL_GUIDES }],
      },
    ],
    examples: ["kitshn skill show", "kitshn skill show deploy-app"],
  },
  {
    name: "skill",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "the kitshn skill for coding agents",
    server: false,
    usage: ["skill install [--repo]", "skill check"],
    subcommands: [
      { name: "install", about: "install it globally, or in this repo with --repo" },
      { name: "check", about: "exit 1 when a copy is from another release" },
    ],
    flags: [{ name: "repo", only: ["install"], about: "with install: into this repo" }],
    examples: ["kitshn skill install", "kitshn skill install --repo"],
  },
  {
    name: "servers",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "the servers that listen on this machine",
    server: false,
    usage: ["servers [--json]"],
    flags: [JSON_FLAG],
    examples: ["kitshn servers"],
  },
  {
    name: "ssh",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "make sshd trust the SSH user CA of kitshn (once, as administrator)",
    server: false,
    usage: ["ssh install [--data <folder>]   (use sudo or an administrator PowerShell)"],
    subcommands: [{ name: "install", about: "make sshd trust the SSH user CA of kitshn" }],
    flags: [DATA],
    examples: ["sudo ~/.local/bin/kitshn ssh install"],
    notes: [
      "If a different administrator runs setup, use --data with the full path to the daemon user’s data folder.",
    ],
  },
  {
    name: "run",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "run the daemon in the foreground (the service does this)",
    server: false,
    usage: ["run [--data <folder>] [--config <machine.json>] [--server <url>] [--socket <path>]"],
    flags: [DATA, CONFIG, DAEMON_SERVER, SOCKET],
    examples: ["kitshn run --data /tmp/kitshn-test"],
  },
  {
    name: "version",
    scope: "daemon",
    group: "Daemon & setup",
    summary: "the version of this binary",
    server: false,
    usage: ["version [--json]"],
    flags: [JSON_FLAG],
    examples: ["kitshn version", "kitshn --version"],
  },
  // ── Shell ──
  {
    name: "completion",
    scope: "app",
    group: "Shell",
    summary: "set up Tab completion, or print its script",
    server: false,
    arity: 1,
    usage: ["completion install [zsh|bash|fish|powershell]", "completion zsh|bash|fish|powershell"],
    subcommands: [{ name: "install", arity: [0, 1], args: ["shell"], about: "turn it on in each new shell" }],
    args: ["shell"],
    flags: [],
    examples: [
      "kitshn completion install",
      'eval "$(kitshn completion zsh)"      # by hand, for zsh or bash',
      "kitshn completion fish | source",
    ],
    notes: [
      "install takes your shell, says which file it changed and how to take it out. The shell reads the script at the first Tab, so it starts as fast as before and an update needs nothing.",
      "Tab offers what can come next, and once you are signed in names from kitshn. Type a part of a title or an ID.",
      "Names answer from a private file in your cache folder and are read again for the next Tab. It holds no value, key or Member.",
    ],
  },
  {
    name: "help",
    scope: "app",
    group: "Shell",
    summary: "show help for kitshn or one command",
    server: false,
    arity: [0, 1],
    usage: ["help [<command>]"],
    args: ["command"],
    flags: [],
    examples: ["kitshn help", "kitshn help vault"],
  },
  {
    name: "__complete",
    scope: "app",
    group: "Shell",
    summary: "answer one Tab press (the completion scripts call it)",
    server: false,
    arity: 0,
    passthrough: true,
    usage: ["__complete --shell zsh|bash|fish -- <words...>"],
    flags: [],
    examples: [],
    hidden: true,
  },
];

/** The shells of `kitshn completion`. */
export const COMPLETION_SHELLS: readonly string[] = SHELLS;

/** Whether a binary of `scope` runs the commands of `spec`. */
export const inScope = (spec: CommandSpec, scope: Scope) => scope === "daemon" || spec.scope === "app";

/** The commands of a binary, in registry order. */
export const specsOf = (scope: Scope) => COMMAND_SPECS.filter((spec) => inScope(spec, scope));

/** Every command named `name` that a binary runs: two for `run`, `skill` and `ssh` in the daemon binary. */
export const specsNamed = (name: string, scope: Scope) => specsOf(scope).filter((spec) => spec.name === name);

/** The command names of a binary, each once, in registry order. */
export const commandNames = (scope: Scope, withHidden = false): readonly string[] => [
  ...new Set(specsOf(scope).flatMap((spec) => (spec.hidden && !withHidden ? [] : [spec.name]))),
];

/** Every flag of a command, with `SERVER_FLAGS` for one that calls kitshn, and `--help`. */
export const flagsOf = (spec: CommandSpec): readonly FlagSpec[] => [
  ...spec.flags,
  ...(spec.server && spec.scope === "app"
    ? SERVER_FLAGS.filter(
        (flag) =>
          (spec.serverFlags === undefined || spec.serverFlags.includes(flag.name)) &&
          !spec.flags.some((own) => own.name === flag.name),
      )
    : []),
  HELP_FLAG,
];

/** The same available flags feed offline help, validation and shell completion. */
export function flagsFor(spec: CommandSpec, scope: Scope, sub?: string): readonly FlagSpec[] {
  if (scope === "daemon" && spec.name === "help") return [AS_MACHINE_FLAG, HELP_FLAG];
  if (spec.name === "__complete")
    return [
      { name: "shell", value: "shell", completes: "shell", about: "shell requesting completion" },
      { name: "cur", value: "word", completes: "text", about: "bash: what it replaces of the line" },
      { name: "refresh", about: "read the names again for the next Tab" },
    ];
  const flags = flagsOf(spec).filter((flag) => {
    if (spec.name === "ssh-agent" && sub === "init" && SERVER_FLAGS.some((f) => f.name === flag.name))
      return false;
    return sub === undefined || !flag.only || flag.only.includes(sub);
  });
  const applicable =
    scope === "daemon" &&
    spec.scope === "app" &&
    spec.server &&
    spec.name !== "login" &&
    spec.name !== "draft" &&
    !(spec.name === "ssh-agent" && sub === "init")
      ? [...flags.slice(0, -1), AS_MACHINE_FLAG, HELP_FLAG]
      : flags;
  if (spec.name !== "ssh-agent") return applicable;
  return applicable.map((flag) =>
    SERVER_FLAGS.some((server) => server.name === flag.name) || flag.name === "as-machine"
      ? { ...flag, only: ["", "list"], requiresTarget: true, about: flag.about + " (with --target only)" }
      : flag,
  );
}

// Both entry points must agree on which word names the command, even when a flag value is itself a command.
const prefixFlags = (scope: Scope) => {
  const flags = new Map<string, FlagSpec>();
  for (const spec of specsOf(scope)) {
    for (const flag of flagsOf(spec)) {
      const key = "--" + flag.name;
      if (flag.value !== undefined && !flags.has(key)) flags.set(key, flag);
    }
  }
  return flags;
};
const valueFlags = { app: prefixFlags("app"), daemon: prefixFlags("daemon") };

/**
 * Whether the word after a flag that can stand alone is its value: a number. `5m` and `1h30m` are values too, which the
 * flag then refuses, so that no such word ends up in a remote command.
 */
export const isSeconds = (word: string | undefined) =>
  word !== undefined &&
  /^(\d+(\.\d+)?|(\d+(\.\d+)?(ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?))+)$/i.test(word);

/** Gives each bare flag its value, `--wait-for-approval=300`, so that every reader of the line sees the same words. */
export function withDefaults(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf("--");
  const own = end < 0 ? argv : argv.slice(0, end);
  if (!own.includes("--" + WAIT_FLAG)) return argv;
  const words: string[] = [];
  for (let i = 0; i < own.length; i++) {
    const word = own[i]!;
    if (word !== "--" + WAIT_FLAG) words.push(word);
    else if (isSeconds(own[i + 1])) words.push(`${word}=${own[++i]}`);
    else words.push(`${word}=${serverFlag(WAIT_FLAG).bare}`);
  }
  return [...words, ...argv.slice(own.length)];
}

export function prefixValueFlag(word: string, next: string | undefined, scope: Scope) {
  // ssh-agent has a boolean --env. Every other --env takes KEY=VALUE.
  if (word === "--env" && (next === "ssh-agent" || next?.startsWith("-"))) return;
  const flag = valueFlags[scope].get(word);
  return flag?.bare !== undefined && !isSeconds(next) ? undefined : flag;
}
export function commandIndex(words: readonly string[]): number | undefined {
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--" || word === "--help" || word === "-h" || word === "--version" || word === "-v") return;
    if (word === "-" || !word.startsWith("-")) return i;
    if (prefixValueFlag(word, words[i + 1], "daemon")) i++;
  }
  return undefined;
}
export function commandFirst(argv: readonly string[]): readonly string[] {
  const index = commandIndex(argv);
  if (!index) return argv;
  return [argv[index]!, ...argv.slice(0, index), ...argv.slice(index + 1)];
}
/** A daemon run has flags alone. A positional target or a separator selects the app form. */
export const isAppRun = (rest: readonly string[]) => rest.includes("--") || commandIndex(rest) !== undefined;
