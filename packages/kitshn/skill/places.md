# Where a card runs: place-edge, machines and the LAN

Every workload runs on a place. A place is the Cloudflare edge (`place-edge`, built in) or a [machine that joined kitshn](machines.md).

| Workload | place-edge | A machine |
| --- | --- | --- |
| `site` | Files in R2, served by the kitshn Worker; an Active Site keeps its data in a `SiteDO` | Releases on the disk of the machine, served by its daemon; an Active Site keeps its data in `site.db` beside them |
| `cf-worker` | Your Worker JS (`cfApp`, with `main`) | No |
| `compose`, `service`, `local-port`, `port` | No | Yes |

A new `site` or `cf-worker` card with no place runs on `place-edge`. `place-edge` is always online. It has no daemon, so it has no stats, no Session and no Jobs of its own. Before deploying a Site, choose `place-edge` or a machine in its panel ([the card panel](cards.md#places-on-the-map)).

## Which machine a deploy picks: sets and `runsOn`

Machines have no labels. Member sets group them.

- **Deploy machines** is the set of machines that you offer to the apps of repos. A first deploy lands only on a machine of it. Add a machine to it in the Who panel, as to any set. It stays: you cannot delete it.
- **Automated sets** follow what each daemon reports when it connects: `place:os-macos`, `place:os-linux`, `place:os-windows`, `place:arch-arm64`, `place:arch-x86_64`, `place:docker` (`docker info` answers) and `place:gpu` (an NVIDIA GPU, or Apple Silicon). The daemon checks Docker and the GPU again every 10 minutes. A machine reports them about itself, so they only pick machines: they hold no Wire, approve none and sit in no other set. The kernel keeps `all:people`, `all:machines` and `all:repos` from the verified identity of each Member; you may wire those. `all:people` holds every full Member. `all:signed-in` (**Anyone who signs in**) holds nobody and works only on a [Site on Cloudflare](active-sites.md#let-anyone-sign-in). A guest, whom sharing with an address created, is in no set. Nobody edits an automated set. The Who panel lists them in a collapsed Auto sets group, and no picker offers a `place:*` set for a Wire, an approver or a set.
- `runsOn` names Members by id (`place:arch-arm64`, `place:os-linux`, `place:docker`, a machine's card id) or by name in any case: one Member, an ordered list (the first entry with an online machine wins), or `{ allOf: [...] }` for the machines in every Member.

```ts
compose({ runsOn: "Docker" });                                 // any Deploy machine with Docker
compose({ runsOn: ["bigmac", "Macs"] });                       // bigmac, else a machine of the set Macs
compose({ runsOn: { allOf: ["place:docker", "arm64"] } });     // Docker and arm64
```

Your machine labels became sets in place: `deploy` became Deploy machines, a label such as `docker` or `arm64` the automated set of that fact, and every other label (`server`) a set of its own (`label:server`). A list in `runsOn` means "this one, else that one", so write a recipe that needs all of several sets with `{ allOf: [...] }`, such as `{ allOf: ["place:docker", "label:server"] }`. A name that no Member has, or that two Members share, fails the deploy.

## A site on a machine

Use a daemon that supports staged Site releases. Create the Card on that machine or set its place before the first deployment. Each deploy publishes one release.

```ts
docs: site({ output: "dist", hostname: "docs", spa: true, card: "docs-card" }),
```

```sh
kitshn op card.set_place '{"cardId":"docs-card","placeId":"<machine>"}'
kitshn deploy --app docs
```

- `kitshn deploy` sends the whole folder to the machine over a Session. The bundle goes directly to the machine. It can be up to 256 MB compressed and 1 GB extracted. The file manifest can be up to 1 MiB.
- The machine checks the files against the approved hashes in a staging folder. Activation switches the current release in one step.
- `spa: true` serves `index.html` for document navigations that miss a file or directory index. On both edge and machine Sites, `spa: { fallback: "__spa-fallback.html" }` selects a separate shell for mixed prerendered builds. Include that HTML file in the output. A client that sends no browser headers, such as a link preview, a monitor or `curl`, gets it too, unless its `Accept` rules HTML out. So does a service worker that passes the request on. Missing scripts, asset paths and API calls keep their 404. `autoindex: true` lists a folder with no `index.html`. `headers` adds headers to each answer, but never `Set-Cookie` or transport headers.
- Browsers and Cloudflare ask the machine before they use a copy of a file, so a new release and a lost access count at once. The machine answers `304` while the file is the same. To let them keep files for longer, set `Cache-Control` in `headers`. It then holds for every file of the Site, also for pages.
- The machine keeps 3 releases: the live one, the one before it and then the newest. An open page still gets [its scripts and styles](deploy-app.md#release-a-site-while-people-have-it-open) of the one before for a day. Go back with `kitshn op site.rollback '{"cardId":"docs-card"}'`.

An Active Site works on a machine too: give the `site()` its Active Site fields and deploy, and the daemon serves `/_kitshn/*` from `site.db` on the machine, with uploads in a folder beside it. Each backup of the site takes that data. Set `maxTotalBytes` in `uploads` if strangers can upload, or they can fill the disk.

### An Active Site on a machine

A page does the same on a machine as on the edge. Only the place of the work differs:

- **On the machine:** the state, keys, rows, queries, uploads and live updates. kitshn stores none of that data. A webhook writes its row there too, and kitshn only says whether its secret is right.
- **At kitshn:** the hooks, op buttons, notifications and crons, with their keys, their queue and their retries. The machine passes on the call of the visitor with their login. kitshn checks this login itself, and takes it only from the machine that runs this site.
- An upload or a new row starts [event handlers](events.md#work-on-an-uploaded-file) as on the edge. The file stays on the machine.

**You trust the machine with its visitors.** It gets their logins, so whoever controls it can send hooks and press buttons of this app as somebody who signed in, for as long as that login is valid. The request of a first deploy says so, and so does the one that first adds a hook, a button or a notification. An op that needs a passkey sends the visitor to the map, so no machine can press it for them.

While the machine cannot reach kitshn:

| What | A visitor gets | Afterwards |
| --- | --- | --- |
| Hook, op button, notification, status of a queued call | An error at once: `kitshn-away` when nothing happened, `unconfirmed` when the call can have arrived | Nothing is made up. The visitor tries again. |
| Webhook with a secret | 503 | Its sender tries again, as most services do. |
| State, keys, rows, queries, files | They work for up to 2 minutes, then 503. Without kitshn the machine cannot know who lost access. | They work again. |
| Event of a new row or file | The visitor sees nothing of it | It waits in `site.db` and goes out within a minute. |

A queued call that kitshn has already goes out without the machine, and so does a cron.

A site that is only on the local network (`ingress: "lan"`) can use hooks and crons, and their content then goes through Cloudflare. Its visitors have no login, so op buttons do not work there, and notifications need a public address.

Known limits:

- `card.set_place` cannot transfer a deployed release or Active Site data. To take a live site to a machine, [deploy it with `runsOn`](places.md#move-a-live-site-to-your-machine). See [Places on the map](cards.md#places-on-the-map) for placement and recovery.
- `site.kv_*`, `site.rows_list`, `site.rows_mutate` and `site.uploads_stats` work on both. `site.sql`, `site.export`, `site.import`, `site.upload_add` and `site.upload_read` work on `place-edge` only. A backup of the machine holds all data of its sites.
- A machine gets its update of kitshn before it can take these features. Until then a deploy that uses them says which machine it waits for, and changes nothing.
- A site on a machine needs a Mac or Linux. A deploy passes over the Windows machines of `runsOn`, and refuses when there is no other.
- A published site cannot leave its machine. If its `runsOn` names other machines, the deploy stops and changes nothing. Without `runsOn`, the site stays where it is.
- A person is one person on a machine, with all of their logins. What a login wrote before your machine knew this belongs to the person from the next visit with that login. Until then their other logins do not see it as theirs.
- Only Members sign in to a site on a machine. It cannot have a Wire to **Anyone who signs in**.

### Move a live site to your machine

Add `runsOn` to the recipe of a site on `place-edge` and deploy again. The site then runs on that machine, with its keys, rows and files. Nothing else in the recipe or the page changes.

```js
site({ output: "public", runsOn: "bigmac", /* everything else as before */ });
```

1. You need `control` on the card and on the machine. If you need an approval for it, there is one request. It names the machine and what leaves Cloudflare.
2. The files go to the machine first, while the site works as before. The deploy shows how many are left.
3. Then the site takes no change, usually for some seconds. Whoever saves something reads that nothing was saved, and can try again. Until the new address answers, the site can stay read-only. Reading goes on.
4. The machine compares every file, key and row with the original. Only then does the address go there.

Hooks, waiting calls and crons do not move, because kitshn runs them at both places. The move sends none of them twice. As everywhere, a call can go out again when its answer got lost.

**If something goes wrong,** it depends on when:

- **Before the switch,** the site goes on at Cloudflare by itself and takes changes again. Run the same deploy again within a day, and it goes on under the same approval. You can also remove `runsOn` and deploy as before. The machine deletes what a failed move left, usually after a day, once it is connected.
- **After the switch,** the machine has the data, and only the address can still be missing. The site stays read-only until it answers. Run the same deploy again to see what it waits for.

**There is no way back.** kitshn cannot move the site back to Cloudflare, and `site.go_back` ends, because a machine keeps no history. From the move on, only backups of the machine hold the data, so turn them on first.

**The copy at Cloudflare** stays for 7 days. Nobody can read it after that, and kitshn deletes it then, or at once when you delete the card. Whoever has `control` can read it in that time, with all of its files:

```sh
kitshn op site.export '{"cardId":"club","beforeMove":true}' > club.json
for id in $(jq -r '.uploads[].id' club.json); do
  offset=0
  while [ "$offset" != null ]; do
    part=$(kitshn op site.upload_read "{\"cardId\":\"club\",\"id\":\"$id\",\"offset\":$offset,\"beforeMove\":true}")
    printf %s "$part" | jq -r .base64 | base64 -d >> "$id"
    offset=$(printf %s "$part" | jq .next)
  done
done
```

- The copy also holds what somebody deletes on the machine during these 7 days. If a person asks you to delete their data, remember this copy.
- Cloudflare itself keeps the history of a database for [up to 30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api). kitshn cannot shorten that, and does not read it after the move.

kitshn refuses these moves before it asks anybody, and says what to do:

- The keys, rows and list of files have more than 16 MiB together. Files themselves do not count.
- The site has a Wire to **Anyone who signs in**, an address without a domain of yours, or an open preview.
- A query uses `WITH`.
- A handler for its new files can run on another machine. Only the machine of the site has the files then.
- No machine of `runsOn` is connected, or the machine has no tunnel or waits for its update of kitshn.

After the move, `_headers` and `_redirects` have no effect. Somebody who edits a row at the moment of the move can get one conflict (409) and has to save again. A [recovery handle](site-examples.md#recover-an-edit-upload-queued-call-or-button-press) of a row or a file from before the move ends: it answers as unknown, so look whether the row is there.

## Move an app to a site

A static app that runs as a Worker (`cfApp`) or a Compose app moves to `site()` with one recipe change:

1. Change the app in `kitshn.recipe.ts` to `site({ output: "dist", hostname: ... })`, with the same app key.
2. Merge the change. The deploy of a GitHub Actions run of the repo moves the card: a local deploy cannot find the card of an app without `card`, so it cannot move one. If the deploy needs approval, it exits with code 3 and prints an `/ask` link.
3. Approve on `/ask`. The page shows the driver and place before and after, what kitshn retires, what it deletes for good, and the hostnames. If a long list of deletions does not fit, read it to the end to turn on **Approve**. Approve it in the card's own Room: the approver picks no other Room and adds no Wires.

After approval, kitshn reruns the workflow. The card keeps its id, Room, Wires, links and keys.

1. The CLI builds the Site before requesting approval. The approval covers the files, configuration, destination and resources to retire. A different build needs a new decision.
2. The CLI stages the files in a new R2 revision on `place-edge`, or on the current Compose machine if you set `runsOn`. A failed build or upload leaves the old app running. On `place-edge`, the CLI uploads up to eight files at a time. It tries a file up to four times after a dropped connection, HTTP 429 or 5xx without an op answer, or an `internal` error. A retry writes nothing new if the file is already staged. A denial, Ask, invalid or changed release stops the upload at once. After the first final failure, the CLI starts no new upload, waits for uploads in progress and does not activate. Run the deploy again.
3. kitshn activates the verified release, which makes the new files current. Verify the address separately. kitshn then checks its DNS, Access and Worker route or machine tunnel. Until those checks pass, the release stays in the `routing` state and kitshn leaves the previous Compose project or Worker in place.
4. kitshn stops the approved Compose project and keeps its volumes, or deletes the approved Worker deployment and its listed KV namespaces. Deleting the Worker also destroys its Durable Object data. Copy out what you need first. Undo cannot restore that data.

If the deploy stops before the end, run the same workflow run again. It continues the same release under the same approval. The previous app serves until the release is active. A failed cleanup leaves the new Site active. The next deploy tries the cleanup again, if its caller started the move or may do all of it without an approval. If the old deployment, storage mapping or project changed, kitshn leaves it alone. The same counts for a Compose app when you delete the card of its machine. A Compose move needs a known release. A move to a machine needs a verifiable tunnel. Resolve pending retirement before workload removal or card deletion. A deleted machine Site keeps its card id reserved. The edge cannot erase the local database.

### Static rules on the edge

For revisioned edge Sites, kitshn reads the root `_redirects` and `_headers` files at activation. Each file can use up to 16 KB. Check the rules before a move. Only these forms work.

- Replace a catch-all `200` rewrite with `spa: true` or a named HTML fallback. The CLI rejects unsupported rewrites when it can inspect the build output.
- Match a path with at most one `*`. Redirect to a local path or an HTTPS URL. Use `:splat` once in the destination path for the matched text. Supported codes are 301, 302 (default), 303, 307 and 308.
- Put header lines under a path. Use `Content-Disposition: attachment` for downloads. Public responses also accept `Cache-Control` and `Access-Control-Allow-Origin`. Private assets use `private, no-cache` so browsers must recheck access before reuse. Private redirects and errors keep `private, no-store`.

### Who may move a card

- The move needs `control` for `release.deploy` on the card and on its Room, as a first deploy does, and the op that retires the old app on the card (`cf-app.teardown` or `compose.remove`). A Wire for `deploy.ensure_card` alone does not do. A repo with an `asks` Wire on the Room gets the Ask, and an Owner moves it at once.
- A repo moves only a card that it deployed.
- kitshn refuses the move while a preview card of the app runs: close those pull requests first.
- The pull request that makes the change gets no preview: its deploy skips the app with a note, and its check passes.
- An app with `card` set never moves: its deploy fails with a hint. Remove `card` from the app and deploy from a GitHub Actions run of the repo so that its deploy moves the card.
- kitshn moves no Worker onto a machine, and no Compose app or site to another machine.

## Deploy a Site to an existing card

`release.deploy` takes a Site release only on a Site card, or on a Compose or Worker card that it moves. Choose where the deploy runs:

- **From your machine**: set `card` in `kitshn.recipe.ts` to a Site card that you control, then run `kitshn deploy --app <key>`. A local deploy of an app without `card` fails, because only a GitHub Actions run tells kitshn which repo the app belongs to.
- **From CI**: leave `card` out and run `kitshn deploy` in a GitHub Actions run of the repo. The run finds the card of the repo and app key, or asks to create it.

For an imported folder, check the Card, its address and who has access with `kitshn show <card>`. Only if it has **no workload** and the owner wants to use that Card as a Site, propose the following change under the original identity. Replace the example ID and hostname. This operation replaces the workload configuration. Never use it to overwrite an existing workload, convert a single-file Card or switch a running service.

~~~sh
kitshn op card.set_capability '{"cardId":"guide","capability":"workload","config":{"driver":"site","hostname":"guide.example.com"}}'
~~~

This sets the workload on the same Card. It does not transfer files or change Wires. Check the address and access before continuing. Set `card: "guide"` in the Site recipe and deploy the complete folder. Once activated, the release supplies the files at that address. Site deploys can return a separate Ask. Use `kitshn asks wait` and follow the decision. The deploy flag `--wait-for-approval` applies to Worker uploads.

## A single LAN workload on a shared machine

Set [LAN ingress in the recipe](deploy-app.md#serve-an-app-only-on-the-lan) to keep a workload off the Cloudflare Tunnel while other apps on its machine continue using it. The map shows **LAN** and the Card panel shows **Ingress · LAN only**. This setting alone grants nobody access. A LAN port open to everyone has a separate **LAN · Everyone** label.

The first per-app LAN setting on an installation prevents rollback to Workers that do not understand it. Keep a compatible Worker build available for recovery. An existing app needs control of both its Card and its machine to switch to LAN. Omitting the setting on a later deploy keeps it on the LAN. To publish through Cloudflare again, deploy a separate Card and verify its access before retiring the original.

## A machine on the LAN only: `ingress: "lan"`

By default a machine serves its cards through a Cloudflare Tunnel, behind Access (`ingress: "tunnel"`). On a corporate network or a private VM, turn Cloudflare off for every card of the machine:

```sh
kitshn op place.set_ingress '{"placeId":"<machine>","ingress":"lan"}'
```

On the map, the ingress control of the machine card does the same. With `lan`, kitshn makes no DNS record, Tunnel route or Access application for any card of that machine. A card stays on its loopback port or socket. You reach it:

- on the same machine, through the loopback mesh (`http://<card>.kitshn.localhost:4783`, see [the loopback mesh](remote.md#reach-your-cards-from-local-tools-kitshn-mesh)),
- from another machine, with `kitshn forward` or a Session.

To open a card to the LAN, give `everyone` a `view` Wire on it and set `lanPort` in its workload. The daemon then listens on that port of every address of the machine and passes each connection to the card. The map shows such a card with a `LAN · Everyone` badge and its port. Remove the Wire, or enter Lockdown, and the port closes. On the machine, check `daemon.lanDoors` in `kitshn status --json` for each LAN port and any error.

The session host of the machine keeps its Tunnel, so Sessions, `kitshn run` and `kitshn ssh` keep working.
