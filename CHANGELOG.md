# Supported versions of kitshn

Newest first. Each one is a build that was tested as a whole. To update, run [the installer](https://kitshn.com/install/) again with the same settings. If you skip versions, follow "When you update" of each one that you skip, the oldest first.

## 3.0

kitshn puts your websites, apps and files online from your own Cloudflare account, and one map shows who can open each. This is the first supported version. Builds before it went out several times a day, and nobody tested them as a whole. Everybody who runs an older kitshn should update to this one. From now on, a supported version comes about twice a week, each with this kind of page.

### When you update

**Most people only [run setup again](https://kitshn.com/install/), then open Health on the map.** Your pages, people, shares, secrets and data stay, and your machines update themselves. **Health** names most of what is left for you.

Then read only what is yours:

- **You have only pages:** you are done. If people sign in, write or upload there, read [Sites and their visitors](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-sites).
- **You have a machine:** you are done, unless one of these is yours:
  - An app there runs without Docker, or something is only on your local network: read [that part](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-service) **before** the update.
  - You use `kitshn ssh`: run the command that Health shows, once for each machine.
  - It is a Mac that joined before 22 December, and nobody logged in there since: run `kitshn service install` on it once.
- **You have apps:** read [Before you update](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-before) first, and [Apps and recipes](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-apps).
- **You have scripts or agents:** read [Before you update](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-before) first, then [Command line, scripts and agents](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-scripts) and [Who may do what](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-access).
- **You share with an approval, or you turned combined approvals off:** read [Approvals](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-approvals) first.
- **Your kitshn is older than 90 days, or something in the update stops:** read [The update](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-update) and [Right after it](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-after).

In each part, read the bold start of a line and skip what is not yours.

<a id="30-before"></a>

#### Before you update

**1. Look whether you use something that is gone.** On a computer where you use kitshn, signed in with `kitshn login` as an owner. The commands need `jq`. Each search prints nothing if you have nothing to do. Delete the file `kitshn-state.json` afterwards, because it names your people and who may do what.

```sh
kitshn op state.read > ~/kitshn-state.json

# Cards with a proxy, with accounts, or with an offline copy of a vault
jq -r '.. | objects | select(.capabilities?) | select(.capabilities.proxy or .capabilities.accounts
  or .capabilities.values_meta.config.offlineCacheTtl) | .id' ~/kitshn-state.json

# Shares that name an operation of before
jq -r '.. | objects | select(.whoName? and .ops?)
  | select(any(.ops[]; test("^(files\\.(publish|\\*)|compose\\.(deploy|\\*)|deploy\\.job_status|proxy\\.|accounts\\.|clipboard\\.)")))
  | "\(.whoName) on \(.targetId): \(.ops | join(", "))"' ~/kitshn-state.json

# Apps without Docker, and what is only on your local network
jq -r '.. | objects | select(.capabilities?) | . as $c
  | ((.capabilities.workload.config // {}) + {machine: .capabilities.place.config.ingress})
  | [ (if .driver == "service" then "service()" else empty end),
      (if .ingress == "lan" then "only on the local network" else empty end),
      (if .lanPort then "lanPort \(.lanPort)" else empty end),
      (if .machine == "lan" then "machine only on the local network" else empty end) ]
  | select(length > 0) | "\($c.id): \(join(", "))"' ~/kitshn-state.json

# In the folder of each repository that uses kitshn
grep -rnE '\bservice\(|\bgateway\b|ingress: *"lan"|lanPort|service\.crashed' . --include='*.recipe.ts' --include='*.recipe.mts' --exclude-dir=node_modules
grep -rnE 'kitshn (share .*--card|clip|paste|git-cred|apply|rekey|rotate-key|send .*--offline)|files\.publish|compose\.deploy|deploy\.job_status|cf-app\.(storage|assets)|memberIds|leafIds|KITSHN_MESH_(URL|PROXY)|proxies:|trustedAuthorsOnly|kitshn/tanstack|releases/download/edge/' . --exclude-dir=node_modules --exclude-dir=.git
```

**2. Do these before the update, if they are yours:**

- **A card is a proxy** (first command). Give the key to the app as a [secret](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/cards.md#secrets-and-values), or make an [`http` Action](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/actions.md#http-actions) for one fixed call. Point the app at the address of the API, take `proxies` out of the recipe and deploy. *Check:* the app gets an answer from the API. After the update its calls to the proxy fail, and going back does not bring the proxy back.
- **A plugin of your own keeps `accounts` in kitshn** (first and second command). Write down who has `accounts.use.*`, because the update deletes that list. Let the plugin decide by itself who may use an account, and sign in and out on the machine. *Check:* after the update, the first command prints nothing.
- **An app of kitshn 2 had no deploy since then.** Deploy it once, with its address in `hostname`. *Check:* the card shows the address, and it opens. Without this the card loses its address, name or status. The data stays.
- **An app has an address that its recipe does not name.** Look at the addresses on its card. Write each one that shall stay into `hostname`, which takes one or a list. After the update, each deploy of an app whose recipe names addresses takes the others away.
- **You turned off that machines update themselves** (`KITSHN_V3_DAEMON_UPGRADE=0`). Set it to `1` for this run of setup. A machine from before 21 December gets no rights until it has its update.
- **You gave setup a `KITSHN_GITHUB_WEBHOOK_SECRET`.** Leave it out. kitshn now sets the webhook of its GitHub App itself.

<a id="30-service"></a>

#### Apps without Docker, and addresses only on the local network

**What goes**

- **`service()`** in a recipe: a program that kitshn keeps running on a machine without Docker. With it go the operations `service.publish`, `service.apply`, `service.start`, `service.stop`, `service.status`, `service.logs` and `service.remove`, and the event `service.crashed`.
- **`gateway` in a recipe**, for your own nginx or Caddy, with the operation `routes.configure`.
- **`kitshn apply`.** `kitshn deploy` sets the Actions of `cardActions()`. The recipe has to name its card with `card`.
- **Addresses only on the local network:** `ingress: "lan"` in a recipe, the choice **LAN** on a machine (`place.set_ingress`), and `lanPort` of a card.

What stays: Compose apps, Sites on a machine, `cardActions()`, `kitshn share`, `kitshn forward`, game ports, and the direct way between two of your machines on one network. The daemon itself, `kitshn service install`, has nothing to do with this.

The searches [above](https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md#30-before) find both. Do all of this before the update, because `service.remove` is gone after it.

**For an app with `service()`:** make it a Compose app. If it only serves files, take [`site()`](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/deploy-app.md) instead. If it only gave a repository a place for its builds, take [`cardActions()`](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/actions.md) on a card of the machine.

1. The machine needs Docker with Compose.
2. Add these two files, here for a Python server on port 8000 that keeps its data in `/data`. Node is the same with `node:24-slim` and `node server.js`. The program has to listen on all addresses of its container, not on `127.0.0.1`.

   ```dockerfile
   # Dockerfile
   FROM python:3.13-slim
   WORKDIR /app
   COPY . .
   CMD ["python3", "server.py"]
   ```

   ```yaml
   # compose.yaml
   services:
     web:
       build: .
       restart: unless-stopped
       ports: ["127.0.0.1:8000:8000"]
       volumes: ["${KITSHN_DATA_DIR}:/data"]
   ```

3. Change the recipe, and give the app a new key, so that it gets a card of its own:

   ```ts
   import { compose, defineApps } from "kitshn";

   export default defineApps({
     web: compose({ port: 8000 }),
   });
   ```

4. Run `kitshn check`, then `kitshn deploy`. If the old app holds the port, give the new one another.
5. Copy the data. On the machine it is in `apps/<old card>/data` of the data folder of kitshn. That folder is `~/.local/share/kitshn` on Linux, `~/Library/Application Support/kitshn` on a Mac and `%LOCALAPPDATA%\kitshn` on Windows. Put it into `apps/<new card>/data`. Stop both apps meanwhile.
6. Open the new app. Then stop the old one with `kitshn op service.remove '{"cardId":"<old card>"}'`, **and only then** delete its card. This order matters: deleting the card alone may leave the program running.

*Check:* the search prints nothing, and the new app answers. After the update `service.remove` is gone, and you stop the old app with the command that its card names.

**If you used `kitshn apply` for a recipe with `subscriptions`:** after the first `kitshn deploy`, delete the ones that `kitshn apply` made. `kitshn deploy` makes its own, so each would run twice. Sign in as the person who ran `kitshn apply`. The first line names the old ones, by ID and name:

```sh
kitshn op subscriptions.list | jq -r '.. | objects | select(.spec?.recipe?.repo?) | "\(.id) \(.spec.recipe.name)"'
kitshn op subscriptions.delete '{"subscriptionId":"<ID>"}'
```

**For something on the local network only:** deploy it as a new card with an ordinary address. It then goes through Cloudflare, and only the people whom you give access open it. If it must never touch Cloudflare, publish a port in its Compose file and name it with `hostAccess: ["ports"]`, or let your own nginx or Caddy point at the port of the app. kitshn does not manage that any more.

**If you do nothing**

- **An app with `service()` that runs goes on** over this update and later ones on Linux and on a Mac, and keeps its address. kitshn does not start it again: after a crash or a restart of the machine it stays off. On Windows the update ends it.
- **Health and its card name the command that stops it.** The command first looks whether kitshn started this program, so it never stops another one. Without that, the card says that kitshn does not start the app any more. Its data stays in the folder above.
- **Stop an old app first, and only then delete its card.** After the update the command on the card stops it. Without the card, nobody tells you that command any more, and the program may go on.
- **Its Actions do not run any more,** and kitshn keeps no new output of it.
- **An app that was only on the local network never gets an address on the internet by the update.** It stays without one, also after another deploy, and so does each card that was on a machine set to **LAN**. The port that kitshn opened for it closes. Moving it to another machine changes nothing about that, and its card says so. To give such an app an address, deploy it to a new card, on the same machine or another one.
- **A machine that was only on its local network is an ordinary one after the update.** A new app there gets an address like anywhere else.
- **Your own nginx or Caddy** gets no new routes from kitshn. The files that kitshn wrote there stay as they are.

<a id="30-update"></a>

#### The update

1. **Run the setup command of the [install guide](https://kitshn.com/install/) again**, with the same domain and the same owner. Its address changed on 28 December, so do not take the command from your history.
2. **If setup stops with "Take two steps",** your version is from before 22 December, and its data needs a step in between. Nothing changed until then. Run the command that setup prints, open the map once, and run setup again. Before you run it again, download a copy under **Settings → Copies**, if your kitshn has a storage.
3. **Going back:** if the new version does not work, setup brings the one from before back by itself. From a version before 30 December it can't. Setup says so in the line that starts with `note:` before it changes anything.
4. **Update `kitshn` on each computer that is not a machine of your map.** Take `kitshn.tgz` or `kitshn.mjs` from the [latest release](https://github.com/Yarden-zamir/kitshn/releases/latest). A `package.json` or script that names `releases/download/edge/` has to name `releases/latest/download/` now. Update Kitshn Desktop too. *Check:* **Health** names nobody with an old command line, at the latest three days after its last call.

*Check the update:* setup ends with `checked: the map works`, and **Settings → This installation** shows the version.

<a id="30-approvals"></a>

#### Approvals

Every kitshn uses **combined approvals** now: a share can ask several people, for a passkey, or for both. kitshn changes over by itself, right after the update, also if you turned them off or chose "Not now". It keeps a copy first. Nobody can turn them off any more.

**Before the update**

- **You turned combined approvals off, or never turned them on.** Shares that need several approvals or a verification gave nothing until now. After the update they give what they say, and ask for their approvals. **Settings → Combined approvals** says how many there are, and so does `suspendedWires` in `kitshn op identity.status '{}'`. **Who has access** of a card or Room names them. Delete each one that you do not want. *Check:* the number is 0, or you know each share.
- **A share asks only an agent or a token.** They cannot approve any more. Name a person in it, or a group with a person. *Check:* after the update, **Health** shows no entry **New approvals**.
- **You are moving kitshn to another address** (`KITSHN_OLD_HOST`). Finish that first, because nobody can be asked for an approval until the old address is gone. *Check:* setup runs without `KITSHN_OLD_HOST`, and only the new address opens the map.
- **You cannot go back** to a version from before combined approvals. The copy that kitshn keeps is the way back. If setup itself goes back to a version that had them turned off, they are on there. You can turn them off again in that version.

**After the update**

- **You have kitshn open in a tab.** Reload it once after the update. A tab from before can say "Could not reload the map" for a moment, and nothing is wrong. *Check:* **Settings → This installation** shows the new version.
- **Wait about two minutes.** Until then, a call that needs an approval is refused. A command with `--wait-for-approval` waits and goes on by itself. Nobody has to sign in again on the command line. *Check:* a line on the map says that kitshn changed over, and `kitshn op identity.status '{}'` answers `"state": "on"`.
- **Health shows "New approvals".** kitshn cannot change over yet, and asks nobody until it can. Shares that ask nobody go on. Do what the entry says: it has the command where one helps. *Check:* the entry is gone a few minutes later.
- **Health shows "Share counts again".** This share gave nothing until now. The entry names who can do what, and leads to it. Change or remove the share, or ignore the entry. *Check:* you know each of them. The entries go away after four weeks.
- **Somebody waited for an answer.** Each request that was open ended. Whoever asked sends the same call again. An approval that nobody used yet still counts, except for a new app that was not made yet: it asks once more. An app that was waiting to be connected says that its request expired: start the connection again in that app. *Check:* the new request stands in the Inbox.
- **Your own share asks for a passkey, and passkeys do not count.** Run setup again, which repairs the passkey login in Cloudflare. Or ask another owner, or bring back a copy. *Check:* **Health** no longer shows **Passkeys do not count**.
- **Health says "One way in".** Every full control of kitshn asks for a passkey. If that login breaks, nobody can change anything until setup repaired it. Give one person control without a passkey, or ignore the entry.

**What an approval covers now**

- **You approved for an hour or a day.** An approval is for one call, or for good. For a time, make a share with an end. *Check:* **Who has access** shows the share with its end.
- **You chose another Room, machine or shares while you approved a new app.** The page names one Room and one machine now. To change them, deny it and change the recipe. **Approve once** makes the app without the suggested shares.
- **A recipe suggests a Room that is not there.** An approval makes no Room. The app goes to **Deployments**, and the page and the answer say so. Make the Room, then move the app there.
- **Somebody has a share that asks two people.** It now also covers a new Room with shares, and an Undo that brings a share back. Both have to say yes.
- **You read the requests of others in Activity.** Only whoever sent a request and the people it asks can read it now. A message on a phone says only that something needs you.

**Scripts:** remove `identity.set`, which answers that kitshn does it by itself. Setup stops when `KITSHN_APPROVALS_OFF=1` is set, so remove that too. *Check:* setup ends with `checked: the map works`.

<a id="30-after"></a>

#### Right after it

- **Your kitshn is older than 90 days, and you want to keep all of its History.** Changes and requests older than 90 days go for good, and the clean-up starts within a day. Open **Settings → This installation → Keeps History for 90 days → Change…**. *Check:* the line says your number.
- **You use `kitshn ssh`.** Each machine now trusts an SSH key of its own, so run one command once on each. **Health** shows it with the right paths:
  ```sh
  sudo ~/.local/bin/kitshn ssh install --data <data folder>
  ```
  On Windows, use an administrator PowerShell. If your SSH server reads a key file of your own, replace the line of kitshn there with `ssh-user-ca.pub` of the data folder. *Check:* `kitshn ssh <machine>` opens. The SSH server has to run on the machine itself, not in a container.
- **Health says that no passkey counts.** The setting "Use identity provider MFA" is on in your Cloudflare account. Follow the entry in Health. *Check:* a minute later the entry is gone. Then everybody confirms once more, ten minutes after their last passkey login.
- **A machine waited for a new key** after "Reset key". Open its card, choose [**Connect again…**](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/machines.md#connect-a-machine-again) and run the command there. *Check:* the card says **Agent connected**.
- **A Mac joined before 22 December and nobody logged in to it since.** Run `kitshn service install` on it once. Else a crash can leave it without kitshn.

<a id="30-apps"></a>

#### Apps and recipes

Run `kitshn check` in each repository first. It names each field that is gone or has another form.

- **Your workflow deploys from another branch than `main`, or from a tag.** Its next deploy is refused, and the app runs on. On a card, choose **Add capability → GitHub repository**, then **Change** beside [**Branches and tags that deploy**](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/deploy-app.md#choose-which-branches-and-tags-deploy). *Check:* `kitshn show <card>` names them.
- **A step of a pull request uses another card than its preview,** such as a database or an Action of the live app. It is refused. Point it at the preview, or run it on `main`. A workflow that you wrote by hand calls `deploy.preview_ensure` first in each run. `kitshn deploy` does that already.
- **A Compose build reads `.git`.** The folder no longer goes to the machine. Write what you need into a file before the deploy, such as `git describe --always > VERSION`.
- **A Compose app has files beside its Compose file on the machine that somebody put there by hand.** Put them into the repository and set `build: true`, or name them with their full path.
- **A Compose app takes a port, an image or a volume of another app,** or its `port` is one that no service publishes. The next deploy is refused and names the setting. Add it to `hostAccess`, and somebody with control of the machine approves it once. An app that builds on another service of the same file needs Docker Compose 2.17.
- **You have an app `shop` that deploys blue/green and another app `shop-b` or `shop-g` on the same machine.** Rename one of them, or use the strategy `recreate`.
- **Your builds start on a push or a tag.** `fallback` is the name of a workflow file now, `trustedAuthorsOnly`, `retry` and `onLost` are gone for these events, and a build runs in a clean checkout of its commit. Read [Build commits on your machines](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/commit-builds.md), change the recipe, deploy it, and give the GitHub App the permission **Checks: read and write**, and **Actions** for a fallback. *Check:* the next push shows `kitshn / <name>` on its commit, and Health names nothing about the GitHub App.
- **A store holds a key that changes how programs start, such as `NODE_OPTIONS`.** It no longer reaches an event, an Action or `kitshn vault run` by itself. Give the key another name, or allow it with `--allow <KEY>`.
- **`backup` stands on an app that has none,** such as a Worker, or a link leads out of the repository. Remove the line, or replace the link with a copy.
- **An app uses the package `kitshn` in its own build.** Update it and deploy, so that saving after a new sign-in works. `kitshn/tanstack` is gone: use `kitshn/react`, or `kitshn/site` in your own query functions.

<a id="30-sites"></a>

#### Sites and their visitors

- **You have a public Site where people sign in.** Everybody signs in once more, and the page has to offer it: a button that calls `kitshn.login()`, or a link to `/_kitshn/login?next=/`. *Check:* open the Site in a private window and sign in.
- **A public Site is busy.** Visitors without a login now share 2,000 writes a day on each Site, with 200 a day and 30 a minute for one address. For more: `kitshn limits <site> --per-day 20000`, or `visitorLimits` in the recipe. *Check:* `kitshn limits <site>`.
- **Strangers can upload to a Site.** There is no limit on the sum of all files any more, and storage above 10 GB costs money at Cloudflare. Set `uploads: { enabled: true, maxTotalBytes: 262_144_000 }` for the limit of before, or enter it on the card under **Active Site**.
- **A Site needs the place where a photo was taken.** kitshn takes it out of new uploads for good. To keep it, set `uploads: { enabled: true, keepLocation: true }`.
- **A page puts the file name of an upload into its HTML.** Names keep all their letters now, so escape them, for example with `textContent`.
- **A Site takes an email address from the name of a visitor.** The name is only the part before the `@` now. Ask for the address in a form, and tell people apart by `principalId`.
- **A device or script calls a Site with `http://`.** It gets a redirect. Change it to `https://`.
- **A Site has an address two levels below its domain,** such as `a.b.example.com`. The free certificate of Cloudflare does not cover it. Give it one like `b.example.com`.

<a id="30-scripts"></a>

#### Command line, scripts and agents

A command that needs a yes prints its link at once and ends with exit code 3. Run it again after the yes. To let a script wait, add `--wait-for-approval`, or set `KITSHN_WAIT_FOR_APPROVAL=900`. With `--json`, read `state`, `askId` and `askUrl`.

| Before | Now |
| --- | --- |
| `kitshn share <file> --card <id>`, `files.publish` | `kitshn publish <file or folder> --to <card>`. Name the whole folder: a new version holds exactly what you send |
| `kitshn clip`, `kitshn paste` | `kitshn send` or `kitshn cp` for a file, `kitshn vault` for a secret |
| `kitshn git-cred` | `gh auth setup-git`, or a deploy key. If `git config --global --get-all credential.https://github.com.helper` names `kitshn`, remove that line |
| `kitshn apply` | `kitshn deploy`. A recipe with `cardActions()` names its card with `card` |
| `kitshn send --offline` | `kitshn send` once the machine is connected |
| `kitshn rekey`, `kitshn rotate-key` | **Connect again…** on the card, or `machine.join` with its `placeId` |
| `kitshn cp a.txt box:/srv/new` made a folder `new` | It makes a file `new`. For a folder, end with `/`: `box:/srv/new/` |
| `kitshn requests answer … approve` | needs `--confirm <value>`. `kitshn requests read <id>` prints the whole command |
| `compose.deploy` | `kitshn deploy` |
| `deploy.job_status` | `jobs.get` for the state, `jobs.output` for the text |
| `cf-app.storage`, `cf-app.assets_session` | `kitshn deploy`, or one `cf-app.deploy` with the list of files |
| `member.set` with `memberIds` or `leafIds` | `add` and `remove` with who comes in and who goes out |
| `stores.set_bindings` without a card, to take it out | `"remove": {"stores": ["<card>"]}`. What you leave out stays |
| `values_meta` without a field, to take it out | send `null` for it. What you leave out stays |
| `POST /op/infrastructure` | `domains.*` and `storage.*` |
| `X-Kitshn-No-Ask` answered `refused` | It answers `approval` |

*Check:* run the script once. A call that is gone says what to use instead.

<a id="30-access"></a>

#### Who may do what

- **A share names an operation of before** (second command above). The part that is gone allows nothing. For `files.publish` name `release.deploy`, for `compose.deploy` name `deploy.start`, for `deploy.job_status` name `jobs.get` and `jobs.output`.
- **An agent or a helper holds only some operations.** Nobody gives more than they have any more. If they share something, add somebody to a group or move an app where others get more, an owner is asked. *Check:* let it do its work once.
- **An agent controls all of kitshn without an approval.** It can now also add domains, create the storage bucket, which can cost money, and connect apps. Look at the shares of the Room **kitshn**, and give it an approval if you do not want that.
- **Somebody controls only the card of a port and not its machine.** They need a share on the machine: `exec.forward` for a new port, `exec.run` if the port has a `backup`.
- **The subscriber of an event runs commands on a machine.** They need `events.run` with control there. `exec.run` alone starts no run.
- **A share for Everyone asks somebody for an approval.** Visitors have to sign in for that now. Health names each such share.
- **There is a new group All Members, with one share:** each Member may ask an owner for a domain. Remove it on the card **Cloudflare edge** if you do not want it. It does not come back.

<a id="30-different"></a>

#### What looks different

Nothing to do here.

- **A phone opens with a List of your Rooms.** The first tab leads back to the Map, and the phone remembers it.
- **There is a card "Screen" in the Room Private.** It holds the places on the Map. Who does not control it cannot arrange the Map. Give them control of it, or a Screen of their own.
- **Everybody finds their own changes in Activity,** with Undo. An owner sees all, as before.
- **Activity has the search and the filters of History,** and Releases is its filter **Deploys**. Save new links for `#releases`.
- **A failing Action rings the people who control its card,** and nobody else. `notify: "never"` is silent now. The card says who hears it.
- **Docker keeps at most 10 GB of build cache** on a machine where it runs without root as the user of kitshn. Change it under **Build cache** on the card of the machine.

### New

- **One command puts a file or a folder online,** with an address of its own, also without a domain: `kitshn publish ./report`. [Publish a file or folder](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/local-cli.md#publish-a-file-or-folder-kitshn-publish)
- **Your phone shows your Rooms as a List,** and you can install kitshn there as an app that rings when something needs you. [On your phone](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/cards.md#get-notifications-on-your-phone)
- **Any app that speaks MCP connects to kitshn,** such as an AI assistant. It gets only what you may share yourself, and you can end it at any time. [Connect an app](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/connected-apps.md)
- **An agent asks, and you say yes on your phone.** The request says in plain words what happens, and one share can ask for the yes of several people and for a passkey. [Combined approvals](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/combined-approvals.md)
- **Every push and every tag can build on your own computers.** GitHub shows the result on the commit, and takes over when none of your computers can. [Build commits on your machines](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/commit-builds.md)
- **Share with an email address.** The person needs no account with you first, and sees only what you share. [Share with someone who has never signed in](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/cards.md#share-with-someone-who-has-never-signed-in)
- **Something looks wrong? Stop it at once.** `/stop` at the address of your map closes all public pages, even when the map does not load. **Pause** now also ends open terminals, ports and requests, and **This wasn't me** signs out a login that you do not know. [Stop all public pages](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/cards.md#stop-all-public-pages) · [A request that is not yours](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/combined-approvals.md#if-you-did-not-start-a-request)
- **Undo reaches further.** A deleted card comes back with its Actions and its guests, a deleted Site as it was, and you can take the data of a Site back to an earlier time. [Go back](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/active-sites.md#go-back-to-an-earlier-time)
- **kitshn keeps a copy of itself every day,** and comes back from it, also in another Cloudflare account. [Copies](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/infrastructure.md#keep-a-copy-of-kitshn)
- **A new or broken computer takes its old place** with one command: same name, same apps, same people. [Connect a machine again](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/machines.md#connect-a-machine-again)
- **A Site can move to your own computer, with its data,** and goes on at the same address. [Move a live Site](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/places.md#move-a-live-site-to-your-machine)
- **Make a view of your own beside Map and List,** such as "my machines as a table". An agent can write it for you. [Make a view](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/views.md)
- **Photos and videos that visitors upload no longer say where they were taken.** [Uploads](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/active-sites.md#4-media-gallery-or-drop-box)
- **Health says what to fix now and how,** with a command to copy. What can wait stands below it.
- **An update that breaks something goes back by itself.** [Update](https://kitshn.com/install/)

### Repaired

The repairs that you may notice. The [list of all changes](https://github.com/Yarden-zamir/kitshn/commits/main) has the rest.

- **A change on the Map stays.** Moving a tile, or renaming a Room, could come back after a reload without a word. If kitshn refuses a change now, the tile goes back at once and says why.
- **Nothing that you typed or started gets lost** when the page reloads for a new version, the connection drops or a passkey is cancelled.
- **An approval needs one press,** and the page says at once that your answer went out. Before, the Inbox asked for two or three.
- **What you approved goes on by itself.** An approved file goes online, an approved share is made, and a deploy continues through an update of kitshn.
- **A yes with a passkey counts.** Some changes did not happen after somebody whose own share needs a passkey had approved them.
- **An owner who confirms with a passkey is an owner on every page.** Some pages showed less, or asked again.
- **A "no" holds.** A repository asks again only after somebody lets it.
- **A person who may not see something does not read its name** in a request, a refusal or a list of domains.
- **What somebody may not do is off, with the reason,** where a button did nothing before.
- **One failed request, a busy Docker or a full disk no longer ends the kitshn on a machine.**
- **A build waits for a free machine** and does not count as failed. Its log is there from start to end.
- **Closing a pull request removes its preview** without a question.
- **A deploy finds the card that it made before,** and names each domain that it still needs.
- **kitshn stays inside the free plan of Cloudflare more easily.** It reads and writes much less while nothing happens, and wakes by itself after a day at the limit.

### Known limits

- **A repository may not find its older app after the update.** This happens to an app from GitHub that you had before 3.0 and did not deploy since the end of December. Its next deploy stops and changes nothing: **Hostname … is already in use. The card … holds it.** A preview says **Deploy the main branch first**. Name the card in the recipe of the app, `card: "<its ID>"`, with the ID from that message, and deploy again. Repaired in the next version.
- **The window of a share that people approve** can close or keep saying **Waiting for …** after the last yes. The share is made. To get the text to send, share with the same address again: nobody is asked twice. Repaired in the next version.
- **A share whose conditions name several people** goes ahead only while kitshn is open in the browser of whoever asked for it. If they closed it, they open kitshn again in the same browser after the last yes. Until then nobody gets access, although Activity says that they were allowed to change it.
- **Undo of a move** brings a card back to its Room, but to the first place there. Drag it to where it was.
- **A new public share has no Undo.** Take **Everyone** off the card, or open `/stop` at the address of your map to close all public pages.
- **A button in a view of your own that needs an approval** may ask and then still be refused after the yes. Use the same button on the card.
- **If your control of a Room needs a passkey,** the page does not show everybody who has access there, and says so. To share with somebody who is not in the list, type their whole address. A button that shows everybody after your passkey [comes later](https://github.com/Yarden-zamir/kitshn/issues/1380).
- **Two people who change the same note at the same time:** the later one gets a message and has to save again.
- **kitshn on Windows** runs Compose apps and commands. Sites of your own on the machine need Linux or a Mac.
- **A deleted card of an app with approved access to its machine** (`hostAccess`) does not come back with Undo. The dialog says so before. Deploy the app again.
- **A machine that you see only through a share that asks somebody** does not change live on your map. Reload the page to see its state.
