# Use kitshn from your terminal

The `kitshn` CLI does more than deploy. It runs an app of your recipe locally, keeps secrets off your disk, gives git a GitHub token, shares a dev server, calls kitshn tools, runs a build on another machine, moves files and text between your devices and lets local tools reach your cards. Each command calls an op under the same rule as the map: a Wire allows it, or an Ask waits for your approval (exit code `3` and an `/ask` link).

## Before you start

Get the CLI from the edge release (`kitshn.tgz` or `kitshn.mjs`), or use the `kitshn` binary of a joined machine. Then point it at your kitshn and log in once:

```sh
export KITSHN_SERVER=https://kitshn.example.com
kitshn login
```

On a joined machine, the binary takes the server from `machine.json`. In CI, use `KITSHN_TOKEN=<client id>:<secret>` or the GitHub Actions OIDC token instead of `kitshn login`.

`kitshn login` runs `cloudflared` for the browser sign-in. It finds it on `PATH`, in the data folder of a joined machine (the daemon downloads its own copy there), or in `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`. To use another copy, set `KITSHN_CLOUDFLARED=/path/to/cloudflared`.

`kitshn --help` lists the commands by group, and `kitshn <command> --help` (or `kitshn help <command>`) shows one command's flags and examples. Neither needs a login. When a command fails, its error ends with the command to run next.

### Tab completion

Load the completion script of your shell once:

```sh
# zsh, in ~/.zshrc after compinit
eval "$(kitshn completion zsh)"
# bash, in ~/.bashrc
eval "$(kitshn completion bash)"
# fish, in ~/.config/fish/config.fish
kitshn completion fish | source
```

Tab completes commands and flags with no network. Once you are signed in (or have `KITSHN_TOKEN`, or `--as-machine` on the line on a joined machine), it also completes names from kitshn: machines for `run`, `ssh`, `cp`, `send` and `--to`, cards for `logs` and `stats`, the Actions of a card for `do`, stores and their key names for `vault`, ops for `op` and `tool call`, and Rooms for `--room`. A Tab waits at most 1.5 s, prints no error, never makes an Ask or uses one that waits for your real command on a current Worker, and keeps the names for 15 s in your cache folder (names only, never a value or an Ask).

## Keep secrets off your disk: `kitshn vault`

Keep each project's keys on a card instead of a `.env` file: any card holds secrets and plain values, and a vault (a card with `values_meta`) holds nothing else. A store is its card id, or its title in any case; a vault wins over another card of the same title.

```sh
kitshn vault list                    # the vaults that you see
kitshn vault list personal           # the key names of one store, never a value

kitshn vault run personal -- npm run dev
kitshn vault run shared,personal -- ./deploy.sh   # a later store wins a key that both give
```

`vault run` puts every key of the stores into the command's environment, writes nothing to disk, forwards Ctrl-C and exits with the command's code. It returns when the command exits, even if a process that the command left in the background still holds its output. When its output goes to a pipe, a file or a CI log, each secret shows as `[secret]` there, also when the command prints it URL-encoded, in base64 or JSON-escaped. On a terminal the output stays as it is. Plain values (keys that are no secret) and values with fewer than 4 characters besides spaces are never masked.

In GitHub Actions, every secret that kitshn hands the run (`vault run`, `vault get`, `kitshn op secrets.read`, `github.mint_token`, `kitshn deploy`) is registered with `::add-mask::` first, so the run log shows `***` wherever a later step prints it. The masks go to stderr, so `kitshn vault get ci TOKEN | tool` still pipes only the value.

The runner sees a mask only at the start of a line. If a tool prefixes each line of the step's stderr (`turbo`, `nx`, `concurrently`) or stderr goes to a file, the mask line would print the secret instead. Set `KITSHN_NO_GH_MASK=1` for such a step: kitshn then writes no mask line, and `vault run` still masks its output as `[secret]`.

If a secret still lands in a run log, delete that run's logs and rotate the key:

```sh
kitshn op github.delete_run_logs '{"cardId":"<repo card>","runId":123456789}'
kitshn do <card> <rotateAction>
```

Read, write and remove one key:

