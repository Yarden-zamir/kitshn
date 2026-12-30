// Only the operational notes live here. The registry owns every command form, flag and example.
import { readFileSync, writeFileSync } from "node:fs";
import {
  COMMAND_SPECS,
  flagsFor,
  inScope,
  type CommandSpec,
  type FlagSpec,
  type Scope,
} from "../packages/kitshn/src/v3/commands.ts";
import { validateCommand } from "../packages/kitshn/src/v3/grammar.ts";

type Coverage = [effect: string, verify: string, exclusion: string];

const coverage: Record<string, Coverage> = {
  "app:check": [
    "Runs the local recipe and checks its configuration.",
    "Read the diagnostics and check the exit code.",
    "A local check alone cannot verify server configuration.",
  ],
  "app:types": [
    "Writes editor declarations for the app.",
    "Inspect the generated `kitshn-env.d.ts` in the app folder.",
    "Local generation omits live server names.",
  ],
  "app:try": [
    "Builds or runs one app on loopback.",
    "Check the reported local route or the route check result.",
    "A local run cannot prove production access or persistence.",
  ],
  "app:deploy": [
    "Deploys selected apps and can change subscriptions. The default includes every app.",
    "Match each intended revision to the active target. Check Site Releases or the Worker deployment and test the route.",
    "An upload or a healthy previous revision cannot confirm activation.",
  ],
  "app:apply": [
    "Creates or updates machine cards, services, Actions and subscriptions.",
    "Check the machine, running service, Action definitions and subscriptions on each card.",
    "Only service and card Actions apps qualify.",
  ],
  "app:redeploy": [
    "Restarts a release with current values or requests a workflow.",
    "Follow the Job or workflow and verify the active release on the card.",
    "Some apps require a fresh deploy from the repository.",
  ],
  "app:rollback": [
    "Starts a retained Compose release.",
    "Match the reported release tag to the intended one and test the app.",
    "No rebuild or database restore.",
  ],
  "app:restart": [
    "Restarts Compose containers.",
    "Check the selected services, fresh logs and health.",
    "No new release.",
  ],
  "app:logs": [
    "Reads or follows plugin logs. Resolving the plugin can run local recipe code.",
    "Match the card, provider and timestamps to the event.",
    "Live output and line limits depend on the provider.",
  ],
  "app:connection": [
    "Checks one Session endpoint without starting a Job.",
    "Read agent status, tunnel sample time and the result for this route.",
    "A route check cannot prove command permission or application health.",
  ],
  "app:stats": [
    "Reads recorded resource usage.",
    "Check the card, sample times and window.",
    "Only machine and Compose metrics.",
  ],
  "app:export": [
    "Makes a copy of the whole installation and writes it to stdout. Changes no setting.",
    "Check the exit code and that the file ends with its seal.",
    "Only an owner in person with a fresh passkey. No files of pages and no data of apps.",
  ],
  "app:publish": [
    "Makes a page of a file or folder, or a new version of it. Changes no access.",
    "Open the printed address. Check who can open it and which files it left out.",
    "Up to 500 files. No headers, navigation fallback or Active Site.",
  ],
  "app:domains": [
    "Lists the domains of kitshn. With an action it checks, adds or removes one. It changes nothing at Cloudflare.",
    "Run `kitshn domains` again. The new domain stands there, and `kitshn domains check` says why one cannot be added.",
    "It buys no domain and sets no name servers. Without a share, an owner is asked.",
  ],
  "app:limits": [
    "Shows how much visitors can write to a Site. With a flag it changes that and keeps the other settings.",
    "Read the three printed values, or `visitorLimits` in `kitshn show <site> --json`.",
    "The next deploy of a recipe sets the values of the recipe again.",
  ],
  "app:address": [
    "Replaces the main address of a page. The old one stops answering at once. Changes no access and no file.",
    "Open the printed address. It can still connect for a minute, and the command says so.",
    "Pages only. The address of an app from a recipe changes in its recipe.",
  ],
  "app:share": [
    "Exposes a local port. A public share grants access to everyone.",
    "Check the destination, audience and served content. Verify temporary access ends.",
    "Ports only. Use publish for files.",
  ],
  "app:run": [
    "Runs a process as the daemon user. Sync can transfer workspace files both ways.",
    "Check the exit status or follow the returned Job ID and inspect outputs.",
    "A client-owned Session can stop on disconnect.",
  ],
  "app:do": [
    "Runs the selected card Action. Its code determines external effects.",
    "Check the result or Job, then verify the intended change in the app.",
    "An approved Ask alone cannot prove execution.",
  ],
  "app:ssh": [
    "Opens an SSH session or runs a remote command.",
    "Check the remote account and command exit status.",
    "No root or alternate OS account.",
  ],
  "app:forward": [
    "Forwards a machine TCP port to loopback.",
    "Connect to the reported local port and check the service.",
    "No public address or persistent listener.",
  ],
  "app:connect": [
    "Opens a local listener for a port card.",
    "Check the service on the actual local port printed by the CLI.",
    "No access to arbitrary machine ports.",
  ],
  "app:cp": [
    "Copies files or folders between endpoints.",
    "Compare destination paths and contents to the source.",
    "At least one endpoint must be a machine. Transfers between machines pass through the client.",
  ],
  "app:send": [
    "Delivers a file to a machine inbox or queues it for delivery.",
    "Verify the file and contents in the receiving inbox.",
    "A queued drop can expire before delivery.",
  ],
  "app:jobs": [
    "Reads Job state or output, attaches to a process, sends input or requests a stop.",
    "Read the same card and Job ID for the final state and exit status.",
    "A stop request alone cannot confirm termination.",
  ],
  "app:vault": [
    "Lists stores, reads, sets or deletes keys, or starts a local process with their values.",
    "Check key names and the intended consumer. Keep values out of logs.",
    "Deleting a key cannot recall copies already read.",
  ],
  "app:clip": [
    "Writes or clears shared clipboard text.",
    "Check the destination and write or clear result.",
    "Reading a single-use clip to verify it consumes it.",
  ],
  "app:paste": [
    "Reads shared text and can consume it or copy it locally.",
    "Check the exit status and the intended recipient of the text.",
    "Expired or consumed text cannot be read again.",
  ],
  "app:ssh-agent": [
    "Creates or replaces a signing key, lists keys or serves signing requests.",
    "Compare the public key fingerprint and check the requesting client's result.",
    "The agent does not export private keys.",
  ],
  "app:git-cred": [
    "Answers Git with a short-lived GitHub token for a matching repository.",
    "Check Git access to the intended repository without printing credentials.",
    "The helper skips unmatched repositories. Git setup alone requests no token.",
  ],
  "app:login": [
    "Opens browser sign-in and stores local login state.",
    "Check the viewer returned by `state.read` on the intended server.",
    "Login grants no additional card permissions.",
  ],
  "app:requests": [
    "Lists requests, shows the reviewed effects or records an approval or denial for one requirement.",
    "Read the request again and check the result on the originating client.",
    "Requires an identity-enabled installation. Complete any verification in the browser.",
  ],
  "app:op": [
    "Calls a named operation with its declared effects.",
    "Inspect the typed result and check the affected target or returned work ID.",
    "A receipt alone cannot prove the target applied a change.",
  ],
  "app:tool": [
    "Lists remote MCP tools or calls one with JSON input.",
    "Check the tool result, any Ask and the target state.",
    "No raw file transfer or interactive Session.",
  ],
  "app:mcp": [
    "Serves MCP over stdio, including local mesh tools when enabled.",
    "Check the client's tool list and the result of each requested tool.",
    "Remote MCP alone cannot reach the local mesh.",
  ],
  "app:asks": [
    "Lists pending Asks or waits for a decision.",
    "Read `ask.read` for the exact Ask and follow any work it identifies.",
    "Waiting neither grants approval nor retries the original call.",
  ],
  "app:skill": [
    "Reads the installation guide or one task guide.",
    "Check stderr for a fallback to an offline copy.",
    "Showing the guide installs no files.",
  ],
  "app:completion": [
    "Sets up Tab completion for your shell, or prints its script.",
    "Open a new shell and check Tab completion.",
    "Only install writes, to one file that it names. A second run changes nothing.",
  ],
  "app:help": [
    "Prints the installed command reference offline.",
    "Check the synopsis for the selected binary and command.",
    "Help cannot determine current access.",
  ],
  "app:__complete": [
    "Returns shell suggestions, and keeps authorized names for the next Tab.",
    "Check the candidates returned to the shell.",
    "Internal shell interface. No standalone user example.",
  ],
  "app:ls": [
    "Searches visible targets without running an Action.",
    "Check each match and its visible context. A machine says whether it is online. Follow the cursor for more.",
    "Needs advertised passive discovery. No authority follows from a match.",
  ],
  "app:show": [
    "Answers what a card or machine does now, without a request.",
    "Check the target ID, the status, and hidden for what you may not see.",
    "No diagnostics or command execution. Ambiguous matches require a selection.",
  ],
  "app:access": [
    "Looks up card access or proposes a grant, edit or revocation. --preview only reviews the change.",
    "Check the Ask decision and look up effective access again for the affected Member.",
    "Edits and revocations apply only to direct card Wires. A partial view can hide inherited access.",
  ],
  "app:draft": [
    "Prepares a detached Action for review using passive discovery.",
    "Check the exact card, Action and inputs in the map palette before submitting.",
    "No dispatch or authority transfer. Excludes free text, secrets and foreground work.",
  ],
  "app:ready": [
    "Checks a proposed operation without starting it.",
    "Read the decision, missing requirements and unconfirmed effects.",
    "No permission reservation, approval, upload or route probe. Unknown means stop and verify.",
  ],
  "app:usage": [
    "Reads today's free-plan usage and the top five causes.",
    "Check the UTC day, caller groups and operation counts.",
    "Requires control of the top Room. Local counts can miss work before hibernation.",
  ],
  "app:whoami": [
    "Reads the current caller and server.",
    "Check the returned server and Member ID.",
    "Needs an existing identity. No automatic machine fallback.",
  ],
  "daemon:state": [
    "Reads the caller's view of the graph.",
    "Check the viewer and exact resource IDs in the result.",
    "Missing entries can be outside the caller's view.",
  ],
  "daemon:inspect": [
    "Reads diagnostics for one card or the installation.",
    "Check the target ID and reported health or failures.",
    "No automatic repair.",
  ],
  "daemon:plugins": [
    "Lists edge and machine plugins and their operations.",
    "Match the plugin and operation names to the intended place.",
    "A listing grants no execution rights.",
  ],
  "daemon:ops": [
    "Reads the server's MCP tool catalog.",
    "Check the exact name, then the input and the example of kitshn ops <name>.",
    "Excludes operations unavailable through remote MCP.",
  ],
  "daemon:status": [
    "Reads local machine and daemon status.",
    "Check registration, key and connection status.",
    "A connection alone cannot prove the remote Session route works.",
  ],
  "daemon:mesh": [
    "Lists local mesh addresses.",
    "Check the expected card and loopback address.",
    "A listed URL cannot prove application health.",
  ],
  "daemon:join": [
    "Registers this machine and saves its identity locally.",
    "Check local status and the registered machine in the intended Room.",
    "Registration alone installs no services.",
  ],
  "daemon:service": [
    "Installs, removes or restarts services, or reads their logs.",
    "Check the OS service manager, local status and relevant logs.",
    "Uninstall keeps configuration and data.",
  ],
  "daemon:skill": [
    "Installs or checks the agent guide.",
    "Check the reported global and repository copies against the installation.",
    "Installing the guide does not update the binary.",
  ],
  "daemon:servers": [
    "Lists local listening servers.",
    "Match the local process and port to the expected service.",
    "Discovery does not publish a port.",
  ],
  "daemon:ssh": [
    "Configures the SSH server to trust the Kitshn user CA.",
    "Check the server configuration and an authorized connection as the daemon user.",
    "Requires administrator access. No card grant.",
  ],
  "daemon:run": [
    "Starts the machine daemon in the foreground.",
    "Check the startup log, local status and map connection.",
    "Foreground startup installs no service.",
  ],
  "daemon:version": [
    "Prints the installed binary version.",
    "Compare the version and JSON protocol fields with the expected release.",
    "Does not report the version of an already running service.",
  ],
};

