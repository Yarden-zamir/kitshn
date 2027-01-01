# Publishing domains and Site storage

Open **Settings → Infrastructure**, run `kitshn domains`, or call the operations. All three do the same, so an agent can do everything here too. From a blocked drop, choose **Review Site storage**. Keep that tab open while you work. **Keep draft** takes you back with the same files, Room, title and address. Reloading the page can lose local files.

| Operation | What it does |
| --- | --- |
| `domains.list` | Lists the domains of kitshn, what uses each one, and the other domains of the Cloudflare account |
| `domains.check` | Says whether kitshn can add a domain, and changes nothing |
| `domains.add` | Gives you the use of a domain for a day, and adds it if kitshn does not have it. Give the `hostname` that you need, or only the `name` of a domain to add it for others |
| `domains.remove` | Removes a domain that nothing uses |
| `storage.check` | Checks the bucket, its connection and the last test upload |
| `storage.create_bucket` | Creates the empty bucket. [R2 can cost money](https://developers.cloudflare.com/r2/pricing/). Free each month: 10 GB, 1 million writes and 10 million reads |
| `storage.test` | Writes, reads and deletes one small object |

**Who may do it.** All of these need `control` on the built-in card **Cloudflare edge**. Whoever controls all of kitshn has it. To let an agent do one of them without a question, give it a share on that card for only that operation. A share can also ask for an approval or a passkey.

**Everybody else can ask.** kitshn starts with one share on Cloudflare edge: **All Members** may use `domains.add`, `domains.list` and the three operations of the storage, and it asks the owners. All Members is a built-in group with every person, agent, machine and repository. A guest and a connected app are not in it, so share with them by name. You can change the share, for example so that Members can also ask to remove a domain, or remove it. kitshn makes it only once. It makes none if a share on that card asks for more than one yes for these operations already, because this one would be the easier way.

**Nobody reads the names of your domains by asking.** Whoever knows a name asks for it with `domains.add`, and the answer is the same for every name: a link to the request. Only its page says whether kitshn has the domain, can add it, or what is wrong with the name. `domains.list` is a request of its own. The state of the storage works the same way: only the page of a request says what kitshn found at Cloudflare. Whoever sees a card with an address reads that domain there. Nobody gets a list or a name that they did not know. But whoever controls a card can find out whether a name that they know already is a domain here, because a card can also hold an address outside of kitshn.

After the yes, make the same call again, or add `--wait-for-approval`. If the page says that something is missing at Cloudflare, do that first and approve then. kitshn keeps each answer of Cloudflare for a minute, for everybody, because Cloudflare allows 1,200 calls in five minutes. Before it adds a domain, it looks anew.

**On the map you need no name of an operation.** If you give a page an address in a domain that you may not use, the dialog says so and offers **Fix this**. It asks an owner, and what you typed stays until the yes.

**What only a person can do** comes back as `needs`, always with the same fields: `what` to do, `where` (a link) and `next`. Examples are to buy a domain, to set its name servers, to turn R2 on or to add a permission to the token. An agent shows it to a person and goes on after that. If one call makes the next one possible, `needs.call` holds it.

No one needs to send credentials.

## Publish without a domain

If your map is at `kitshn.<account>.workers.dev`, you need no domain for a page. Drop it or run `kitshn publish`, and it gets an address such as `report.<account>.workers.dev`. It opens for the people who can open the page. Site storage must be on, as for every page.

- **Only pages:** a Site or a file at Cloudflare. An app, a Worker of your own and anything on a machine need a domain. To move a page to a machine, give it another address first.
- **How many:** each address uses one Worker of your Cloudflare account. The free plan has [100 for everything](https://developers.cloudflare.com/workers/platform/limits/#number-of-workers), and kitshn is one of them. A preview with its own address counts too. If there is no room, the card says so.
- **Names:** one name before the domain, with letters, digits and dashes. A name that another Worker of your account has counts as taken. kitshn never changes that Worker. Names that start with `kitshn-` are for kitshn itself.
- **Time:** a new address can take two minutes to answer.
- **A script that opens the page** must send a `User-Agent` of its own. Cloudflare [refuses some defaults](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#browser-integrity-check-on-workersdev), such as the one of Python.

Cloudflare means these addresses for [personal projects](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). Add a domain for more.

**If a public page asks for a login,** somebody turned on Access for all Workers of the Cloudflare account. The card says so and links the setting. kitshn does not change it.

**If you add a domain later,** each page keeps its address, and new pages get the domain as first suggestion. You can give an old page a second address on the domain. If you remove the first one, its Worker goes away and nothing redirects. A recipe that builds its address from `zone` moves to the new domain with its next deploy.

## Add a publishing domain

The domain must be active in the same Cloudflare account. If it is not there yet, buy it or add it at Cloudflare, and set the name servers that Cloudflare names.

```sh
kitshn domains add app.example.com --wait-for-approval 600
```

kitshn finds the domain of the address. It checks that the domain is active, that it may read the DNS records, and that no Worker has a route or an address there. It checks again after the yes.

Adding a domain creates its Zone Card in Private and changes nothing at Cloudflare. Later, kitshn makes records only for the addresses that apps get. A record that kitshn did not make stays as it is. The map URL, passkeys, machine Session hosts and existing addresses stay where they are. A map without a primary zone still has no machine Session hosts or legacy pages and files hosts.

**What a yes gives.** Somebody asks for one address and gets more: they may use every address of that domain that is free, for one day from the moment they go on. It is less if the right of somebody who approved it, or the share that they asked with, ends within that day. The page names that time before the yes. One day is enough for the first deploy. It is an ordinary share on the card of the domain: for longer, change it, and to end it, remove it. An address that they took stays. A share that lets somebody add a domain without a question limits it in the same way: if it ends within the day, so does the use. But if you **remove** that share, or the right of whoever approved, a use that is there already stays until its own end. To end it at once, open the card of the domain on the map and remove the share of that person there too.

**You rarely need to add a domain first.** `kitshn deploy`, `address` and `share` ask by themselves for a domain that you may not use, and go on after the yes. For a page, run `kitshn publish` first and then `kitshn address <page> <hostname>`. If a new app needs an approval anyway, its page names the new domain too. Then one yes covers the app, its addresses and the domain, and no share is made for the domain. A preview gets no new domain.

**Remove a domain** with **Remove** or `kitshn domains remove example.com`. It works only while nothing uses the domain, so no app loses an address. First give its apps another address, wait until their old routes are gone, and take the shares of the Zone Card away. The domain stays at Cloudflare. A domain of the installer stays too. The map lists up to 50 domains of the account. Type the name of any other one.

## Repair storage

1. If Cloudflare asks you to enable R2, review billing and enable it there. Return to the map. It checks again when the window regains focus. If permissions are missing, expand **Review token permissions** and edit the existing token in Cloudflare.
2. Use only the dedicated `kitshn` bucket. If it is missing, create it in Infrastructure or with `storage.create_bucket`. Creating an empty bucket cannot restore previous files. Stop and check backups first if you expected data.
3. If the Worker lacks `BUCKET`, save the version shown for rollback. Stop if a deployment is in progress or Cloudflare shows a different version. Ask whoever manages deployments to resolve any pending upload or split deployment first.
4. This step is only for a person. Choose **Open Worker bindings**. In Cloudflare, go to **Workers & Pages → kitshn → Bindings → Add binding → R2 bucket**. Set the variable name to `BUCKET`, select the `kitshn` bucket and deploy only this change. Use your Cloudflare account. The map never needs a deployment credential for this step.
5. Return to the map and choose **Test upload** or call `storage.test`. This writes, reads and removes one small object. **Return to draft** keeps the original selection. Review the Room and audience again before publishing.

If the result is unclear, choose **Check again** before repeating a change. If the map stops working, open **Workers & Pages → kitshn → Deployments** in Cloudflare. From the saved version’s menu choose **Rollback**. Keep the bucket and its data. [Cloudflare’s rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#limits) apply.

## Keep a copy of kitshn

kitshn keeps copies of itself in the bucket for 30 days: one a day if something changed, and one before an update changes its data. A copy holds people, Rooms, access, cards, settings and encrypted secrets. It holds no files of pages, no data of apps, no logins and no open requests. Text that you wrote yourself stands in it as you wrote it: notes, addresses, commands and plain values. So keep each key in a secret. It also has the email addresses of your people, and with it somebody can test whether an address belongs to a visitor of your Sites. Give a copy only to somebody who may know that.

Keep one outside of Cloudflare too. As an owner, open **Settings → Copies**:

- **Download** saves the last copy. **Older copies** has the others, and **Make a copy now** makes a new one.
- **Show** gives the recovery key. The secrets in a copy open only with it. It opens all of them, also outside of kitshn, and nobody can take that back. So only an owner in person sees it, and no share can give it. Keep it in your password manager, never next to the copy.

Each download and each look at the key asks for your passkey, and every owner gets a message about it.

**Let somebody else make copies.** Listing the copies and making one are ordinary rights. Full control of kitshn includes both, also for an agent. To give only one of them, share the Room kitshn with control limited to `copies.make` or `copies.list`, with an approval or a passkey if you want one. So an agent can make a copy before a large change:

```sh
kitshn op copies.make '{}'
```

It answers the name, time and size, and never what is in the copy. While nothing changed since the last copy, it answers that one and makes no other. History names who made a copy. Downloading one, choosing a machine for them and the recovery key stay with an owner in person, and no share can give them.

### Also keep the copies on a machine

A machine can keep the copies for you, so you need not remember to save one. Under **Settings → Copies**, choose **Choose a machine**. The window names everybody who can run commands on that machine, because they can read the copies there. Each program under the same account can read them too, such as an agent, and so can whoever controls or deploys one. The secrets stay locked without the recovery key. Confirm with your passkey. **Activity** has an entry, and every owner gets a message.

- The machine keeps the newest 14 copies, and the newest one of each of the last 14 days that have one. So copies that somebody makes by hand push out no earlier day. That is 27 copies at most. It fetches each new one, and what it missed while it was offline.
- kitshn never picks another machine by itself. If another computer takes the place of this one, choose it again.
- **Stop**, **Change**, the removal of the machine and `kitshn service uninstall` delete no copy there. **Stop** says where the files are, so you can delete them.
- Health says so when the machine is online and still lacks a copy that is older than a day, and when it gets none any more because it was removed, cut off or replaced by another computer.

The machine needs a current version of the kitshn program. The window says so when it is too old.

### When a copy did not work

The section also says when a copy did not work and what to do. After more than two days without a working one, Health says so too.

### Copies in a terminal

You can download a copy in a terminal too. Sign in with `kitshn login`, then run:

```sh
kitshn export > kitshn.json
```

Each export asks for your passkey in the browser. Approve it only if you started it yourself. The recovery key is `KITSHN_STORES_KEY`. The map shows it under **Settings → Copies**.

## Keep History longer or shorter

kitshn deletes what is over after some time. The end of **Activity** says for how long your kitshn keeps it:

| What | Default |
| --- | --- |
| Changes, and requests for an approval | 90 days |
| Jobs | 30 days |
| The newest changes at most, whatever their age | 5,000 |

To change that, open **Settings → This installation → Keeps History for 90 days** and choose **Change…**. In a terminal, name only what you change:

```sh
kitshn op diagnostics.set_history '{"days":365,"jobDays":60,"changes":20000}'
```

You need control of the top Room. Whoever holds it with an approval asks those people first, and so does an agent.

- **A shorter time deletes for good.** What is older goes within some days. Undo works only for a change that is still there. Every owner gets a message on each device with notifications: who did it, from what to what.
- **The last 7 days always stay,** whatever the number of changes says, and no time can be shorter. The same call can come back for that long, and kitshn then looks for what it did.
- **A longer time brings nothing back that is gone.** There is no most. A longer History takes more space in the database of kitshn. Search, Undo and the diagnosis of a card read each change that is there, and the free plan of Cloudflare allows 5 million read rows a day.
- **Some things stay longer, because kitshn still reads them:** the request behind a share that stands, behind the live version of a page, and behind a release that is not done. A Job stays while it runs, and the one of a backup stays as long as that backup. The way back from before a restore leaves the list with its Job. If an approver changed what the first deploy of an app asked for, such as a share or the Room, that answer stays until a later one takes its place, because the next first deploy goes by it. [A no](deploy-app.md#after-a-no) stays too, and an owner can take it back.
- **A request that several people decided** keeps only its page after a week: who asked, for what, who approved it and how it ended. In that week the same call can still come back and needs the rest. After that nobody reads the rest.

## Bring kitshn back from a copy

Use this when the Worker, its data or the whole Cloudflare account is gone. You need three things:

- **The copy.** Use your newest exported file. If the Cloudflare account still exists, look in its R2 bucket `kitshn` under `installation-copies/` for a newer one. If [a machine keeps the copies](infrastructure.md#also-keep-the-copies-on-a-machine), take the newest file there.
- **The recovery key** of the kitshn that made the copy. It is in your password manager.
- **A Cloudflare account** with a domain, a Zero Trust team and R2 turned on, and an API token for it. It can be another account.

Apps on machines keep running the whole time.

A machine keeps the copies in one of these folders. Look there as the user who runs kitshn:

| System  | Folder                                         |
| ------- | ---------------------------------------------- |
| macOS   | `~/Library/Application Support/kitshn-copies/` |
| Linux   | `~/.local/share/kitshn-copies/`                |
| Windows | `%LOCALAPPDATA%\kitshn-copies\`                |

On Linux, `XDG_DATA_HOME` of the service moves the folder. Inside is one folder for each kitshn, with a long ID as its name. Each file name starts with the time in UTC when kitshn made the copy, such as `2026-12-22T03-00-00-000Z-daily.json`. Copy the last one to `kitshn.json` in the folder where you run the installer.

1. Download the newest installer:

   ```sh
   curl -fsSL https://kitshn.com/install.sh -o kitshn-install.sh
   ```

2. Run it with the copy. Name only owners whom you trust to look through what comes back:

   ```sh
   KITSHN_IMPORT=kitshn.json KITSHN_HOST=kitshn.example.com KITSHN_OWNER_EMAILS=you@example.com sh kitshn-install.sh
   ```

   It asks for the API token and the recovery key, and shows neither. Paste each one whole.

   If the installer stops, it says what to change. Run the same command again after that. Until the copy is back, kitshn stays shut and nobody gets in.

   Did you install kitshn again before you found the copy? As long as nobody changed anything there, the same command works.

3. Open the map and sign in as one of the owners that you named. A window says **kitshn came back from a copy**. kitshn is closed: only the owners that you named get in, public pages ask for a login, and no work starts. If you close the window, **Resume…** in the bar at the top opens it again.
4. Look at who gets back in. The copy knows nothing that happened after it, so somebody whom you removed since then can be back. Before Resume you can only take access and people away.
   - **Can control everything** comes first. **Others** come back with the access that they had. Choose **Show names** to see them.
   - Choose **Take out…** for each one who must not come back, and confirm. They lose all access. Somebody whose approval others need, or a machine, can lose only full control now. Take away the rest after Resume.
   - **Nobody could check this copy** means that it came back without its recovery key. Then resume only if you know everybody on the list.
   - **Good to know** names the addresses in Cloudflare that the copy does not know. kitshn closes them.
5. Choose **Resume kitshn** and confirm with your passkey. Now everybody else gets in again.
6. Do what is left. The window now says **After the return** and lists it. Later, **Back from a copy** in Health opens it again. An entry goes away when it is done, and the list goes away with the last one:

   | What it lists | What to do |
   | --- | --- |
   | A machine to connect again | Choose **Connect again…** and run its command on the machine. In another account [every machine needs this](machines.md#connect-a-machine-again). In the same account most machines connect by themselves. |
   | SSH on a machine | Run the command that it shows, once and as an administrator. |
   | A webhook without a token | Choose **New token** and give the address and the token to the service that calls the Action. The token shows only once. |
   | A secret without a value | Open the card and type it again. `(preview)` stands behind a value for previews. |
   | A Site without files | Publish it again. |

7. This kitshn has a recovery key of its own. Save it under **Settings → Copies**, and [export a new copy](infrastructure.md#keep-a-copy-of-kitshn). Keep the earlier key as long as you keep an earlier copy. The machine that kept the copies goes on in the same folder once it is connected again.

Without the map, use a terminal. `copies.returned` shows the list, and the last two commands resume:

```sh
export KITSHN_SERVER=https://kitshn.example.com
kitshn login
kitshn op copies.returned '{}'
kitshn login --passkey
kitshn op pause.set '{"paused":false}' --passkey
```

If a machine of the same account does not connect within some minutes, connect it again too. Its credentials can have changed after the copy.

kitshn closes an address in Cloudflare that the copy does not know, and keeps it closed after Resume. A card that gets this address opens it again.

### Without the recovery key

The installer stops, because it would lose something. If the key is gone for good, add `KITSHN_IMPORT_WITHOUT_KEY=1`. People, access, cards and settings come back. Every secret keeps its name and needs a new value. Nobody can tell whether somebody changed the file, so check each owner and each Action before Resume.

### Take a running kitshn back to an older copy

This replaces everything that changed after the copy. It takes only a copy from the same Cloudflare account. Download one under **Settings → Copies**. Then run the installer with it and one more setting:

```sh
KITSHN_IMPORT=kitshn.json KITSHN_IMPORT_REPLACE=1 KITSHN_HOST=kitshn.example.com KITSHN_OWNER_EMAILS=you@example.com sh kitshn-install.sh
```

When it asks for the recovery key, press Enter if this kitshn made the copy. An earlier kitshn had another key.

kitshn first keeps a copy of its present state. If that fails, nothing changes. Its name ends with `-return.json`, and the same command with that file takes you back again. As long as that copy is there, kitshn also keeps the files that the Sites had, also of Sites that the older copy does not know. Go on with step 3 above. Machines, SSH, the recovery key and the machine that keeps the copies stay as they are now.

To go back only for one app, use [Go back](active-sites.md#go-back-to-an-earlier-time) on its page.

## Recover a single-file Site

Some file Cards from before releases keep their file under a private key in R2. Only a record in the Durable Object names that key. A copy of kitshn includes the record, but not the file itself. The next version of such a Card is a release and no longer needs the record.