```sh
kitshn vault get personal GITHUB_TOKEN | gh auth login --with-token
printf %s "$NEW_TOKEN" | kitshn vault set personal GITHUB_TOKEN
kitshn vault delete personal OLD_KEY
```

`set` reads the value from stdin only, so it never shows in `ps` or your shell history. It cuts one trailing newline; `--raw` keeps it.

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
kitshn try --check --no-build       # skip the build, stop after the route check
```

`kitshn try` runs one `compose`, `cfApp` or `site` app on `127.0.0.1`. It calls no kitshn server and no Cloudflare, and it removes what it made when it stops. Env values come from `.env.local` and `--env KEY=VALUE`.

- A `site` or `cfApp` with `build` runs that command first. The run stops if the command fails. `--no-build` skips it.
- A `cfApp` runs in `wrangler dev`. When a deploy bundles the Worker (a `.ts` entry, a `build`, `assets`, `kv` or `durableObjects`), `try` bundles it with the same esbuild and checks. So TypeScript and npm imports work as in production.
- The Worker gets the bindings of its deploy: `ASSETS` for the assets folder (with `runWorkerFirst`), each `kv` namespace, and each Durable Object class on SQLite. Every env value is a secret binding, so wrangler does not print it.

Known limits of a `cfApp` in `try`: KV and Durable Object data goes when `try` stops. Crons do not fire. No Access stands in front, so the Worker gets no `KITSHN_ACCESS_*` values. An env value that holds all of `'`, `` ` `` and `"` fails, because wrangler cannot read it.

## Share a dev server for a while: `kitshn share <port>`

```sh
kitshn share 5173                      # only who the machine's Room already lets in, for 1 hour
kitshn share 5173 --ttl 15m --public   # anyone with the link, for 15 minutes
```

It makes a temporary card on this joined machine (else the only online one, or `--machine <name>`) in the machine's Room, prints its address (`<port>-<machine>.<zone>`, or `--hostname <name>`), and deletes the card when you press Ctrl-C or the `--ttl` ends (default `1h`, at most `7d`). `--room <room>` puts the card in another Room, so the Wires of that Room apply. The `--public` Wire ends with the TTL on the server, even if the CLI is killed. A card that a killed CLI could not delete, or one kept open for an Ask approval, stays on the map until you delete it there.

## Call kitshn tools: `kitshn tool` and `kitshn mcp`

The MCP tools of kitshn are the ops that take and give JSON. Call them from a shell:

```sh
kitshn tool list
kitshn tool call jobs.list --arg cardId=box
kitshn tool call state.read --json
```

Each `--arg key=value` sets one argument. Its value is a JSON literal (`true`, `3`, `["a"]`) or else text. A tool error exits 1, and an Ask prints its `/ask` link and exits 3.

To give a local MCP client (an editor or coding agent) the same tools, add one server to its config:

```json
{ "mcpServers": { "kitshn": { "command": "kitshn", "args": ["mcp"], "env": { "KITSHN_SERVER": "https://kitshn.example.com" } } } }
```

`kitshn mcp` uses your `kitshn login` or `KITSHN_TOKEN` and reads it on each call. When your login expires, tool calls fail until you run `kitshn login` again in a terminal; the client needs no restart.

On a joined machine, `kitshn mcp` is the one MCP server that an agent needs. Its catalog holds every tool of kitshn and two tools of the machine: `local_mesh_list` lists the cards of the loopback mesh, and `local_mesh_fetch` sends one HTTP request to one of them. `KITSHN_MESH_PORT=off` leaves the local tools out.

## Keep services and Actions running on this machine: `kitshn apply`

A local recipe, such as one in your dotfiles, can hold `service` apps (a process that the daemon keeps running) and `cardActions` apps. `kitshn apply` puts them on this machine through kitshn, with no GitHub run:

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