// Extract only the literal Kitshn invocation from the example formats in help. Reject unfamiliar
// syntax rather than running a shell, evaluating substitutions or silently skipping an example.
function exampleArgs(example: string): string[] | null {
  if (example.startsWith("{")) {
    const server = JSON.parse(example).mcpServers?.kitshn;
    if (
      server?.command !== "kitshn" ||
      !Array.isArray(server.args) ||
      !server.args.every((x: unknown) => typeof x === "string")
    )
      throw new Error(`Invalid MCP launch example: ${example}`);
    return server.args;
  }
  // Git appends the requested operation to its helper. The second Git setting has no CLI invocation.
  if (example === "git config --global credential.https://github.com.useHttpPath true") return null;
  const helper = /^git config --global \S+\.helper '!(kitshn [^']+)'$/.exec(example);
  const line = example.replace(/\s+#.*$/, "");
  const invocation = helper
    ? `${helper[1]} get`
    : (/^eval "\$\((kitshn [^()]+)\)"$/.exec(line)?.[1] ??
      line
        .replace(/^sudo ~\/\.local\/bin\//, "")
        .replace(/^(?:printf|echo) [^|]+\| /, "")
        .replace(/ \| (?!kitshn\b)[^|]+$/, "")
        .replace(/ > [\w.]+$/, ""));
  if (!invocation.startsWith("kitshn ") || invocation.includes("|"))
    throw new Error(`Unsupported example: ${example}`);
  const args: string[] = [];
  const word = /\s+(?:'([^']*)'|"([^"$\\`]*)"|([^\s'"\\`$();&]+))(?=\s|$)/y;
  word.lastIndex = "kitshn".length;
  while (word.lastIndex < invocation.length) {
    const match = word.exec(invocation);
    if (!match) throw new Error(`Unsupported quoting in example: ${example}`);
    args.push((match[1] ?? match[2] ?? match[3])!);
  }
  return args;
}

