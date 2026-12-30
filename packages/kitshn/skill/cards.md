# Cards and their capabilities

A card has no type. It has a name, an icon and notes, and it holds capabilities: a workload that runs (a site, a Compose app, a service, a Worker, a shared port), a place (a machine, or the built-in `place-edge`), a proxy, a repo, a zone, Actions, an Active Site (`data`), or the capability of an external plugin such as T3 Code. The map draws each card from its capabilities. Any card can also hold secrets and values.

## Find a change

- Use **Map** to see relationships and permissions. Create a Room or Folder with its selected cards and Wires in one change. If a step fails, the map stays as it was. One Undo covers the whole change.
- Use **Inbox** to answer requests. Each one shows what it does, with its buttons below. **You asked** holds your own: whom each waits for, and which one everybody approved, so that you do it again. Check who gains or loses access and what cannot be undone. Two times show on each request: how long the access lasts, and how long your approval counts. After your answer, the request says what became of it.
- Use **Activity** to see who did what. Select a row for its request, its output and what to do next. **Undo** shows on the changes that kitshn can take back. It cannot reverse an external action.
- Use **Activity → Deploys** to see which apps are live. A label shows only when something is off. Select an app for the version that its target reported. Restart it or roll it back from its card. Check the route before you retire an old app.
- Use **Health** to see what needs you. **Fix now** holds what somebody notices today: an app that is down, a page that does not answer, more access than the map says, or a limit that stops everything. The number on the tab counts exactly these. The rest is under **Can wait**. When a Worker outside kitshn holds the address of a card, **Take over…** shows an owner which Worker loses it before anything changes. Open a row for the error, the raw names and **Ignore**. Health says when a check did not run.

## Get notifications on your phone

kitshn can tell your phone about new requests, failed Jobs and offline machines. A tap opens the page that it is about.

- **Android:** open kitshn in Chrome, then **Settings → Install app**. If the button is missing, use **Install app** in the menu of Chrome. Open **Settings → Push notifications** in the app, select **Subscribe this browser** and allow notifications. This also works in Chrome without the app.
- **iPhone and iPad:** open kitshn in Safari, tap **Share**, then **Add to Home Screen**. Open kitshn from the Home Screen and sign in again if it asks. Then select **Subscribe this browser** as above. Notifications work only in that app.

Under **Notifications** you can mute each kind or snooze it for an hour. To stop them on one device, select **Remove** beside it. The app needs a connection, because kitshn stores no pages on the phone.

## Drop a page on the map

Drag an HTML page, Markdown document or site folder onto a Room. Under **Make it**, focus or hover over a choice to see what it does. **Other formats** lists inputs for other plugins and shows which capabilities the map can verify.

The local preview shows a static view of the front page with inline styles. Scripts and external resources stay off. A large page or a page that needs JavaScript may have no preview. Review the source before publishing.

Open **Room** to browse Folders. The arrow expands a branch without selecting it. Check the audience after changing Rooms. For a Site, choose a suggested address, enter your own or leave it blank to save the Site without a web link. Kitshn checks the address before creating the Card and again when you deploy.

When a change requires a passkey, Kitshn tries to open confirmation from the action you chose. If the browser blocks the popup, use the confirmation button to continue.

## Share a Card or Room

Open **⋯ → Share** to see the Access Matrix. Select a direct Wire to edit it. Select a dashed Wire to see who inherits access and where it comes from. **Some access is hidden** means other Wires, group members or Site rules may apply. Open the source Room to manage an inherited Wire. Installation-wide access is shown for context and cannot be edited from a Card.

Choose **Share** and type a name or an email address. An address that nobody has shows as **New guest**. The review then covers the person and the access together. If you do not control the whole map, it asks somebody who does. Choose **Finish sharing** after the approval. The default is **View** without an end. Choose an end under **Expiry**, or **Until…** for a local date and time. Review the time zone, recipient and affected Cards before saving. The Wire starts when the map changes and ends at the displayed deadline, even if nobody opens the link.

**Review access** shows what changes before you confirm it. Its small arrow has **Share without review**, except for a share with everybody on the internet. kitshn sends no email: send the person the link of the Card or of your kitshn yourself. A Card link opens that Card on the map. A Room link opens the map. The recipient signs in with the email you invited. Forwarding the message grants no access.

