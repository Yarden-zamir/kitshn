# Run a command and check its Job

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

With `--json` the machine enforces the timeout. Use `--secrets build-keys` to inject a store. As with [`vault run`](local-cli.md#keep-secrets-off-your-disk-kitshn-vault), a key that changes how programs start stops the command, unless you name it with `--allow`. Avoid secrets in arguments.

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

The command prints the request link and exits 3. Run the same command again after the approval, or [let it wait](local-cli.md#wait-for-an-approval). One request covers the page, its address, exactly these files and who can open it. The approver can also allow new versions for a day. Then the command asks again only when somebody can open the page who could not at that approval and whose access the same approver did not approve too, or when the page got another address. If the page changes while the request waits, the request ends and the command sends a new one. **Revoke now** on the request and Lockdown both end the day.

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
- **Switch it off:** open the machine on the map and set **Local network** to **Off**. On the machine itself, set `KITSHN_LOCAL_NETWORK=off` in the environment of the daemon, as for [the mesh](remote.md#reach-your-cards-from-local-tools-kitshn-mesh).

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

With combined approvals on, kitshn asks once before it starts the command, whether the share asks one person or several, and then signs for 15 minutes. If it cannot tell what the key is for, such as with `--socket`, add `--for login` or `--for sign`. Run the same command again after the approval, or [let it wait](local-cli.md#wait-for-an-approval). See [combined approvals](combined-approvals.md).

With combined approvals off, each signature can ask by itself. Then the agent prints the `/ask` link and a short `#digest` tag and waits (`--ask-timeout`, default 120 seconds); if the client disconnects or times out, the pending Ask is cancelled. The approver reads what the bytes sign—such as `SSH login as deploy on host SHA256:... (#a1b2c3d4)` or `SSHSIG git (#a1b2c3d4)`—and can match the `#digest` tag against the terminal. Approving **Once** binds that exact payload; timed approvals (`10m`, `forever`, etc.) grant `ssh-agent.sign` for any payload during that window. Blind/raw payloads are refused unless the signer daemon sets `KITSHN_SSH_AGENT_ALLOW_RAW=1`. The daemon re-parses the bytes and refuses any mismatch. The agent never adds, removes, or locks keys. The socket is `0600`, in a folder that only you can enter; it requires a Unix socket (Linux and macOS, not Windows).

## Reach your cards from local tools: `kitshn mesh`

On a joined machine, the loopback mesh lets a browser, `curl` or a script reach the cards that the machine has Wires to, with no login. For a card on another machine and for a Site at Cloudflare, the daemon adds the machine's token. A card on this same machine gets the request straight on its local port or socket, with no token and no Cloudflare.

A card is there only while the machine itself holds `view`, `use` or `control` on it. A Wire that gives single operations, or that asks for a passkey or an approval, opens no address. When the Wire ends, and during a Pause, the address closes at once and open connections end. A Site at Cloudflare appears a moment after its first deploy, once its address works. A Worker of your own (`cf-worker`) is not on the mesh.

To read and write the data of a Site from a script, see [Call a Site from a script on a machine](site-examples.md#call-a-site-from-a-script-on-a-machine).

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