const binaries: readonly Scope[] = ["app", "daemon"];
function checkExamples(spec: CommandSpec, scopes: readonly Scope[]) {
  let checked = 0;
  for (const example of spec.examples) {
    const args = exampleArgs(example);
    if (args === null) continue;
    if (args[0] !== spec.name && args[0] !== `--${spec.name}`)
      throw new Error(`Expected a ${spec.name} example: ${example}`);
    for (const scope of scopes) {
      const error = validateCommand(args, scope);
      if (error !== null) throw new Error(`Invalid ${scope} example: ${example}\n${error}`);
    }
    checked++;
  }
  if (!checked && !spec.hidden) throw new Error(`Missing example for ${spec.scope} ${spec.name}`);
}

function flagLabel(flag: FlagSpec) {
  const name = `${flag.short ? `-${flag.short}, ` : ""}--${flag.name}`;
  const value = !flag.value ? "" : flag.bare ? ` [${flag.value}]` : ` <${flag.value}>`;
  const only = flag.requiresTarget ? "with --target" : flag.only?.map((sub) => sub || "main form").join(", ");
  return `\`${name}${value}${flag.multiple ? "..." : ""}\`${only ? ` (${only} only)` : ""}`;
}

function reference() {
  const remaining = new Set(Object.keys(coverage));
  const rows: string[] = [];
  const details: string[] = [];
  for (const spec of COMMAND_SPECS) {
    const key = `${spec.scope}:${spec.name}`;
    const notes = coverage[key];
    if (notes?.length !== 3 || !notes.every((note) => note.trim()))
      throw new Error(`Missing command coverage for ${key}`);
    if (!remaining.delete(key)) throw new Error(`Duplicate command coverage for ${key}`);
    if (!spec.usage.length || spec.usage.some((line) => !line.trim()))
      throw new Error(`Missing forms for ${key}`);
    const scopes = binaries.filter((scope) => inScope(spec, scope));
    if (!scopes.includes(spec.scope)) throw new Error(`Missing binary for ${key}`);
    checkExamples(spec, scopes);
    const surface = scopes.map((scope) => (scope === "app" ? "npm" : "daemon")).join(" and ");
    const anchor = `${spec.name}-${surface.replaceAll(" ", "-")}`;
    rows.push(`| [\`${spec.name}\`](#${anchor}) | ${surface} | ${notes.join(" | ")} |`);
    details.push(
      `### \`${spec.name}\` (${surface})`,
      "",
      "~~~text",
      ...spec.usage.map((form) => `kitshn ${form}`),
      "~~~",
      "",
    );
    const own = flagsFor(spec, spec.scope);
    const extra = flagsFor(spec, "daemon").filter((flag) => !own.some((other) => other.name === flag.name));
    if (own.length) details.push(`**Flags**  ${own.map(flagLabel).join(", ")}`, "");
    if (extra.length) details.push(`**Daemon only**  ${extra.map(flagLabel).join(", ")}`, "");
    if (spec.subcommands?.length)
      details.push(...spec.subcommands.map((sub) => `- \`${sub.name}\` — ${sub.about}`), "");
    if (spec.examples.length) details.push("**Examples**", "", "~~~text", ...spec.examples, "~~~", "");
  }
  if (remaining.size) throw new Error(`Unknown commands in coverage: ${[...remaining].join(", ")}`);
  return [
    "<!-- Generated by scripts/generate-command-coverage.ts. Run pnpm run command-coverage to refresh. -->",
    "# Kitshn command coverage",
    "",
    "Select a command for its forms, flags and examples. The npm CLI and the daemon binary both run as `kitshn`.",
    "Each row covers one registry entry. Check the binary when a name has more than one meaning.",
    "",
    "The table describes possible effects. Access depends on the caller and target. See [how to follow an Ask or recover a lost response](../user/agent-guide.md).",
    "",
    "| Command, inputs and examples | Binary | Effect | Verification | Exclusions and limits |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "## Forms and inputs",
    "",
    "Replace placeholders such as `<code>` before running an example. An ellipsis marks repeatable input.",
    "The checks validate Kitshn arguments for each listed binary. They do not execute shell commands, check external configuration or contact a server.",
    "",
    ...details,
  ].join("\n");
}

const output = new URL("../docs/reference/commands.md", import.meta.url);
const args = process.argv.slice(2);
if (!args.length) writeFileSync(output, reference());
else if (args.length === 1 && args[0] === "--check") {
  if (readFileSync(output, "utf8") !== reference())
    throw new Error("Command coverage is stale. Run pnpm run command-coverage.");
} else throw new Error("Usage: pnpm run command-coverage [--check]");