For a group, agent or scoped Wire, choose **+** beside a level. Search long lists by name, type or Member ID. Check the ID when names match. Expand **Operations, approval and passkey** to limit the Wire. A private page opens to a Wire that needs a passkey after one passkey login, which lasts 24 hours. Choose **Review access** to check the effects. **Back** returns to your draft.

- A Room Wire reaches current and future Cards, including Cards in Folders. Private takes no direct Room Wires. Moving a Card into Private removes its direct Wires. Top-level access still applies.
- [Guests](cards.md#share-with-someone-who-has-never-signed-in) get only what is shared with them, and leave with their last share.
- Sharing a Card does not share its machine. Somebody who may not see the machine reads that the app runs **on a machine that you can't see**.
- If you need approval, return to Share in the same tab and choose **Check approval**. **Finish sharing** appears after the approval and current access have been checked again. A change inside a Room can require a new review. Choose **View access** to inspect current Wires, **Resume approval** to return or **Cancel request** to stop a pending Ask or revoke your unused one-time approval. Cancelling cannot remove a Wire that already took effect. If the outcome is uncertain, check the current Wires and Activity first.
- **Copy address** never grants access. Anyone who receives the URL needs their own access unless the Card is public. A Card without an address still works on the map.
- To make a Card public, choose **+** beside **View**, select **Everyone** and choose **Review access**. Confirm with **Make public**. Review the affected Cards and Site data. Check the actual address with the intended audience before announcing it.

Select a direct Wire and choose **Review removal** to see which grants remain. **Remove Wire** removes only that source. The original approver can withdraw a whole approval from its approval page. Removing one connected-app Wire leaves its other grants alone. A map change cannot recall downloaded copies. Enforcement at an offline machine or an external login service can lag behind the map.

### You can give only what you have

A share gives no more than you hold there yourself: not a higher level, not more operations, and no later end. If yours asks for a passkey or an approval, so does the one you give, unless you just confirmed with that passkey.

The same holds for every other change that gives access:

- **Move a Card or Room** to a Room that other people reach.
- **Move an app to a machine** that other people control. Whoever may run commands or services there, open its ports or use SSH reaches all that the app keeps on it.
- **Undo** a change that took access away.
- **Change people:** add somebody to a group or an account, or give a Member another login.
- **Let a device or a machine in,** which then gets what its group has.

If you may make the change but do not hold what it gives, kitshn asks one owner. They read who gets what, and their yes counts for this one change. An Undo asks as a whole. An event, a Site button or a pull request run cannot ask, so kitshn refuses there. A deploy that moves an app to such a machine is refused too, before it sends any file. Whoever controls all of kitshn for good is never asked.

kitshn knows only its own shares. Whoever has an account on the computer itself, and an agent that runs there, can read the files of its apps without any share. Keys that a deploy or a build brings to a machine that you share are not covered by this rule either.

An agent with every operation (`*`) on all of kitshn holds operations and not the full level. So it asks when it moves a Card into a Room that is shared with a person. It asks nobody when it makes a new Card there.

### When a public page closes

Public static Sites and files with their own address can stay online for up to 48 hours after Kitshn reaches its daily limit. Timed access still ends on time. Active Sites and pages that need a login require Kitshn to be available.

Remove public access on the map or choose **Lockdown** to close all public pages. Everyone who can see the Card can follow the change. While the map says **Closing**, someone may still open the page. Wait for **Closed**. Copies people already saved stay with them.

### Stop all public pages

Add `/stop` to your map address, for example `https://kit.example.com/stop`. Sign in as an owner and choose **Stop all public pages**. This works even when the map will not load. Allow five seconds for public pages and files to close. Public apps on machines stay open.

When the map is available, check which pages still have **Everyone** access. Resume Kitshn first if it is paused. Choose **Restart public pages** on the map and confirm with your passkey if asked. A page you made private stays private.

During an outage, the last confirmed owners can stop pages. Someone who just lost ownership may still stop them until the change takes effect. Restart uses the current permissions for Pause. The stop survives the daily reset. A version from before this feature ignores the stop if you roll back.

## Share with someone who has never signed in

On the map, choose **⋯ → Share → Share** and type their email address. In a terminal, this one command adds the person and shares the Card:

```sh
kitshn access grant menu dana@example.com --level view --until friday
```

- **The person becomes a guest.** A guest opens only what is shared with them. They are not in **All people** (`all:people`) or in any group, and they approve nothing. They leave the map with their last share: when it ends, when you remove it or when you undo it.
- **One approval covers all of it.** Adding a person needs control of the whole map. If you do not have it, the command prints one Ask link. The access starts with the approval. For the text to send, run the command again with the exact end that it printed, or add `--wait-for-approval` to wait in the terminal. The approver sees each full address. Check it letter by letter.
- **Addresses are private.** Only that person and whoever manages all Members see an email address. If you control only some cards, share with somebody who is already here by their name or Member ID from `kitshn access <card>`. That asks nobody. An address that you type asks an owner. While that request waits, whoever can approve it reads the address whole. Somebody who can only deny it reads "somebody at example.com" instead. Once it is over, everybody but you and whoever manages all Members reads only "somebody".
- **Send the invitation yourself.** The answer holds a text for each person whose address you typed or may see, with the link and the address to sign in with. `--json` has it as `people[].invitation`. kitshn sends no email.
- **`--until` takes** `3d`, `friday`, `"friday 18:00"` or an exact time such as `2099-01-01T12:00Z`. A day means the end of that day on your machine. The answer shows the date, the time and the time zone.
- **Name several people** in one command to share with all of them. One Undo takes everything back.
- **Running it twice does no harm.** The same command with the same end changes nothing and prints the invitation again. A guest who comes back later finds what they wrote in an Active Site.

To keep a person after their shares end, an owner makes them a full Member. They then also get everything that **All people** can open. In **Who**, select the guest and choose **Make a full Member**. In a terminal, use the `memberId` from `kitshn ls --kind member dana@example.com`:

```sh
kitshn op member.set '{"memberId":"dana-id","kind":"leaf","name":"Dana","verifier":"person","externalId":"dana@example.com","guest":false}'
```

## Change who is in a group

In **Who**, select a group or an account to rename it, or to add and remove people. In a terminal, say only what changes:

```sh
kitshn op member.set '{"memberId":"family-id","kind":"set","add":["dana-id"],"remove":["sam-id"]}'
kitshn op member.set '{"memberId":"family-id","kind":"set","name":"Family and friends"}'
```

What you leave out stays. A new name changes nobody, and `add` removes nobody. For an account, `kind` is `identity`.

## Share with a machine

A machine can use a Card itself, for example a Card that its scripts call. Name it with `machine:` and its name or Card ID (`kitshn ls --kind machine`), as many as you want:

```sh
kitshn access grant models machine:attic machine:cellar --level use --permanent
```

**Whoever can run commands on the machine gets this access too.** The request says so for each machine. An agent on the machine is somebody else and gets nothing by it. To check the access first without asking, use `kitshn ready wire.set models machine:attic --level use --permanent`.

## Put a new version on a Card

Open the Site or file Card and use **New version**. Choose a file or a folder, or drop it there. Then select **Publish new version**. A new version holds exactly the files that you choose. Files that you leave out go offline. The address and the access stay.

If you may only ask, one request covers exactly these files. After the approval it goes online by itself while the card stays open. Later, choose the same files again. To go back to an earlier version, publish its files again.

## Continue an interrupted Site drop

Open **Activity → Problems** or the Site Card with the same login. Kitshn keeps the file list and checksums on the server. The browser keeps a request reference until the first reply. If Card creation is unconfirmed, check the Room before dropping again.

- **Check approval** follows the existing Ask. After approval, continue with the original login. An approval starts the deploy, and the upload then has a day to finish. After that, request a new approval.
- **Continue** checks the upload and activates the Site if all files are present. If files are missing, choose the original HTML file, Markdown document or folder, including either `dist/` or its parent for a built Site. Kitshn compares the paths and contents locally and sends only missing files. Review changed files before starting a new revision on the same Card.
- A Site without a link finishes at activation. **Routing unconfirmed** means the revision switched and Kitshn is checking the address. The map offers the link once the route is confirmed, and at once when the version before had the same address. kitshn finishes a Site at Cloudflare by itself, also when the deploy was cut off. After about four minutes the Card says what it waits for. Use **Check routing** to look at once. If cleanup is pending, retry it, or deploy again: the next deployment finishes it.
- **Cancel deployment** stops a pending drop. The Card and staged files remain. The Card accepts only releases. A new drop creates another Card. After activation, check the active revision before making another change.

This recovery path covers every new page and file from the map. A **new version** of an existing Card goes on in the Card itself: open it and choose the same files again. Kitshn finds the version that you started and sends only what is missing. Visitors see the version before until then. If somebody published a newer version meanwhile, Kitshn says so and replaces nothing. Resume a repository deployment in its workflow. A machine Site may need its entire bundle again.

## Review a request for a new Wire

Check the recipient, access level, card or Room and expiry before you approve.
A share that you approve stays in effect until its end, or until someone removes it. So its button says **Approve**. **Approve once** covers only one call.
Follow [`ask.read.nextAction`](local-cli.md#read-the-next-action). Only `retryExact` and `resubmit` tell the original client to repeat the unchanged call. With `verify` or no guidance, check current access without resubmitting.

A request to create a Room says what the creator may do in it. An agent that must ask also asks for each change in a Room that it makes if you approve once. If you approve for longer, it controls the Rooms that it makes in that time without asking. Rooms from before this rule keep their Wires. To make the agent ask there too, edit such a Wire on the map and choose an approver.

A set can include **Everyone**, even through another set. The request then shows **Open to the internet**. **Approve** works only after those lines were on screen.
The first example gives one person edit access. The second gives public read access through a set.

| One person | A set that includes Everyone |
| --- | --- |
| ![Robin can use Journal](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/images/individual-wire.png) | ![The Open to the internet warning on the Crew grant](https://github.com/Yarden-zamir/kitshn/blob/main/docs/user/images/public-wire.png) |

## The card panel

Click the Kitshn logo to return to the map. Double-click a card name on its tile, in a folder preview, inside an open folder or at the top of its panel to rename it. Double-click a Room or Folder title to rename it too. On a touch screen, use the menu.

Open a card on the map to see its panel. The panel has one section for each capability of the card, so a card shows only what it holds. A section of an external plugin shows the config that the plugin wrote.

The panel starts with the name and notes of the card. With `control` on the card you change them there (`card.set_data`); the card menu on the map has **Rename or edit notes**, which opens the panel. Without `control`, the panel shows the notes only.

## The Screen and the views

kitshn makes a card with the name **Screen** in Private. It holds the places of the Rooms and cards on the Map and the List. Whoever has **Control** on it places what they see for everybody. When anybody else moves a tile, it goes back and the page says why. You can rename the card or move it to another Room, but the only Screen stays.

### Several Screens

Another Screen shows the same Rooms and cards with places and views of its own, such as for a display in the kitchen. Open the first tab, **Map** or **List**, and choose **New Screen…**. It can start with the places of the one that is open. Your device stays on its own Screen unless you say otherwise, and the link for a display comes right after. With two or more, the first tab says which one this device shows. A phone has room for one name there: **Map** or **List** on the Screen that new devices show, and the name of the Screen on any other.

- **Which one a device shows:** open the first tab and choose it under **Screen of this device**. The device remembers it. You see a Screen there if you see its card.
- **What it shows:** open its card. Choose the **Views on this Screen**, what it **Opens with**, and whether **Devices that chose no Screen show this one**.
- **A display on the wall:** choose **Copy link for a display** on its card and open that link there. It shows nothing around the view. **Show the bars** brings them back, and **Hide the bars** takes them away again.

### Let an agent open something in front of you

Share the card of a Screen with your agent, at **Use**. Then it can open a card, a request or an address on the page that you used last:

```sh
kitshn op screen.open '{"cardId":"<screen card>","open":{"cardId":"<card>"}}'
```

- The page says who opened it. **Pause** stops them in this tab. **Back to Health**, or whatever stood there before, is one press away.
- What waits for your press ends when you choose another Screen.
- While you type or a form is open, it waits as a line at the bottom until you select **Yes, show it**.
- The share editor proposes to ask you first. Under **Who**, choose the agent to change that.
- Without an open page nothing happens, and the agent reads why.
- An agent of nobody, a machine or a repository needs **Control** and `screen.open_any`. That also reaches every page of a Screen, such as the display in the kitchen: `"on":"all"`.
- An event can do it too: `run: { op: "screen.open", input: { cardId: "<screen card>", open: { cardId: "<card>" } } }`. See [events](events.md).
- A button of your app can do it too, with `op: "screen.open"` and the Screen as its `cardId`. Whoever presses it and whoever set it up both need **Use** on the Screen. The page names your app.

The Map and the List are Members too, under **Who** → **Views**. Each starts with one share of everything. That share gives nobody access: a view shows and does only what you may. To limit what a view can do, change its share. For example, set the share of the Map to **Use**. Then nobody can move or delete a card from the Map any more, while the List still can. What the share does not allow looks off in that view and says why. The panels of kitshn, the command line and agents stay as they are: they need your access only.

The List shows the website of a card below its row, where the Map shows it on a large tile. It shows the picture of the website where there is one, and else the website itself. **Previews** at the top hides them all on this device. A website that adds its own steps to the history takes one press of Back for each.

A view can also **ask you first**. Open **Who** → **Views**, choose the view, and select **Ask me first** under **Questions**. kitshn then shows each change on its own page before the view makes it: what changes, and who gets or loses access. It also asks before the view gets a secret, the clipboard of a machine, an uploaded file or a copy of all data of a Site. What kitshn itself shows of a card comes without a question, such as its state, its logs, the output of its Jobs, and the rows and keys of a Site. Nothing happens without **Yes, do it**. Escape, a reload or another view means no. A view that only looks never asks, so a share that lets it do no more offers no **Ask me first**.

A view can also ask for something while you do nothing, such as every minute. Then no dialog comes over your work. A line at the bottom says "Machines wants to change something", and **Look at it** shows the question. Until then nothing changes. **Pause it** stops that view in this tab.

- **Do not ask again…** lists what the view may do without asking from then on, the smallest first. What already waits and is covered runs too. **Ask me first** brings the question back.
- **No, and pause this view** refuses all that waits. The view changes nothing in this tab until you select **Let it go on**.

Any other share can ask the person at the page too: choose **The person at the page** where a share names who approves, or use `--ask-at-page` with `kitshn access`. A program has no page, so it gets nothing from such a share, except on a Screen: there the page asks that it reaches.

**Who has access** lists the views below the people. If you remove the share of a view, that view shows a message in the place of your Rooms, with a button to share everything with it again. kitshn never brings the share back by itself.

## Delete a card

**Delete card** in the menu of a card takes the card and its direct Wires off the map. If an app of the card is on a machine, the map names the machine and the folder and gives you two buttons:

- **Delete only the card** removes nothing on the machine, so an app loses no data when somebody deletes the wrong card. Its public address closes, and its folder, data and images stay until somebody removes them. **Undo** in History can bring the card back, and the app is still there.
- **Remove app and delete card** first checks that the card may go. A card that holds secrets or values, or that another card links to, has to stay. The dialog then says why, and nothing was removed. Else it removes the app, and deletes the card only once that worked. If the machine is offline, refuses it or gives no answer, the card stays and the dialog says what is known. **Undo** then brings back only the card, not the app. You see this button if you may do both. Each of the two asks for the passkey or the approval that it needs. If the removal waits for an approval, delete the card after the app is gone.

A request to delete a card says what stays on the machine.

**Remove app…** in the card removes the app and keeps the card, so a new deploy brings the app back. Both ways leave the same:

| App on a machine | What goes | What stays |
| --- | --- | --- |
| Compose | The containers, the images that kitshn built and the kept versions. With a tick also the volumes and the data. | The volumes and the data in `apps/<cardId>`, without the tick. Images that Docker pulled from a registry. |
| Service | The process, its settings and its source. | The data and the logs in `apps/<cardId>`. Delete that folder yourself. |
| Site | The files, the earlier versions and the data in `sites/<cardId>`. kitshn asks for a tick, because a Site goes only together with its data. | Nothing. |

In a terminal, use `kitshn op compose.remove '{"cardId":"<cardId>","volumes":false}'`, `service.remove` or `site.remove`. The last two take only the `cardId`, and `site.remove` deletes the data without another question.

These folders are in the [data folder of kitshn](machines.md#what-stays-on-the-machine) on that machine. The ID of the card is in `kitshn show <card>`.

If you deleted only the card, bring it back with **Undo** in History and remove the app then. If Undo cannot do that any more, look on the machine: `docker ps -a`, `docker volume ls` and `docker image ls` show what a Compose app left. Its names start with the ID of the card, and the images of kept versions with `kitshn-rel/<cardId>`. Copy the data that you need before you delete anything.

While an app is in use, kitshn keeps its last five versions with their images (`KITSHN_KEEP_RELEASES` on the machine), and a deploy removes older ones. Nothing cleans up after a card that is gone.

## Change a card icon

Open a card and click the icon beside its name, or choose **Change icon…** in its menu. The two previews show how the icon looks at different sizes. **Save icon** changes the shared map for everyone who can see the card. The website and its browser tab keep their own favicon.

- **Automatic → Best available** follows the site favicon, then existing map artwork, then the card symbol. Settings can hide automatic favicons in this browser.
- **From capabilities** lists each supplied icon under its provider’s name. In the demo, open **trek-site** to see the website favicon, Camera 📷 and Journal 📔 together. Choose Journal to follow its icon. If Journal disappears, the map uses the card default until Journal returns or you choose another source.
- **Website favicon** follows the first web address on the card, even if automatic favicons are off. Kitshn checks the workload first, then connected plugins. **Refresh** checks that address again. Deployment artwork appears separately. **Built-in symbol** uses the Kitshn default.
- **Custom** lets you choose a symbol and color, paste one emoji or upload a PNG, JPEG or WebP up to 100 KB. This works on cards without a site too.

You need `control`. A Wire may require a passkey or approval. Uploading and applying an image can each need approval. After approval, reopen the picker in the same tab and save the same selection. For an image, choose the same file again. Reloading the tab clears the pending image reference. Choose **Automatic → Best available** to reset the icon, or use History to undo the change.

### Set an icon from the CLI

With `control`, use `card.set_data` to follow a capability that supplies an icon, set a custom symbol or reset the choice with `null`. The CLI and MCP use the same [operations](https://github.com/Yarden-zamir/kitshn/blob/main/docs/reference/operations.md). For a PNG, JPEG or WebP up to 100 KB, call `card.stage_icon` with `cardId`, `contentType` and `base64`. Pass the returned `icon` to `card.set_data` on the same card. Reuse that reference if the second operation needs approval.

```sh
kitshn op card.set_data '{"cardId":"<cardId>","icon":"cap:external:journal"}'
kitshn op card.set_data '{"cardId":"<cardId>","icon":"symbol:cloud:blue"}'
kitshn op card.set_data '{"cardId":"<cardId>","icon":null}'
```

## Add or remove a capability

Open **+ Add capability**. Unavailable choices explain what the card needs. Choosing a setup opens its editor or a confirmation.

| Group | What you can do |
| --- | --- |
| Run | Choose one workload. A website or Worker can start on the edge. Compose and services need a machine. Deploy separately to start the workload. |
| Connect | Link a GitHub repository, configure an API proxy or connect a local or shared port on a machine. Use a separate card for a proxy when a machine route or store link is already in use. Linking a repository also requires control of the top Room. Its card then shows [which branches and tags deploy](deploy-app.md#choose-which-branches-and-tags-deploy). |
| Automate | Name a command or API call and optionally schedule it in UTC. Commands need a machine. Previews cannot run schedules. Webhook setup opens Automation on a multi-file website. |
| Store | Add a secret or a plain value, set a vault preview policy or open Data on a multi-file website to manage collections and queries. |
| Integrate | Check T3 Code registration in Machines, inspect installed plugins or [join a machine](machines.md). Plugins register their own capabilities. Joining creates a separate card. |

When a card has no place, deploy to a machine with a recipe to start a machine workload. See [how a deploy picks a machine](places.md#which-machine-a-deploy-picks-sets-and-runson).

- A section has **Remove** when `card.remove_capability` may remove that capability and no other capability of the card needs it. The panel asks first before it removes a capability that Undo cannot restore, such as a workload, and before it removes a preview policy that keeps the keys of the card out of previews.
- Changes need `control` on the card. A Wire can require an approval or a passkey.
- A vault’s `values_meta` controls preview access per card and per key. When you share a vault with a repository, the page of the share says if its pull requests can read keys too. The keys live separately. If you remove this policy, the card keeps the keys. See [places](places.md#which-machine-a-deploy-picks-sets-and-runson) for machine sets.
- A workload keeps its driver: to turn a site into a Compose app, remove the workload, then add the new one.

### Edit capabilities from the CLI

Read the card with `kitshn show <card>`, and its capabilities with `kitshn op state.read`. With `control`, set or remove `workload`, `values_meta` or `external:<plugin>`. Use `actions.configure`, `site.configure`, `proxy.configure`, `place.set_ingress` and `github.link_repo` for their respective capabilities. For example, set a vault policy or remove it. The picker sends only the new Action. With `actions.configure`, send `append` with one named definition to keep existing Actions and their owners. Sending `actions` replaces the set. `kitshn limits <site>` changes [how much visitors can write](visitor-limits.md) and keeps the other settings of the Site. A write of `values_meta` keeps what it leaves out, and `null` [takes something out](cards.md#key-details-expiry-and-tests). Other configuration writes replace the whole config, so send the other fields along.

```sh
kitshn op card.set_capability '{"cardId":"<cardId>","capability":"values_meta","config":{"allowInPreviews":false}}'
kitshn op card.remove_capability '{"cardId":"<cardId>","capability":"values_meta"}'
```

## Secrets and values

Every card has a **Secrets & values** section. On a vault (a card with `values_meta`) it is open. On any other card it stays closed until you click **Secrets & values** or follow the link of a deploy that lacks keys (`#card/shop?add=STRIPE_KEY,SITE_URL:plain`), so opening a card never lists its keys. Open, it lists the keys that you may read (`secrets.list`): a secret by name only, a plain value with its value. Each key is one or the other, and the add form has a **Secret** switch for a new key. Setting and reading keys needs `control` on the card; a Wire with `ops: ["secrets.read.<KEY>"]` gives one key only. From a terminal, use `kitshn vault` (see [Keep secrets off your disk](local-cli.md#keep-secrets-off-your-disk-kitshn-vault)).

### Key details, expiry and tests

**Details** on a key edits what kitshn keeps about it in `values_meta.keys.<KEY>`: a description, the day it expires (UTC), how many days before that it warns (14 by default), a rotate page (https only), and the names of two Actions of the same card: one that tests the key and one that makes a new one.

- A key that expires soon shows `Expires in 5d` in amber, and `Expired` in coral. Its test shows `Test failed · 2h ago` in coral, with the error in its tooltip, or `OK · 3h ago`. A key with nothing to say shows nothing.
- **Test now** and **Rotate now** run the test and rotate Actions; **Rotate →** opens the rotate page.
- **One-click test** writes a hidden `http` Action titled `Key test` that calls Cloudflare (`/user/tokens/verify`), GitHub (`/user`), your own URL with a Bearer header, or your own URL with one header of your choice, every 8 hours, and names it as the test of the key. Its name is `test_key_` and 6 random characters, so it never shows the key name to people who see the Actions of the card; saving the test again updates the same Action. A custom header sends the key as `{secret:KEY}` or `{value:KEY}`, never the key itself.
- To name an Action as the test or rotate Action of a key, you need that Action on the card and the right to run it.
- When you save a new value of a key that has a test, kitshn runs the test at once.
- A Compose deploy writes all the Actions of its card from the recipe and removes the others, one-click tests too. On a Compose card, keep the test Actions in `kitshn.recipe.ts`.
- The tile of the card shows an amber badge when a key expired or expires soon or a test fails, and nothing when all is well. The card still runs, so Health lists it under “Can wait”.
- kitshn publishes `value.expiring` when a key enters its warning time and again at 24 hours, and `value.expired` when it expires, once each. It pushes the people who may list the keys of the card or read that key, unless they muted Jobs; the push names the card, never the key. A new `expiresAt` later than the old one starts over, so the next expiry warns again.

Only people who may list the keys, or read that key, see its details. If you read only some keys, saving details changes only those, and the details of the other keys stay. From a terminal:

```sh
kitshn op card.set_capability '{"cardId":"cloudflare-keys","capability":"values_meta","config":{"keys":{"CF_API_TOKEN":{"description":"DNS edit token","expiresAt":1798675200000,"warnBeforeDays":7,"rotateUrl":"https://dash.cloudflare.com/profile/api-tokens","testAction":"test_key_c4f9q2"}}}}'
```

A write keeps every key and every field that it leaves out. To take one out, send `null` for it: `{"keys":{"CF_API_TOKEN":{"rotateUrl":null}}}` for one field, or `{"keys":{"CF_API_TOKEN":null}}` for all settings of the key. The key itself and its value stay. The same holds for `allowInPreviews` and `offlineCacheTtl` of the card. If settings went by mistake, open the change in History: it shows what was there before, and **Undo** brings it back while no later change touched them.

### Keys of an app card in its deploy

An app gets the keys that its recipe names, such as `env: { STRIPE_KEY: secret.string() }`. When no store, `KITSHN_<KEY>` parameter or default gives such a key, the deploy takes it from the Card of the app. A preview takes no key in this way. `kitshn check --server` names the place of each key. When the workflow and the Card both give a key, the Card shows it as not used: remove the parameter to take it from the Card.

A `compose()` or `cfApp()` app with `secrets: true` gets every key of its own card at each deploy. With `secrets: ["vault"]`, it gets the keys of the vault cards first, then those of its own card. Set the keys on the card, and the next deploy takes them. A `KITSHN_<KEY>` GitHub secret or variable, a `stores` card and the `env` of the recipe win a key over them. A pull request preview gets only the keys that allow previews, or their preview values. A change to a key that the app takes marks the app "Out of date" until its next deploy.

## Places on the map

- `place-edge` is always online. Its card has no machine stats, no shell and no command runner, because no daemon runs there.
- **Configured place** shows where Kitshn directs the Card. For Compose, services and Sites, **Last deployment** shows the recorded destination when known. A deployment record cannot confirm that the app still serves requests.
- Use **Change place** before deployment. Changing place cannot transfer a release or its data. For a deployed app, deploy a separate Card on the destination and verify it before switching traffic. Keep the original available until then.
- If a service launch loses its confirmation, Kitshn keeps the configured place reserved. Retry the deployment there or remove the service there before changing place.
- For older Compose deployments with no recorded machine, Kitshn checks the release tag the machine removed. If it cannot match the tag, cleanup may have run. Kitshn keeps the deployment record and reports the uncertainty. Verify the original machine before redeploying and removing the app again.
- If the configured place differs from the recorded deployment, check that the release is still there. Use **Restore place** to direct the Card back. Undo also checks the current deployment.
- Active Sites cannot change or restore place while they hold data. A confirmed release identifies where the code ran. It cannot show whether another place received later writes. Back up each place that may hold data. Verify the data on a separate Card before switching traffic.
- A Worker or Compose card whose recipe changes to `site()` moves on its next production deploy, after the Owner approves on `/ask` (see [Move an app to a site](places.md#move-an-app-to-a-site)).
- A workload can use [LAN ingress](places.md#a-single-lan-workload-on-a-shared-machine) while other Cards on the same machine keep their tunnel routes.
- A machine card has an ingress control: `Tunnel` (the default, through Cloudflare) or `LAN` (`place.set_ingress`).
- A card on a `LAN` machine that `everyone` can view shows a `LAN · Everyone` badge with its `lanPort` in its panel, and a `LAN` pill on its tile: that port is open to the network of the machine. Lockdown closes it.

[Where a card runs](places.md) explains places, sites on a machine and the LAN.
