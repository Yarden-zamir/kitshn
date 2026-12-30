# Use kitshn from your terminal

The `kitshn` CLI does more than deploy. It runs an app of your recipe locally, keeps secrets off your disk, gives git a GitHub token, shares a dev server, calls kitshn tools, runs a build on another machine, moves files and text between your devices and lets local tools reach your cards. Each command calls an op under the same rule as the map: a Wire allows it, an Ask waits for approval (exit code `3` and an `/ask` link), or Kitshn refuses it. See [Choose the next action](agent-guide.md).

## Before you start

Use `kitshn.mjs` or `kitshn.tgz` from the [latest release](https://github.com/Yarden-zamir/kitshn/releases/latest), or the binary on a joined machine. Run `kitshn help <command>` for flags and examples without a login.

**Script compatibility.** Kitshn now exits with code `2` for extra arguments, repeated single-value flags, duplicate input keys and flags the chosen command ignores. Use an HTTP or HTTPS URL without embedded credentials for `--server`. Repeat `--env` and `--arg` with distinct keys. Use `--` before child commands with flags. Earlier versions could deploy every app when given `deploy web` or `deploy --check`. Use `kitshn deploy --app web` for one app and `kitshn check` to validate the recipe. Use a bare `kitshn deploy` only when you intend to deploy all selected apps.

Use `restart box --service api` and `rollback box --release r-41` to select a service or revision. Pass JSON to `op`. It prints JSON with or without `--json`. Use `tool call <tool> --arg key=value` for named tool arguments. On older installations, use `op --passkey` for a direct operation that needs a passkey. Put literal arguments after `--`, as in `kitshn run box -- df -h`. For shell syntax on Linux or macOS, use `kitshn run box --sh 'pwd; ls'`. The approval shows the line that `/bin/sh` will run.

```sh
export KITSHN_SERVER=https://kitshn.example.com
kitshn login
```

Each call says that it comes from the command line, and the version of its calls. It says nothing about your computer. If somebody uses a command line that is too old for more than a day, **Health** names them for an owner until three days after their last such call.

`kitshn skill show` prints the short agent guide. Add a task name, for example `kitshn skill show machines`. These public reads need no login. The joined binary defaults to the server in `machine.json`. In CI, use `KITSHN_TOKEN=<client id>:<secret>` or GitHub Actions OIDC.

### Check the free plan

If you control the top Room, open **Health** and find the Cloudflare plan at the end, or run `kitshn usage`. The CLI lists each daily allowance and how much you have used. The top five activities show the caller type, requests and rows read and written today (UTC). Each activity ranks by its largest share of a daily allowance. Use `kitshn usage --json` for the full report. With the analytics of Cloudflare, the report also says which Durable Objects of the account used the rows: the control plane of kitshn, the data of your Sites, and other Workers. A line with "about" is an estimate from samples. If a large part of the control plane has no cause, the report says how much.

**If you have the paid Workers plan, tell kitshn.** Cloudflare does not say which plan an account has, so kitshn takes the free one. Choose **Paid** under **Health → Cloudflare plan of this account**, or run `kitshn usage --plan paid`. You need control of the top Room. Then:

- kitshn no longer warns about the daily limits of the free plan. It still tells you when usage is far above your usual days.
- Health and `kitshn usage` say in one line what a month like today costs above the $5 of the plan. This is an estimate for the whole account, and your bill can differ.
- Events and builds may write 500,000 rows a day, not 50,000.

The setting changes nothing at Cloudflare. If Cloudflare still refuses requests as on the free plan, Health says so and offers to change it back.

In the JSON report, `operationUsage.since` gives the first UTC day of tracking. `operationUsage.lastUsed` lists each built-in operation and the last UTC day each source called it, including refusals. The sources are `map`, `cli`, `mcp`, `ci` and `kitshn` (including events, schedules and Site buttons). The first call from each source each UTC day is saved immediately. An empty object means no recorded call. A restore may still matter after months of silence.

If the service reports a daily limit, wait until the displayed local reset time (00:00 UTC). Machines reconnect automatically. The map and approval page check again while visible. Use **Try again now** after a plan change. Local apps can keep running, but expired access stays closed. Verify any outstanding change before repeating it. A generic 1101 error alone does not identify a daily limit.

### Find the browser login helper

`kitshn login` runs `cloudflared` for the browser sign-in. It finds it on `PATH`, in the data folder of a joined machine (the daemon downloads its own copy there), or in `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`. To use another copy, set `KITSHN_CLOUDFLARED=/path/to/cloudflared`.

## Find a card or Action

Use `kitshn whoami` to check your server and Member. Search by ID, label or host with `kitshn ls`. Use `kitshn ls --kind machine` to see which machines are online, else since when not, and their version. `--kind` also takes `site`, `page` and `vault`. For a Member or Room, `kitshn show` accepts its unique name or the printed `name (id)`. Use the ID to choose between duplicate names. A partial match is only a suggestion.

For a card called Groceries with a search Action, you could run these reads.

~~~sh
kitshn ls groceries
kitshn ls --kind action --json
kitshn show groceries
kitshn show groceries search
~~~

**`kitshn show <card>` answers the everyday questions:** its status, its machine, the live version with its date, the addresses, the Room and who has access. The same works for a machine.

~~~text
$ kitshn show photos
card  Photo library (photos)  Home (home)  Kitchen (box)
  Status        online
  Machine       Kitchen (box)  online  kitshn 3.2.1
  Live version  r-42  of 2026-12-20 10:12 UTC  commit 0123456
  Address       https://photos.example.com
  Room          Home (home)
  Access        2 people
                  Dana (dana)  control
                  Robin (robin)  view
~~~

It never opens a request. What you may not see is called hidden. If you see only a part of who has access, it says that others can have access too. A Site can also be open to everyone or to anyone who signs in, and the first line about the access says so. `--json` has the same facts, and `kitshn help show` lists their names.

Add `--cursor <number>` to repeat a list from the next page. A fresh list can change when the map changes. In the map, open the command palette and select the Action to review its inputs. In the terminal, press Tab after the Action name to see parameters and after `area=` to see any fixed choices.

GitHub Actions can use these commands with an existing repository Member. The CLI checks support through `/deploy/version` before requesting any state. If discovery is unavailable, keep the workflow on explicit IDs.

To review a detached Action on the map, run `kitshn draft groceries search area=dairy --detach`. Open the printed card link, then paste the generated command into the map palette with Cmd+K or Ctrl+K. The link contains only the card ID. Review the server, Member and inputs before submitting. The map uses the submitting Member’s access. For an existing approval request, share its Ask link instead. Keep free text, secrets and foreground work in the original client.

Discovery never runs the app. Running `kitshn do groceries search area=dairy` is a separate request that can have effects or need approval. If you know the exact ID and inputs, you can use `do` directly. Older servers that lack passive reads still accept direct calls. Use `kitshn inspect` on a joined machine for diagnostics.

## Check an operation

Run `kitshn ready` to list the checks this CLI knows. Check an operation by exact ID before you start it. Add `--json` for the decision, reason, requirements, next action and unconfirmed effects. The check never opens an approval or passkey prompt.

A check exits 0 for `ready` or `complete`, 1 for every other decision, and 2 for invalid arguments. For `complete`, the operation already succeeded. Do not repeat it.

~~~sh
kitshn ready exec.run kitchen
kitshn ready exec.forward kitchen 8080
kitshn ready wire.set menu alex --level use --until 2099-01-01T12:00Z
kitshn ready wire.delete wire-id
kitshn ready card.delete old-forum
kitshn ready release.activate menu revision-id --json
~~~

- **Session** checks machine access and the agent connection. The server cannot verify the route from your device. When offered, choose **Check again** on the machine Card or run `kitshn connection <machine>` separately. A relay response does not confirm execution. Never send command contents, keys or environment values to a readiness check.
- **Wire** checks the proposed grant or removal by Wire ID. Specify the level and either `--until` or `--permanent`. Use the same conditions and exact Member IDs as the intended `access grant`. For a recipient that you do not see, the answer says so, and only the request itself tells whether that Member exists. Use the Wire editor or `kitshn access` to review the exact terms and audience.
- **Deletion of a card** says what keeps the card, such as stored values or a link from another card, in the words of the deletion itself. Somebody who may not delete the card reads only that.
- **Activation** checks the original caller and the stored release plan. Continue the same revision in the original client. Never send a manifest or artifact to this check.

**Ready to attempt** reserves nothing. Execution checks authority again. If a check fails or the answer is unknown, resolve the missing condition before acting. Repeating a check has no effect on the operation.

For ordinary MCP clients, require the marker `_meta["kitshn.com/passive"] === 1` in `tools/list` on `state.read` and `state.readiness`, each for itself. Send only the listed fields. For example, use `{"_passive":true,"call":{"op":"exec.run","input":{"cardId":"kitchen"}}}`. Wire checks accept the normal `wire.set` or `wire.delete` input. Include the reviewed `impactId` beside `input` to detect a changed audience. A plugin without a check accepts only a Card ID and returns unknown for a visible Card. The connected-app catalog stays restricted.

Times are Unix milliseconds. `checkedAt` records the evaluation. A null `observedAt` means there is no target observation. Older servers can still offer passive target discovery. A missing readiness operation gives no evidence of permission.

## Review card access

Run `kitshn access journal` to see the Wires you can inspect, including inherited access. A partial view can omit grants. Check the caller and server before making a change.

For an Active Site, a full access report lists each named query’s required level and whether anonymous readers can run it. Review these separately from collection rules. The same information appears for current and proposed access in a Wire preview. Older servers may omit query details.

```sh
kitshn access grant journal alex --level use --op action.search --until 2099-01-01T12:00Z --preview
kitshn access grant journal dana@example.com --level view --until friday --preview
kitshn access edit wire-123 --require-passkey --preview
kitshn access revoke wire-123 --preview
```

Replace the example IDs and choose an end time. `--until` takes `3d`, `friday`, `"friday 18:00"` or an exact time with a time zone. With an email address, [the person can be new](cards.md#share-with-someone-who-has-never-signed-in), and `--preview` shows whom the address means in your view. Use `--permanent` only when access should have no expiry. A grant without `--op` covers every operation at that level. Repeat `--op` to name several operations. Name a repository in full, `repo:<owner>/<name>`, also when you do not see it. Site editor sign-in lets a named Member use their own access on a public Site through its login button. An operation filter alone does not grant that sign-in.

With personal sharing enabled, a grant to a Member ID, an edit and a removal need a confirmation. A share by address does not. Check the account, installation, recipients and effects. Replace `--preview` with the printed `--confirm <review>` on the same command. Without confirmation the CLI only shows the review. The value binds the change to this login and review. A changed review needs a fresh preview. Personal sharing does not accept `--intent`. Use the map to edit requirements the CLI cannot represent.

Keep the request ID printed before submission. After an interruption, run `kitshn requests sharing-status <id>` under the same login. If pending, resume with the same confirmed command. If committed, check `kitshn access <card>`. A missing or stale receipt cannot rule out a prior commit. Check current access before starting another change.

On older installations, remove `--preview` to submit one change. A new grant creates a separate Wire. Edits and revocations require the exact ID of a direct card Wire. Inherited Room Wires are read-only here. If the command fails after the commit because your view hides the Wire, ask a card controller to verify the result before retrying. If the Wire changed, look up access again. Finish and verify one change before requesting the next on the same target. A grant to one recipient can invalidate an outstanding Ask for another. Other Wires can still grant access.

## Verify and answer requests

This works once kitshn has [changed over to combined approvals](combined-approvals.md#how-kitshn-changes-over). Then run `kitshn login` and omit `--passkey`. Start your command and leave the terminal open. If it asks you to verify, open the printed link on any device where you are signed in as the same person. Check the installation, operation, effects and verification lifetime. Only verify a request that you started.

The command prints the link and ends with exit 3. Run it again after the approval, or [let it wait](#wait-for-an-approval). It repeats the exact operation once under the same login. If you change logins, stop waiting or lose the reply, check the request and target before running anything again. Stopping a wait does not undo an accepted change.

To review someone else's request, use the request and row IDs from your inbox. Choose one answer per row.

```sh
kitshn requests
kitshn requests read request-123
kitshn requests answer request-123 row-1 approve --confirm 3f9ab2c4d5e6f708
```

`read` prints what the page shows, with the whole command, and below it the command that approves exactly that. `--confirm` stands for what you read, in your login: nobody can read it for you, and if the request changes, read it again. Without it, `approve` prints the request and approves nothing. A script takes the value from `kitshn requests read <id> --json`, where each row has it as `confirm`. To say no, you need no value. If your version of kitshn does not know a part of the request, it says so and takes no approval. kitshn takes no approval of a command from an older command line, which does not show commands. Use `deny` to refuse the request. If the answer requires verification, follow the link and finish in your browser. Add `--json` for structured output. Acceptance confirms your answer only. Service tokens, machine credentials and GitHub workflows use their own approval paths.

## Call ops and handle approvals

Use the identity that the caller supplied. On a joined machine, `KITSHN_ATTEST` or `KITSHN_ATTEST_FILE` identifies an agent. Use `--as-machine` only with explicit authority to act as the whole machine.

```sh
kitshn op state.read
kitshn op jobs.list '{"cardId":"box"}'
kitshn tool list --json
kitshn tool call jobs.list --arg cardId=box
kitshn asks
kitshn asks show ask-123
kitshn asks cancel ask-123
```

- Use `--input -` for JSON on stdin. Explain the purpose with `--intent`. For `tool call`, omit this flag if you already supplied `_intent` in the input. A refusal or failure exits 1. Bad arguments exit 2.
- For a [local Worker deploy with assets](deploy-app.md#deploy-a-worker-locally-with-approval), use `kitshn deploy --app web --wait-for-approval 120`. One approval covers the code and its files.
- If the CLI prints an `/ask/<askId>` link and exits 3, share that link with the approver. `asks wait` exits 0 on approval, 1 on denial or expiry, 2 for no such Ask, and 3 while pending or when it cannot read the Ask. It hears of an answer at once. If `ask.read` gives no `holds: true`, such as from an older kitshn, a long wait checks less often instead, at most once a minute. Then [read the next action](#read-the-next-action).
- To request access for another Member, use `wire.set` with `wireId: null`. If your Wire requires approval for that operation, you can propose access beyond your own. The approver must hold the requested access. Replacing an existing Wire still requires you to hold the access yourself.
- For HTTP, POST JSON to `/op/<name>`. With a service token, supply `cf-access-client-id` and `cf-access-client-secret`. Use `x-kitshn-no-ask: 1` for background reads. For approval, send URI-encoded `x-kitshn-intent` and request a short window with `x-kitshn-ask-duration`. On `{ ok: false, askId }`, check `ask.read` before you retry. A visitor who did not sign in cannot ask for approval.
- One call takes at most 32 MiB of JSON, and at most 1 MiB on `/public/op`, where nobody signs in. A larger one gets 413. A file goes as raw bytes and has its own limit.
- For a JSON change over HTTP, send a unique `x-kitshn-request-id` such as a UUID. The map and CLI set it for you. If the reply is lost, check `kitshn op command.status '{"requestId":"your-request-id"}'` as the same Member. If the outcome is `ask`, use `kitshn asks wait <askId>` to check the decision before acting. For eligible Asks, the first eight distinct request IDs can recover the link. Save the link for file uploads, interactive sessions, machine joins and deployment onboarding. If `requestRecovery` is `unavailable`, keep the returned Ask link. A confirmed map change includes its original result. A committed command can still have work in progress. Check the Job or release for the target's report. A missing or unknown result can mean the target ran. Verify it before acting again. Receipts last at least seven days and never contain credentials.
- For MCP, use `kitshn mcp` over stdio or POST JSON-RPC to `/mcp`. Call `tools/list` and `tools/call`. Use `_intent` and `_duration` to explain a change and request a window such as `once`. Pass a unique `_requestId` for command recovery. Use the operation’s own `requestId` for organization and Site releases. Inspect `askUrl` even when `isError` is false. Use the CLI for raw files and Sessions. For a passkey, use the map. On older installations, you can also use `kitshn login --passkey` and `kitshn op ... --passkey`.

### Wait for an approval

One rule for every command: if it needs an approval, it prints the link at once and ends with exit 3. Nothing ran yet. **The same command again finishes it** after the approval. Nobody has to write a loop.

```sh
kitshn run my-box --wait-for-approval -- ./deploy.sh        # waits up to 5 minutes, then runs
kitshn vault set shop TOKEN --wait-for-approval 600 < token
export KITSHN_WAIT_FOR_APPROVAL=300                         # every command of this shell or agent waits
```

- **The link still comes first.** After the approval, the command sends exactly the same call once more. If nobody answers in time, it ends with exit 3 and the request stays open.
- **The number is optional.** The next word counts as the number only if it is one. The maximum is 86400 seconds, for each approval. A flag wins over the variable, and `KITSHN_WAIT_FOR_APPROVAL=0` does not wait.
- **An approval for a time** lets the command go on too. If an approval does not cover the call, the command shows the new link and stops.
- **Without the exit code.** The last line on stderr says `Waits for approval. Nothing ran yet.` With `--json`, stdout has one document with `state: "waiting"`, `askId` and `askUrl`.
- **A command that asks more than once,** such as a copy from one machine to another, says so. Let it wait, because a one-time approval of the first step is used up when you start it again.
- **A Job that starts by itself.** An approval can start a command with `--detach`. The command then never sends it again. With a wait it prints the Job.
- **`kitshn asks show <id|link>`** says what a request is about, its state and what to do next. It knows a request that several people decide for a week after its end. After that, its page in the browser still opens. **`kitshn asks cancel <id|link>`** takes back your request, or one about something that you control alone. If several people approve it, you can take it back until it runs, and every approval so far ends with it.

A timed decision grants access beyond the immediate request. Check its targets, operations and expiry. Revoke the grant from the decision to withdraw its Wires together. A separate Wire can still grant access. Revocation cannot recall data that a process already read.

### Propose one operation after a refusal

`refused: alex needs control on box (exec.run)` without an Ask link leaves nothing pending. For one hour of `exec.run` on `box`, check existing access and use the caller’s exact Member ID.

```sh
kitshn access box
caller=$(kitshn whoami --json | jq -er '.viewer.memberId')
kitshn access grant box "$caller" --level control --op exec.run --until 1h
```

If prompted, review the effects and append the printed `--confirm` argument. Replace `1h` with the exact end in the review, because `1h` counts from each run. If your Wire requires approval for `wire.set`, share the resulting Ask. If the proposal is blocked, no Ask was created. Ask a controller to grant that Member the same operation and expiry.

### Read the next action

```sh
kitshn op ask.read '{"askId":"ask-123"}' | jq '{state,nextAction}'
```

| Example answer | What to do |
| --- | --- |
| `{"state":"pending","nextAction":{"kind":"wait","onApproval":"startJob"}}` | Share the Ask link. Approval can start the Job. After a wait timeout, leave it pending. |
| `{"state":"pending","nextAction":{"kind":"wait","onApproval":"takesEffect"}}` | Share the Ask link. The access starts with the approval. |
| `{"state":"approved","nextAction":{"kind":"done"}}` | The access is in place, and `changeId` names the change. The same command again prints the text for each person and changes nothing. |
| `{"state":"denied","nextAction":{"kind":"stop","reason":"denied"}}` | Stop. Do not retry the same request. |
| `{"state":"approved","nextAction":{"kind":"followJob","cardId":"box","jobId":"job-123"}}` | Run `kitshn jobs logs box job-123 --follow`. |
| `{"state":"approved","nextAction":{"kind":"returnToClient"}}` | Return to the app or workflow that started the request. |
| `{"state":"approved","nextAction":{"kind":"verify","reason":"consumed"}}` | Inspect the target without resubmitting. Do the same if guidance is missing. |
| `{"state":"approved","nextAction":{"kind":"retryExact"}}` | Only the original client may repeat the unchanged call with the same artifact. |
| `{"state":"expired","nextAction":{"kind":"resubmit","reason":"changed"}}` | Something that the request decides on changed, and nothing ran. The original client sends the same call again and shares the new link. With an `askId`, wait for that request instead. |

`kitshn asks show` says it in words. A command that [waits](#wait-for-an-approval) does this by itself. It prints the new link and waits until its first time limit. `kitshn asks wait` follows the new request, but it has no call that it could send again.

## On a joined machine

To set up a host, follow [Add a machine](machines.md). The map command installs both services. A bare `kitshn join` only registers the machine.

For `status` and `mesh`, select the daemon with either `--socket` or `--data`. An explicit selection overrides `KITSHN_PLUGINS_SOCKET` and prevents fallback to the group socket. On Windows use `--socket`. For `status`, use `--config` to select the matching `machine.json` when the daemon belongs to a different machine.

For `state`, `inspect`, `plugins` and `ops`, use `--socket` or `--data` only when an attested caller cannot read `machine.json` and calls through the daemon. On Windows use `--socket`. Direct calls reject either flag.

Use `kitshn state` for the map, `kitshn inspect box` for diagnostics, `kitshn plugins` and `kitshn ops` for discovery, `kitshn ops <name>` for the input of one operation with an example, and `kitshn status` for the daemon. An operation that takes a file stands in `kitshn ops` with its command, `kitshn op <name> --body <file>`. `kitshn mesh` lists local URLs such as `http://photos.kitshn.localhost:4783/`. Every local user can borrow the machine’s access. On shared machines, set `KITSHN_MESH_PORT=off` in the daemon service and restart it.

For `kitshn skill show [guide]`, the CLI reads from `KITSHN_SERVER` or the joined machine’s server. The standalone CLI also carries the package guides. Without a connection, the native CLI can show the installed entry guide and tells you which details need a connection.

On a joined machine, `kitshn skill install` fetches the entry guide from that installation and links both `~/.claude/skills/kitshn` and `~/.agents/skills/kitshn` to one global copy. The daemon checks for changes when it connects, then hourly. A failed read preserves the last copy. Network retries start after five minutes and back off to an hour. If the server has no guides, the daemon waits for the next connection.

To tell agents in a Git repo about kitshn, run `kitshn skill install --repo`. Commit both `.claude/skills/kitshn/SKILL.md` and the relative symlink `.agents/skills/kitshn`. The file only points to `kitshn skill show`, so it never gets old. If you already maintain a skill at either path, kitshn stops. Inspect it before moving it aside. `kitshn skill check` checks the links, compares the global copy with the installation, and names a whole copy that an earlier kitshn left in the repo.

## Tab completion

Set it up once:

```sh
kitshn completion install
```

It works in each new shell, and prints the line that turns it on in the open one. It takes your shell: zsh, bash, fish or PowerShell. Name another one after it, such as `kitshn completion install fish`. fish and bash-completion get a file of their own. Else it adds one marked block to the start file of your shell. It says which file it changed and how to take it out. Shells start as fast as before, and an update of kitshn needs nothing.

To load it by hand, run the line of your shell, or put it in its start file:

```sh
eval "$(kitshn completion zsh)"
eval "$(kitshn completion bash)"
kitshn completion fish | source
kitshn completion powershell | Out-String | Invoke-Expression
```

Tab offers what can come next: commands in groups, the flags that the line does not have yet, `--` before a command, and paths. After `--` your shell completes the command itself.

Once you are signed in, Tab also knows your machines, cards, Actions, Rooms, stores and operations. Type a part of the title or the ID, in any case: `kitshn logs climb` finds the card Climbing Log and writes `climbing-log`. Where Tab writes a name, the command takes it, the title or the ID. If two have the same name, Tab writes their IDs, and a command stops and names both. A name costs a command two more calls to kitshn, so give scripts the ID. `kitshn op` and recipes take only IDs.

The first Tab asks kitshn. If that takes longer than 1.5 seconds, it says so and the names are there for a later Tab. After that, Tab answers from a private file in your cache folder, and a second process reads the names again for the next one. So a new card shows up one Tab later. The file holds names, kinds and the declared inputs of Actions. Members, key names, Jobs, Wires and requests are never kept, so each of those Tabs asks kitshn, for at most 1.5 seconds. After another login, another server or a logout, the old names are gone. Tab reads no secret, opens no request and asks for no login.

If there is nothing to offer, zsh says why: you are not signed in, kitshn does not answer, or you may not read the names.

## Keep secrets off your disk: `kitshn vault`

Any card can hold secrets and plain values. Name a store by card id or title. If titles match, a vault (`values_meta`) takes priority.

```sh
kitshn vault list
kitshn vault list personal    # key names only
kitshn vault run shared,personal -- npm run dev
```

`vault run` injects every key into the command’s environment. Later stores win. It forwards Ctrl-C and exits with the command, even if a child still holds stdout. Pipes, files and CI logs mask secrets, including URL, base64 and JSON forms. Terminals, plain values and secrets under four non-space characters get no mask.

`vault run` stops before the command when a store sets a variable that changes how programs start, such as `PATH`, `BASH_ENV`, `NODE_OPTIONS`, `LD_*` or `GIT_SSH_COMMAND`. It names the key. Credentials such as `GIT_TOKEN`, `SSH_PRIVATE_KEY` or `DOCKER_PASSWORD` pass. If you want such a key, name it: `kitshn vault run personal --allow NODE_OPTIONS -- npm test`.

This stops names that kitshn knows. Any program can read a variable of its own, so whoever may write to a store is still somebody whom you trust with the commands that take it. The address of a package registry, such as `NPM_CONFIG_REGISTRY`, passes too, because a private registry needs it. So whoever may write to a store that a build takes chooses where its packages come from.

### Protect GitHub Actions logs

In GitHub Actions, kitshn registers secrets with `::add-mask::` on stderr. If a tool prefixes or redirects stderr, set `KITSHN_NO_GH_MASK=1` to prevent those lines from exposing credentials. `vault run` still masks piped output.

If a log exposes a credential, have an authorized owner remove the logs and rotate the key.

```sh
kitshn op github.delete_run_logs '{"cardId":"repo-card","runId":123456789}'
kitshn do keys rotate_token
```

### Read, write and remove one key

```sh
kitshn vault get personal GITHUB_TOKEN | gh auth login --with-token
printf %s "$NEW_TOKEN" | kitshn vault set personal GITHUB_TOKEN
kitshn vault delete personal OLD_KEY
```

`set` reads the value from stdin only, so it never shows in `ps` or your shell history. It cuts one trailing newline; `--raw` keeps it.

### Store a secret from the clipboard

Run only the line for your system.

- macOS — `pbpaste | kitshn vault set personal API_TOKEN`
- Wayland — `wl-paste --no-newline | kitshn vault set personal API_TOKEN`
- X11 — `xclip -selection clipboard -out | kitshn vault set personal API_TOKEN`
- Windows PowerShell — `Get-Clipboard -Raw | kitshn vault set personal API_TOKEN`

Run `kitshn access personal` to see direct and inherited access. Anyone with effective `control` covering `secrets.read.API_TOKEN` can read it, subject to the Wire’s conditions. A partial view can hide readers.

### Read a vault while kitshn is unreachable

A vault can opt in to an offline cache: set `offlineCacheTtl` (such as `24h`, at most `30d`) in its `values_meta`. While kitshn answers, `vault get` and `vault run` always read it live, so a revoked Wire or a rotated value applies at once, and keep a copy for that long. Only when kitshn cannot be reached (no network, DNS, connection or a timeout) do they use the copy, and they say so on stderr. Each key keeps its own time, so reading one key never keeps another longer: offline, `vault get` gives only keys that you read online before, and `vault run` needs an earlier `vault run` of the same vault. A key that you read with a passkey or an approved Ask is never cached. A refusal, an Ask or any other answer of kitshn deletes the copy, as do `vault set`, `vault delete` and turning the TTL off. The copy is encrypted under a key in your OS keychain (macOS Keychain, Secret Service on Linux, DPAPI on Windows); with no keychain tool there is no cache. A service token or a `kitshn login` gets a cache of its own; a GitHub Actions run gets none. On a machine, the daemon reads the copies of its own token again each time it connects.

## Git over HTTPS with no saved token: `kitshn git-cred`

For a GitHub repo that has a `repo` card, git asks kitshn for a short-lived token each time it needs one. No personal access token is kept on the machine.

```sh
git config --global credential.https://github.com.helper '!kitshn git-cred'
git config --global credential.https://github.com.useHttpPath true
```

`useHttpPath` makes git send the repo path, so kitshn can find the card. The helper above gives read access. To push, use `'!kitshn git-cred --write'`, which needs `control` on the `repo` card. A remote with no `repo` card gets no answer, so git falls through to its next helper. If an earlier helper (such as `osxkeychain`) already holds a GitHub token, clear it first or reset the list with an empty `credential.https://github.com.helper` entry before adding `!kitshn git-cred`.

## Run an app on this computer: `kitshn try`

```sh
kitshn try                          # the only app of kitshn.recipe.ts, on a free port
kitshn try --app api --port 8787    # one app of several
kitshn try --check --no-build       # Site or Worker only, skip its build and check the route
```

`kitshn try` runs one `compose`, `cfApp` or `site` app on `127.0.0.1`. By default it calls no kitshn server. With `--server` it checks the stored recipe for warnings. It removes what it made when it stops. Env values come from `.env.local` and `--env KEY=VALUE`.

The map importer and `try` use the same file syntax. Quote a value to keep a literal `#` or a line break. Outside quotes, `#` starts a comment. Double quotes support `\n`, `\r`, `\t`, `\"` and `\\`. The last assignment wins. The map warns before importing only valid assignments. A local run stops on invalid assignments to avoid starting with incomplete settings. Values supplied through `--env` are literal overrides.

- For an Active Site, [`--upstream http://127.0.0.1:5173`](active-sites.md#try-it-locally) skips the Site build and serves Vite with the local API.
- Otherwise a `site` or `cfApp` with `build` runs that command first. The run stops if the command fails. `--no-build` skips it. Compose always builds and rejects this flag before starting Docker.
- A `site` or `cfApp` runs in `wrangler dev`. The first run downloads wrangler, which can take minutes, and pages wait for it.
- When a deploy bundles the Worker (a `.ts` entry, a `build`, `assets`, `kv` or `durableObjects`), `try` does too, with the same esbuild and checks.
- The Worker gets the bindings of its deploy: `ASSETS` for the assets folder (with `runWorkerFirst`), each `kv` namespace, and each Durable Object class on SQLite. Every env value is a secret binding, so wrangler does not print it.

Known limits of a `cfApp` in `try`: KV and Durable Object data goes when `try` stops. Crons do not fire. No Access stands in front, so the Worker gets no `KITSHN_ACCESS_*` values. An env value that holds all of `'`, `` ` `` and `"` fails, because wrangler cannot read it.

## Share a dev server for a while: `kitshn share <port>`

```sh
kitshn share 5173                      # only who the machine's Room already lets in, for 1 hour
kitshn share 5173 --ttl 15m --public   # anyone with the link, for 15 minutes
```

The temporary card inherits the machine’s Room unless you pass `--room`. Choose a joined machine with `--machine`. Ctrl-C or expiry deletes the card. The public Wire expires on the server even if the CLI dies. In that case, check the map for a leftover card.

Use `kitshn share 5173 --wait-for-approval 120` to wait up to 120 seconds per step, because each step can ask. If the CLI exits with approval pending or loses the reply, check the Ask, Activity and the card before starting another share. No cleanup timer runs after exit.

### Address and lifetime

The default machine is this joined machine, else the only online machine. The address defaults to `<port>-<machine>.<zone>`. Override it with `--hostname`. The default lifetime is one hour, with a maximum of seven days. A card that waits for approval can remain on the map.

## Call kitshn tools: `kitshn tool` and `kitshn mcp`

The MCP tools of kitshn are the ops that take and give JSON. See [Call ops and handle approvals](#call-ops-and-handle-approvals) for shell examples.

Each `--arg key=value` sets one argument. Its value is a JSON literal (`true`, `3`, `["a"]`) or else text. A tool error exits 1, and an Ask prints its `/ask` link and exits 3.

To give a local MCP client (an editor or coding agent) the same tools, add one server to its config:

```json
{ "mcpServers": { "kitshn": { "command": "kitshn", "args": ["mcp"], "env": { "KITSHN_SERVER": "https://kitshn.example.com" } } } }
```

`kitshn mcp` uses your `kitshn login` or `KITSHN_TOKEN` and reads it on each call. When your login expires, tool calls fail until you run `kitshn login` again in a terminal; the client needs no restart.

On a joined machine, `kitshn mcp` is the one MCP server that an agent needs. Its catalog holds every tool of kitshn and two tools of the machine: `local_mesh_list` lists the cards of the loopback mesh, and `local_mesh_fetch` sends one HTTP request to one of them. Both use a socket of the daemon, so they also work with `KITSHN_MESH_PORT=off`. Only where that socket is missing, as on Windows, do they need the mesh.

## Keep services and Actions running on this machine: `kitshn apply`

Use `kitshn apply` for local `service` and `cardActions` apps. A service requires `exec.run` or full `control` on the machine. An update of kitshn does not touch a running service. After a reboot, a crash or a manual restart of the daemon, repeat `apply` for a service that reports `needs-env`.

```ts
import { action, cardActions, defineApps, secret, service } from "kitshn";

export default defineApps({
  sync: service({ command: ["rclone", "sync", "remote:", "/srv/sync"], restart: "always", env: { TOKEN: secret.string() } }),
  chores: cardActions({
    actions: { tidy: action({ title: "Tidy", level: "control", run: () => ["tidy.sh"], trigger: "login" }) },
  }),
});
```

```sh
kitshn apply --dir ~/dotfiles
kitshn apply --app sync --machine vps-1
```

### Find the service and restore its environment

Each app goes to the card that the recipe names in `card`, else to the card of the machine whose name is the app key: a service card for a `service` app, a card with only Actions for a `cardActions` app. When there is none, `apply` makes it in Private. Any other card of that machine with that name stops the apply, so it never takes over a card that is not the app's: give the app its `card`. `restart` is `always`, `on-failure` (default) or `never`; after an exit the daemon waits 1 s, doubling to 1 min, and starts over after a run of a minute. The daemon keeps the env of a service in memory only. An update of kitshn hands the running service and its env on, so it goes on (on Windows it restarts). After any other restart of the daemon, a service that has an env waits (`needs-env`) until the next `kitshn apply` instead of starting without its secrets. A service sees a change of the login settings of its card only at its next start. Read the output with `kitshn op service.logs '{"cardId":"<card>"}'`. Other apps go with `kitshn deploy`.

## Run a command and check its Job

Find the machine with `kitshn ls --kind machine`. Use its name or Card ID. The caller needs `control` for `exec.run`. The command runs as the daemon’s OS user. On Linux or macOS, check the account and working directory with `kitshn run box --sh 'id -un; pwd'`. `--as-machine` changes the caller identity in kitshn. It cannot select another OS account.

```sh
kitshn run box --timeout 60 -- uptime
kitshn run box --json --timeout 30 -- uname -s
kitshn run box --cwd /srv/app --detach -- make build
kitshn jobs box
kitshn jobs logs box job-123 --follow
kitshn jobs attach box job-123
kitshn jobs stop box job-123
```

`kitshn jobs <card>` names the machine of each run, if you may see that machine, and the commit that a run builds, if you may see the commits of the app.

### Run a whole script

```sh
kitshn run box --script deploy.sh -- staging
make-script | kitshn run box --script -
```

The script goes to a Linux or macOS machine as it is, so you quote nothing. Its first line decides the program, as when you start the file yourself, for example `#!/usr/bin/env python3`. Without such a line, `sh` runs it. The program takes one argument there, as on Linux. For more, write `#!/usr/bin/env -S python3 -u`: macOS takes them by hand also without `-S`, and kitshn does not. Words after `--` are its arguments.

- **Approval.** The request shows the whole script, and the approval counts for exactly this one.
- **Input.** The script can read stdin, as a command can. With `--script -` it gets none, because stdin is the script.
- **What stays.** The script is a file that only the user of the daemon can read, and it goes when the program ends. The list of processes shows its name and its arguments, and never what is in it. The request keeps the script, as it keeps a command.
- **Limits.** 64 KB of text and 2,000 lines. Copy a larger one with `kitshn cp` first. It does not go with `--sync` or `--sh`.

### What a command finds

On Linux and macOS a command, an Action on the machine itself, a service and an event find the programs of your login shell. Its folders come after those of the system, so a program that the system has too stays the one of the system, such as the old `bash` of macOS. `kitshn` is always the program of the daemon.

- **You installed something.** A command finds its folder after `kitshn service restart` on the machine, or at once with the full path of the program. Without that, kitshn asks your shell again once a day. A running service gets it at its next start.
- **A folder is missing.** Only you and root may be able to write to it. kitshn leaves out a folder that others can write to.
- **Slow shell files.** After 10 seconds kitshn stops and keeps the last folders. Leave out slow parts while `KITSHN_READS_PATH` is set, for example `[ -n "$KITSHN_READS_PATH" ] || start-slow-things`.
- **Another `kitshn` in your terminal.** `kitshn status` names an old copy that your terminal finds first, and how to remove it.

`run` streams stdin and output. Use `-n` for no stdin or `--json` for bounded output without stdin. With streaming, `--timeout 60` closes the Session after 60 seconds, and the machine stops the command then. It does the same when the Session gets lost. The message names the Job, so you can see how it ended. This also works with `--sync` and `kitshn do`.

Right after a join, a machine is connected some seconds before Cloudflare has its address. `run`, `ssh`, `cp` and every other command that opens a Session then wait up to 30 seconds and say so once on stderr. When a connected machine does not answer for another reason, they wait up to 10 seconds. This wait counts for `--timeout`. Nothing starts twice: kitshn repeats only a connection that no machine answered.

With `--json` the machine enforces the timeout. Use `--secrets build-keys` to inject a store. As with [`vault run`](#keep-secrets-off-your-disk-kitshn-vault), a key that changes how programs start stops the command, unless you name it with `--allow`. Avoid secrets in arguments.

`run --detach` returns a Job ID. The command keeps running after the client disconnects and has no kitshn time limit. Omit `--timeout`. `jobs logs --follow` prints the output until the Job ends and exits with the code of the command. It waits while the machine or the connection is away, and goes on where it stopped. Without `--follow`, a machine that does not answer for 30 seconds ends the command with an error, and you can run it again. 255 means that kitshn refused or cannot tell the end, and 3 that it needs an approval.

A Job is `queued`, `running`, `succeeded`, `failed`, `canceled` or `lost`. `lost` means that the machine restarted and found the process gone. The command may have finished, so check before you repeat it.

Whoever sees a card sees its Jobs, and you always see the ones that you started. Access to the machine alone shows no Job of an app on it. If somebody needs those, share the app with them.

`--notify` pushes to your devices when the Job ends, unless you muted Jobs. For an agent or a machine, it pushes to the person who joined that machine. The command says when it reaches no device.

| Task | Example |
| --- | --- |
| Check the Session route without executing a command | `kitshn connection box --json` |
| Build a local folder remotely and copy back the result | `kitshn run box --sync --out dist -- make build` |
| Open an SSH session with a short-lived certificate | `kitshn ssh box` |
| Forward a loopback port or connect to a TCP card, both at the local port that the command prints | `kitshn forward box 8080` or `kitshn connect game` |
| Copy a folder or send a file to the inbox | `kitshn cp box:/srv/logs ./logs` or `kitshn send report.pdf box` |
| Queue a file in R2 until the machine returns | `kitshn send report.pdf box --offline --ttl 1d` |
| Publish a file or folder | `kitshn publish report.pdf` |
| Give a page another address | `kitshn address report trip.example.com` |
| Authenticate GitHub over HTTPS | `git config credential.https://github.com.helper '!kitshn git-cred'` and `git config credential.https://github.com.useHttpPath true` |
| Pass text once between devices | `kitshn clip --once` then `kitshn paste` |
| Sign on another machine | `kitshn ssh-agent --target box -- git commit -S` |

## Publish a file or folder: `kitshn publish`

```text
$ kitshn publish ./dist
https://report.example.com
New page "report" in Private. 2 people can open it.

$ kitshn publish ./dist
https://report.example.com
Version 2 of "report".
```

Publish the same path again to update its page. Another folder with the same name gets a page of its own at the next free address. This machine remembers which page belongs to which path, under `~/.local/state/kitshn/pages` or `$XDG_STATE_HOME`.

| You want | Use |
| --- | --- |
| Another Room than Private | `--room Team`. If you cannot see Private and exactly one other Room is visible, the page goes there, unless everyone can open it. |
| A page that anyone can open | `--public`. It picks a Room that everyone can open already and never changes access. |
| Another name and address | `--name "Trip report"` |
| A second page from the same path | `--new` |
| A new version of a page from another path or machine | `--to report.example.com`, or its Card ID or name |
| Output for a script | `--json` |

Without a domain of your own, the address is `report.<account>.workers.dev`. See [Publish without a domain](infrastructure.md#publish-without-a-domain).

To choose the address yourself, publish first and then change it. The first command prints the name of the page, here `report.pdf`. If you may not use that domain yet, the second command [asks for it](infrastructure.md#add-a-publishing-domain) and goes on after the yes:

```sh
kitshn publish report.pdf
kitshn address report.pdf trip.example.org
```

A folder with `index.html` becomes a site. The address of a folder without it shows a list of its files. A project with `dist/index.html` publishes `dist/`. Markdown becomes a styled page. Any other file opens at its address. Hidden files, links and `node_modules` stay out, and the command names what it left out. A page takes up to 500 files. Use a [Site recipe](deploy-app.md) for more, and for headers or an Active Site.

`--json` answers for a live page:

```json
{"state":"live","change":"new","page":{"id":"report-1","name":"report","room":"Private"},"address":"https://report.example.com","version":1,"viewers":{"everyone":false,"people":2},"leftOut":[".env"]}
```

`state` is `starting` until the address answers. `change` is `new`, `updated` or `none`. While it waits for an approval:

```json
{"state":"waiting","page":{"id":"report-1","name":"report","room":"Private"},"address":"https://report.example.com","version":null,"viewers":null,"leftOut":[".env"],"askId":"ask-123","askUrl":"https://kitshn.example.com/ask/ask-123"}
```

### When a page needs an approval

The command prints the request link and exits 3. Run the same command again after the approval, or [let it wait](#wait-for-an-approval). One request covers the page, its address, exactly these files and who can open it. The approver can also allow new versions for a day. Then the command asks again only when somebody can open the page who could not at that approval and whose access the same approver did not approve too, or when the page got another address. If the page changes while the request waits, the request ends and the command sends a new one. **Revoke now** on the request and Lockdown both end the day.

### When something goes wrong

- **Lost connection or stopped command.** Run the same command again. It continues with the same page.
- **Declined request.** The same command sends a new request.
- **No file arrived.** The Card, `kitshn show` and the address say "No file has arrived yet." If you may publish to it, they also say how. A new page that never got its files leaves the map once every request and approval for it is over. Each one lasts a day. Undo in History brings the Card back. kitshn keeps a Card that somebody changed, and one that needed no approval.
- **The page is gone.** Somebody deleted its Card after it was live, or you can no longer see it. Make another one with `--new`.
- **A workflow run.** It remembers no page, so name one with `--to`.

## Give a page another address: `kitshn address`

```text
$ kitshn address report trip.example.com
https://trip.example.com
The page "report" has a new address. https://report.example.com no longer answers.
```

Name the page by its Card ID, its address or its name. **The old address stops answering at once**, and nothing else about the page changes. Of several addresses, the command replaces the main one, which is the first, and keeps the others. `kitshn publish` keeps the new address from then on.

It asks like `kitshn publish`: the request names the address that comes and the one that stops, the command exits 3, and the same command finishes after the approval. If somebody changes the page while the request waits, the request ends and the command sends a new one. With `--json`, `previous` holds the old address, and `state` is `starting` while kitshn still connects the new one.

The command changes the page once, also after an approval for a longer time. If somebody gives the page another address in the meantime, it says so and leaves that one. If you name the page by an address that no page has any more, but a page already has the new one, the command changes nothing and names that page. With `--json`, `notFound` then holds the address that you gave.

It refuses these before anybody is asked:

- **An address that another card has.**
- **An app from a recipe.** Its next deploy would set the old address again, so change the recipe. The command cannot recognize an app with the key `site` that somebody deployed from a computer, because it looks like a page.
- **A page whose last version still connects.** Try again in a minute. If it stays like this, look at Health on the map.
- **A page from kitshn 2 that still holds its address through the import.** That address would not stop. Open the Card on the map, remove its capability `kitshn2`, then run the command again.

## Run a build on another machine: `kitshn run --sync`

```sh
kitshn run gpu-box --sync --out dist -- make build
kitshn run gpu-box --sync --dir ./model --cwd train --out checkpoints -- python train.py
```

It sends a copy of the folder (default: the current one) to a new scratch folder on the machine, runs the command there with its output streamed to you, copies each `--out` path back, and deletes the scratch folder, also after a failure or Ctrl-C. In a git repo it sends the files that git shows, without the ignored ones; elsewhere it sends every file but `.git` and `node_modules`. The command gets no stdin, and the machine needs `sh` and `tar`.

Without `--out`, a run is one `exec.run` call; with `--out`, it is two. Each run of the same command makes the same calls, so after you approve an Ask `once`, run the command again and it goes through.

## Log in to a machine: `kitshn ssh`

```sh
kitshn ssh gpu-box
kitshn ssh gpu-box -- uptime
```

Omit the username. kitshn issues a short-lived certificate only for the daemon’s non-root OS account. Both `user@machine` and `--user` must match that account. A different user or `root` fails before approval. To check another account’s login, use an authorized session for that account.

SSH is optional. `kitshn run` and `kitshn cp` work without it. For a shell you need `control` for `exec.ssh` on the machine card.

1. Install the OpenSSH client (`ssh` and `ssh-keygen`) on your computer.
2. On the target, check `kitshn status`. The OpenSSH server must accept connections on `127.0.0.1:22`. The tunnel needs no public SSH port. kitshn signs in from the machine itself, so the server has to run on the machine, and not in a container behind a published port. One in a container answers `Permission denied (publickey)`.
3. Run the setup command from the map or status output on the machine, as root, as a user with `sudo`, or on Windows in an administrator PowerShell. This makes the system SSH server trust kitshn’s SSH certificate authority. Each machine has an authority of its own. Repeat the step if it changes: Health lists the machines that need it, with the command for each. Where the daemon user has `sudo` without a password, the first command in Health does it from any computer. The second one names the data folder of the daemon, so it works for each user with `sudo` and for root, who can leave out the word `sudo`. Until then, `kitshn ssh` is refused there, and `kitshn run` and `kitshn cp` go on.
    - kitshn cannot see a certificate authority file of your own. If your SSH server uses one, replace the line of kitshn in it with the one in `ssh-user-ca.pub`, then reload the server. Until then, a login there ends with `Permission denied`.
    - Two accounts of one computer that are two machines in kitshn need a file of your own with the lines of both. `kitshn ssh install` keeps only the last one.
   - If a separate administrator performs setup, use a trusted kitshn binary and run `kitshn ssh install --data "<daemon-data-folder>"` with administrator privileges. Use the absolute path to the daemon user’s [data folder](machines.md#what-stays-on-the-machine) that contains `ssh-user-ca.pub`. On Linux, the default is `/home/<daemon-user>/.local/share/kitshn`.
4. Run `kitshn ssh gpu-box -- whoami` from your computer. A matching certificate authority file alone cannot confirm that the server accepts a login.

## Run a named command of a card: `kitshn do`

```sh
kitshn do nas backup
kitshn do riffle migrate step=14 --detach
```

An Action is a command that a recipe or `actions.configure` gave a card, such as a machine or a Compose app. You run it by name with typed params, and never send the command itself. An Action can also run on a UTC cron schedule. See [Card Actions](actions.md).

## Resume a regular file with `kitshn cp`

`kitshn cp archive.zip box:/srv/backups/` copies one file into a folder, and `kitshn cp a.txt box:/tmp/b.txt` makes the file `b.txt`, as `cp` does. A `/` at the end always means a folder. Without it, the file goes into a folder that is there already, else it gets this path. kitshn makes missing folders. A folder that you copy always goes into the folder that you name.

When the connection breaks, or the machine updates or restarts, the copy waits a moment and goes on by itself from the last verified byte. Each try checks access again, and never asks for a new approval. After six tries in a row that bring nothing new, about a minute, it stops and says why. Repeat the same command later to go on from there. Use a current daemon on each machine.

A connection can also go silent without breaking. The copy notices that after 90 to 120 seconds.

At the end you see the size, the time, the speed and the route:

```text
Copied archive.zip -> box:/srv/backups/ (1.2 GB in 98.4 s, 12.2 MB/s, through the tunnel)
```

The receiver keeps partial files in a private `.kitshn-cp-v1` folder beside the destination. The sender checks the partial file’s SHA-256 against the same bytes in the source. A matching prefix saves sending those bytes again. A changed file or damaged prefix starts a fresh copy. The receiver checks the full length and SHA-256 before replacing the destination atomically. If the final reply was lost, repeating the command verifies an already complete file.

A new copy of the same file takes over the partial file of one that received nothing for 5 seconds, and ends that one. Two copies that both still move never share a file: each writes its own.

To see where a slow copy waits, put `KITSHN_SESSION_DIAGNOSTICS=1` in front of the command. It prints one line of JSON for each Session on stderr. `creditWaitMs` is the time that this computer waited until the other side took more bytes. The line holds no names, paths or contents.

Each new staged copy clears inactive partials older than 24 hours and keeps at most 15 previous partials. Folders and symbolic links still use tar and start over.

## On the same network

Copies, commands, terminals, `kitshn ssh` and deploys go straight to a machine on the same network. Nobody sets anything up. `kitshn cp` says at the end `directly on your local network`. When the direct route does not answer or breaks, the tunnel takes over. The rights are the same on both.

- **Why does it use the tunnel?** `kitshn connection box` names a machine without its update, or one that is switched off. Else both must be in the same Wi-Fi or Ethernet. A VPN on one of them changes nothing about that, unless it closes the local network. The last line of `kitshn cp` says which way it really took.
- **It never knocks on other networks:** kitshn dials a local address only if it lies in the network of your own Wi-Fi or Ethernet, never one behind a VPN.
- **Questions of macOS:** the machine may ask once whether kitshn may take incoming connections. A tool that starts kitshn for you can be asked for the local network. Without an answer, the tunnel does the work.
- **Who can reach it:** kitshn tells the local addresses only to a caller who gets a Pass for the machine at that moment. The machine opens a port only for that caller, and closes it once the caller is in.
- **Switch it off:** open the machine on the map and set **Local network** to **Off**. On the machine itself, set `KITSHN_LOCAL_NETWORK=off` in the environment of the daemon, as for [the mesh](#reach-your-cards-from-local-tools-kitshn-mesh).

The `kitshn` from npm uses the tunnel. Only the installed one can go straight to a machine.

## Send a file to a machine: `kitshn send`

```sh
kitshn send ./photo.jpg laptop
kitshn send ./report.pdf laptop --name q3-report.pdf
```

The file goes into `~/Downloads/kitshn-inbox` on the machine, and the machine shows a desktop notification. Without `--offline`, the machine must be online: the bytes go straight to it over a Session and are never stored on the way. A file with a taken name gets `-1`, `-2`, and so on, so no file is overwritten. The machine checks the size and the SHA-256 of the file and drops a file that does not match.

`kitshn send` calls the op `beam.send` on the machine's place card. It runs no shell and writes only into the inbox. To let a friend send you files and do nothing else, give them a Wire to your machine with `ops: ["beam.send"]`. To use another inbox folder, set `KITSHN_INBOX_DIR` for the daemon of the machine.

### Send to a machine that is offline: `--offline`

```sh
kitshn send ./slides.pdf laptop --offline            # waits in kitshn for 7 days
kitshn send ./build.zip laptop --offline --ttl 1d    # 1h to 14d
```

kitshn keeps the file in its R2 bucket until the daemon of the machine connects. If the machine is online, it takes the file at once. The daemon checks the size and the SHA-256, puts the file into the same inbox with the same notification, and only then tells kitshn to delete its copy. A file that the machine does not take before `--ttl` ends is deleted.

A file is at most 100 MB. A machine holds at most 32 waiting files and 500 MB in total.

`--offline` calls another op, `files.drop_offline`, also at `use` on the place card. So a Wire with `ops: ["beam.send"]` sends only to a machine that is online, and never stores a file in R2. To let a friend also send while you are offline, use `ops: ["beam.send", "files.drop_offline"]`.

## Copy text between your devices: `kitshn clip` and `kitshn paste`

```sh
printf %s "$TOKEN" | kitshn clip --once   # on the laptop: stdin, gone after the first paste
kitshn paste | gh auth login --with-token # on the VPS

kitshn clip                               # no stdin: the clipboard of this computer
kitshn paste --copy                       # print the text and put it on this computer's clipboard too
```

The text stays only in the memory of kitshn, never on a disk, in History, in a log or on an `/ask` page. It is gone after `--ttl` (default `2m`, from `5s` to `15m`), when kitshn restarts, or after the first paste with `--once`. `clip` never prints the text. `paste` prints its exact bytes with no newline, and exits `1` when the clipboard is empty or expired. The text is at most 256 KiB.

- Without a machine, the clipboard is your own: every device that you log in on reads it, and nobody else does. It needs no Wire.
- `kitshn clip --to <machine>` and `kitshn paste --from <machine>` use the clipboard of that machine (`--card <id>` names its place card). It needs `use` on the place card, so a Wire with `ops`, an Ask or a passkey gates it like any op.
- `kitshn clip --clear` deletes the text now. `kitshn paste --clear` deletes it after the read.
- `--json` prints the op answer instead.

During a Pause, `clip` and `paste` are refused, but `clip --clear` still runs. A local clipboard needs `pbcopy`/`pbpaste` on macOS, PowerShell on Windows, and `wl-copy`/`wl-paste`, `xclip` or `xsel` on Linux. A pipe needs none of them.

## Sign with SSH keys of another machine: `kitshn ssh-agent`

A VPS or a scratch machine can log in with SSH and sign git commits with a key that stays on your home machine. The VPS holds no private key.

On the home machine, make a key that its daemon signs with, or point the daemon at an agent that you trust:

```sh
kitshn ssh-agent init                 # prints the public key line and its SHA256 fingerprint
# with the command line alone (kitshn.mjs), add --data <the data folder of the daemon>, as for list
# or, for the daemon service: KITSHN_SSH_AGENT_UPSTREAM=/path/to/agent.sock
# and, to offer only some keys: KITSHN_SSH_AGENT_ALLOW=SHA256:abc...,SHA256:def...
```

The daemon never reads the `SSH_AUTH_SOCK` of your desktop on its own. Add the public key line to `authorized_keys` of the servers, or to GitHub as a signing key.

On the VPS, run a command with the agent, or keep one running for a shell:

```sh
# One-time git setup on the VPS for signed commits:
git config --global gpg.format ssh
git config --global user.signingkey "$(kitshn ssh-agent list --target home --json | ...)" # or paste the ssh-ed25519 line

kitshn ssh-agent --target home -- git commit -S -m "fix"
kitshn ssh-agent --target home -- ssh deploy@server
kitshn ssh-agent --target home --socket ~/.ssh/kitshn.sock --env   # prints SSH_AUTH_SOCK=...; serves until Ctrl-C
kitshn ssh-agent list --target home                                # the keys that home offers
```

Each signature is the op `ssh-agent.sign` on the place card of `home`, at level `control` (so broad `use` Wires never gain SSH signing by surprise). For a VPS that should sign with approval and have no shell access, give it two narrow Wires to `home`: `view` with `ops: ["ssh-agent.identities"]` (silent key listing) and `control` with `ops: ["ssh-agent.sign"]` plus an approver (and optional passkey).

With combined approvals on, kitshn asks once before it starts the command, whether the share asks one person or several, and then signs for 15 minutes. If it cannot tell what the key is for, such as with `--socket`, add `--for login` or `--for sign`. Run the same command again after the approval, or [let it wait](#wait-for-an-approval). See [combined approvals](combined-approvals.md).

With combined approvals off, each signature can ask by itself. Then the agent prints the `/ask` link and a short `#digest` tag and waits (`--ask-timeout`, default 120 seconds); if the client disconnects or times out, the pending Ask is cancelled. The approver reads what the bytes sign—such as `SSH login as deploy on host SHA256:... (#a1b2c3d4)` or `SSHSIG git (#a1b2c3d4)`—and can match the `#digest` tag against the terminal. Approving **Once** binds that exact payload; timed approvals (`10m`, `forever`, etc.) grant `ssh-agent.sign` for any payload during that window. Blind/raw payloads are refused unless the signer daemon sets `KITSHN_SSH_AGENT_ALLOW_RAW=1`. The daemon re-parses the bytes and refuses any mismatch. The agent never adds, removes, or locks keys. The socket is `0600`, in a folder that only you can enter; it requires a Unix socket (Linux and macOS, not Windows).

## Reach your cards from local tools: `kitshn mesh`

On a joined machine, the loopback mesh lets a browser, `curl` or a script reach the cards that the machine has Wires to, with no login. For a card on another machine and for a Site at Cloudflare, the daemon adds the machine's token. A card on this same machine gets the request straight on its local port or socket, with no token and no Cloudflare.

A card is there only while the machine itself holds `view`, `use` or `control` on it. A Wire that gives single operations, or that asks for a passkey or an approval, opens no address. When the Wire ends, and during a Pause, the address closes at once and open connections end. A Site at Cloudflare appears a moment after its first deploy, once its address works. A Worker of your own (`cf-worker`) is not on the mesh.

To read and write the data of a Site from a script, see [Call a Site from a script on a machine](active-sites.md#call-a-site-from-a-script-on-a-machine).

Use `kitshn mesh --socket <path>` to select a daemon. The command reads its socket and rejects `--config`. The mesh is on by default, on port 4783. On a machine shared by several OS users, any of them can use the machine's access through the local port. To turn it off, or to move it, set `KITSHN_MESH_PORT` in the daemon's service environment:

```sh
# Linux (systemd)
systemctl --user edit kitshn        # add the two lines below, then save
#   [Service]
#   Environment=KITSHN_MESH_PORT=off
kitshn service restart

# macOS (until you log out)
launchctl setenv KITSHN_MESH_PORT off
kitshn service restart
```

`off` turns it off; a number picks another port. List the addresses:

```sh
kitshn mesh
curl http://photos.kitshn.localhost:4783/
```

Each card is at `http://<name>.kitshn.localhost:<port>`, where `<name>` is the first label of its hostname (or its card id, when two cards share that label). A [proxy card](proxies.md) has no hostname: its name is its slug, such as `anthropic-api-7f3a1b`, so a local SDK calls an outside API with no key on your disk. Every `*.localhost` name points to your own machine with no DNS or hosts file. The mesh listens on `127.0.0.1` and `::1` only, checks the Wires on each request, enforces Linux peer-UID checks when available, and refuses cross-site subrequests, iframes, and non-GET/HEAD navigations from other sites. You can also turn the loopback mesh off remotely per machine with `place.set_mesh` (`off`). A Compose container does not use this port: it calls its linked proxy cards through its per-card bridge (`$KITSHN_MESH_PROXY_<ALIAS>`, `$KITSHN_MESH_URL`, or `$KITSHN_MESH_SOCKET` — see [proxy cards](proxies.md#call-it-from-a-compose-container)).