Each app goes to the card that the recipe names in `card`, else to the card of the machine whose name is the app key: a service card for a `service` app, a card with only Actions for a `cardActions` app. When there is none, `apply` makes it in Private. Any other card of that machine with that name stops the apply, so it never takes over a card that is not the app's: give the app its `card`. A service runs a command of your choice on the host, so `apply` needs `exec.run` (or full `control`) on the machine. `restart` is `always`, `on-failure` (default) or `never`; after an exit the daemon waits 1 s, doubling to 1 min, and starts over after a run of a minute. The daemon keeps the env of a service in memory only: after a daemon restart, a service that has an env waits (`needs-env`) until the next `kitshn apply` instead of starting without its secrets. Read the output with `kitshn op service.logs '{"cardId":"<card>"}'`. Other apps go with `kitshn deploy`.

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

It runs your OpenSSH client with a short-lived certificate, through kitshn, so the machine opens no port. Your computer needs the OpenSSH client (`ssh` and `ssh-keygen`). The machine needs an OpenSSH server that listens on `127.0.0.1:22`, and one run of `sudo ~/.local/bin/kitshn ssh install` (or the exact command `kitshn status` prints; on Windows, `kitshn ssh install` in an administrator PowerShell), which makes sshd trust kitshn. When a part is missing, kitshn prints the command that installs or starts it on that system: the package manager of a Linux machine, PowerShell on Windows, or Remote Login on a Mac.

## Run a named command of a card: `kitshn do`

```sh
kitshn do nas backup
kitshn do riffle migrate step=14 --detach
```

An Action is a command that a recipe or `actions.configure` gave a card, such as a machine or a Compose app. You run it by name with typed params, and never send the command itself. An Action can also run on a UTC cron schedule. See [Card Actions](actions.md).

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

A file is at most 100 MiB. A machine holds at most 32 waiting files and 500 MiB in total.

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

When a signature asks for approval, the agent prints the `/ask` link and a short `#digest` tag and waits (`--ask-timeout`, default 120 seconds); if the client disconnects or times out, the pending Ask is cancelled. The approver reads what the bytes sign—such as `SSH login as deploy on host SHA256:... (#a1b2c3d4)` or `SSHSIG git (#a1b2c3d4)`—and can match the `#digest` tag against the terminal. Approving **Once** binds that exact payload; timed approvals (`10m`, `forever`, etc.) grant `ssh-agent.sign` for any payload during that window. Blind/raw payloads are refused unless the signer daemon sets `KITSHN_SSH_AGENT_ALLOW_RAW=1`. The daemon re-parses the bytes and refuses any mismatch. The agent never adds, removes, or locks keys. The socket is `0600`, in a folder that only you can enter; it requires a Unix socket (Linux and macOS, not Windows).

## Reach your cards from local tools: `kitshn mesh`

On a joined machine, the loopback mesh lets a browser, `curl` or a script reach the cards that the machine has Wires to, with no login. For a card on another machine, the daemon adds the machine's token. A card on this same machine gets the request straight on its local port or socket, with no token and no Cloudflare.

The mesh is on by default, on port 4783. On a machine shared by several OS users, any of them can use the machine's access through the local port. To turn it off, or to move it, set `KITSHN_MESH_PORT` in the daemon's service environment:

```sh
# Linux (systemd)
systemctl --user edit kitshn        # add the two lines below, then save
#   [Service]
#   Environment=KITSHN_MESH_PORT=off
systemctl --user restart kitshn

# macOS (until you log out)
launchctl setenv KITSHN_MESH_PORT off
launchctl kickstart -k gui/$(id -u)/com.kitshn.daemon
```

`off` turns it off; a number picks another port. List the addresses:

```sh
kitshn mesh
curl http://photos.kitshn.localhost:4783/
```

Each card is at `http://<name>.kitshn.localhost:<port>`, where `<name>` is the first label of its hostname (or its card id, when two cards share that label). A [proxy card](proxies.md) has no hostname: its name is its slug, such as `anthropic-api-7f3a1b`, so a local SDK calls an outside API with no key on your disk. Every `*.localhost` name points to your own machine with no DNS or hosts file. The mesh listens on `127.0.0.1` and `::1` only, checks the Wires on each request, and refuses cross-site subrequests, iframes, and non-GET/HEAD navigations from other sites. A Compose container does not use this port: it calls its proxy cards on its own socket, `$KITSHN_MESH_SOCKET` (see [proxy cards](proxies.md#call-it-from-a-compose-container)).
