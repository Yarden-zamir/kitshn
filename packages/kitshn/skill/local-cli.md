# Use kitshn from your terminal

The `kitshn` CLI does more than deploy. It runs an app of your recipe locally, keeps secrets off your disk, gives git a GitHub token, shares a dev server, calls kitshn tools, runs a build on another machine, moves files and text between your devices and lets local tools reach your cards. Each command calls an op under the same rule as the map: a Wire allows it, an Ask waits for approval (exit code `3` and an `/ask` link), or Kitshn refuses it. See [Choose the next action](SKILL.md).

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

The command prints the link and ends with exit 3. Run it again after the approval, or [let it wait](local-cli.md#wait-for-an-approval). It repeats the exact operation once under the same login. If you change logins, stop waiting or lose the reply, check the request and target before running anything again. Stopping a wait does not undo an accepted change.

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
- If the CLI prints an `/ask/<askId>` link and exits 3, share that link with the approver. `asks wait` exits 0 on approval, 1 on denial or expiry, 2 for no such Ask, and 3 while pending or when it cannot read the Ask. It hears of an answer at once. If `ask.read` gives no `holds: true`, such as from an older kitshn, a long wait checks less often instead, at most once a minute. Then [read the next action](local-cli.md#read-the-next-action).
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

`kitshn asks show` says it in words. A command that [waits](local-cli.md#wait-for-an-approval) does this by itself. It prints the new link and waits until its first time limit. `kitshn asks wait` follows the new request, but it has no call that it could send again.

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

The MCP tools of kitshn are the ops that take and give JSON. See [Call ops and handle approvals](local-cli.md#call-ops-and-handle-approvals) for shell examples.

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

See [Run a command and check its Job](remote.md).
