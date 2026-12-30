# Combined approvals

A share can need several approvals, a recent passkey check, or both. People can also approve from a device that they trust.

This guide is for everybody who asks or approves. [What each approval covers](approval-details.md) has the details for commands, deploys, Actions, Sites, machines and people.

## How kitshn changes over

You have nothing to do. A new kitshn starts with combined approvals. An older one changes over by itself, about a day after the update. **Settings → Combined approvals & trusted devices** says when.

**If you do not want it yet,** select **Not now, I turn it on myself** there, or **Cancel** during the two minutes of the start. Then it stays off until a person turns it on. After [a copy came back](infrastructure.md#bring-kitshn-back-from-a-copy), the day begins when an owner presses Resume. If the copy brought shares that need several approvals, they give nothing, and kitshn does not start them by itself. **Health** says how many there are. Look at them, then select **Turn on…** in the same section.

This is what kitshn does:

1. It checks that the machines run a current daemon, that the passkey login has the right settings, that one person controls all of kitshn without an approval, and that a person can give every approval that a share asks for.
2. It keeps a copy of itself, if it has a storage for [copies](infrastructure.md#keep-a-copy-of-kitshn).
3. It starts. About two minutes later the machines use the new rules, and a line on the map says so to everybody who was here before.

If something is missing, **Health** says what to do, and kitshn tries again the next day. It says nothing during a Pause, and moves on within an hour after it. When Cloudflare does not answer, it tries each hour and tells you after two days.

**Only a person can approve then.** An agent that a share names as approver, alone or in a group, cannot answer requests any more. If a share asks only agents, nobody could answer its requests, so kitshn waits, and **Health** and Settings name the share. Name a person as its approver, or change the share.

kitshn does not wait for a machine that is offline. Its old rules end while kitshn waits, unless its daemon is from before 4.4: then they stay until it connects again. After that, an old daemon gets the update and gives nobody access until it has it. Before you turn it on by hand, Settings names an offline machine that may be that old.

**What stays:** every share, with the people it asks. A share that asks one person works like one that asks several. An approval counts once, and one with a passkey for ten minutes. For a new app and for the preview of a pull request, whoever approves can also choose one that lasts. Reading logs, Jobs and the status of an app asks once for an hour. A deploy covers its Actions and what its events start.

**What changes for good:** this kitshn cannot go back to a release from before combined approvals, even after you turn them off.

An open tab shows **Access rules changed** at the bottom. One that nobody uses for two minutes reloads by itself. One with unfinished work waits for you.

## Turn it off

Open **Settings → Combined approvals & trusted devices** on the map as an owner and select **Turn off…**. It takes effect at once and also works while kitshn is paused. Before you confirm, the section names what ends, and `identity.status` lists the same as `offEnds`:

- Shares that only combined approvals can enforce give no access until you turn it on again. Other shares keep working.
- Every open request ends, except one that asks a single person in the way from before. Whoever asked can ask again.
- What people approved ends for good: looks, terminals, ports, unused codes, reading a stored value or a copy again, later pushes to a preview, and the Actions and events that run by themselves on approvals. It does not come back when you turn combined approvals on again.
- A deploy that runs on several approvals stops. It goes on if you turn combined approvals on again within a day.
- A new app that somebody approved stays with whoever deploys it. So do its buttons, its builds, and what its service runs by itself.

If the map does not open, or your own share needs a passkey and yours does not work, turn it off with the installer. It says what ends and asks you to type `off`. Then it asks what the setup asks: your Cloudflare domain, the email of an owner from the setup, an [account API token](https://kitshn.com/install/) and a yes to the account. It installs the supported version, or stops and names the command for the newer build that you run, and kitshn turns combined approvals off when that starts:

```sh
curl -fsSL https://kitshn.com/install.sh | KITSHN_APPROVALS_OFF=1 sh -s -- --interactive
```

Without a terminal, it does not ask. Set `KITSHN_APPROVALS_OFF` only for this one run: if it stays set in your shell, each update turns them off again.

**kitshn does not turn them on again by itself then,** also not after you cancel a start or bring back a copy. The same holds if you did it in an earlier version. Select **Turn on…** in the same section when you want them back. It checks the same things, keeps a copy before the first start, stops if that fails, and takes the same two minutes. You can cancel until then.

## Use the CLI

Reading the status needs view access to the whole kitshn, and changing it needs control. `moves` says whether kitshn still changes over by itself, and `movesAt` when it tries next. `enabled: false` also stops that. The same rules hold for people and agents: whoever has control without an approval can do both, and a share that asks for approvals asks for them here too.

```sh
kitshn op identity.status
kitshn op identity.set '{"enabled":true}'
```

After a start, read `identity.status` until `state` is `on`. `enabled: false` cancels a start at once.

**Turning it off takes two calls,** because it ends things for good. The first one changes nothing. It says what ends and gives you a code. Send that code to go on:

```sh
kitshn op identity.set '{"enabled":false}'
kitshn op identity.set '{"enabled":false,"confirm":"<code>"}'
```

If other shares would end by then, the code is out of date, and kitshn says again what ends. So a script reads the code each time. The code only shows that you got the current list. It is not a secret and gives no right.

## What a share can do

These requirements limit what a share does:

- Several approvals.
- A signed check.
- A verification on a trusted device only, without the Cloudflare passkey.
- A verification from less than ten minutes ago.

A share with one of them asks for almost everything that its level allows. kitshn refuses these without asking anyone:

- The live logs of a Worker: Cloudflare keeps them open for hours, and nobody can close them.
- Repeating what an event started for somebody else: a run has the rights of whoever set it up, so only they start it again.
- How people approve here: only an owner decides that.

These need an owner too: changing the default verification time, the first version of a page from `kitshn publish`, and, where several people have to approve, making a Room for Cards together with new shares and Undo when it gives somebody access back.

A person sees the shared Rooms and Cards on the map. An agent sees them only through another share. Whoever also holds another share keeps what that one gives.

## Ask for something

Do it as usual, on the map or in the terminal. If it can work, kitshn asks each person once and gives you a link. After the last approval:

- **A change of the map, a deploy, a terminal or a look at logs:** send the same thing again, or [let the command wait](local-cli.md#wait-for-an-approval).
- **`kitshn run` and `kitshn do`** wait for a quarter of an hour and go on by themselves. With `--detach`, the command starts by itself, so do not send it again.
- **A workflow run on GitHub, and a button on a page:** kitshn starts it again.

If something that the request shows changes in the meantime, nothing runs, and the same call asks again.

**Take a request back** with **Take back** on its page or `kitshn asks cancel <link>`, until it runs. An owner who controls that Card or Room alone can do it too. Every approval given so far ends with it.

**Find a request again** in **History** on the map: who asked, for what, how it ended and who approved it. kitshn keeps the page of a request for as long as [History](infrastructure.md#keep-history-longer-or-shorter) after its end, which is 90 days if nobody chose another time. It stays longer while something still runs on its approvals, or while kitshn still needs it, such as for a share that it gave. A request that one person decided counts from the day on which somebody made it.

**How many requests can be open.** Up to 256 in one kitshn, and up to 32 of one caller. Some places stay free for people and for a Pause. Each caller can also make 60 new requests in an hour, also counting those that they took back. What a page asks for you counts apart, with 5 open at once, and so do 10 requests for a Pause.

## Approve or deny

Open the **Inbox** on the map. Each request stands there in full with its own buttons, and an answered one stays in its place and says what became of it. A request that comes while the map is open shows itself in the corner with its buttons, so you can answer it right there. ✕ puts it away, and it stays in the Inbox. The link of a request opens it alone. If your share asks for a passkey, kitshn asks for it when you press the button, and sends your answer right after it. If the request changed meanwhile, nothing goes out, and you look at it again. A request about several things has one row for each. Tap it to read the rest. **Before you approve** says what can hurt, who else gets power, and what nobody can take back. **Approve** gives something that lasts, such as a share. **Approve once** covers one call. Both work once all of that and each row was on your screen. Your approval covers everything that the request says, also behind the rows.

In a terminal, `kitshn requests read` prints all of it, and [an approval covers only that](local-cli.md#verify-and-answer-requests).

If you cannot approve a request, you get no message about it. You can still open it and deny it, and the page says why.

**The same request again and again.** When somebody asks for the same operation on the same card for the third time within a week, and you approved it before, the request offers **Give access for a while…**. It opens a small share for this caller, this card and this operation, for 15 minutes, an hour or a day. Read first how far it goes: one for commands covers any command there. You can end it in the access list of the card. Whoever else has to approve is still asked.

If a share asks for a recent passkey, an approval waits no longer than the passkey login of whoever asked or approved counts: ten minutes. Send the request again to renew it.

## Pause and Lockdown

Whoever needs approvals can ask to pause kitshn, and sends the same call again after them. **A Pause ends every open request, every approval that nobody used yet, and everything that rests on approvals:** open terminals, ports and looks, unused codes, and what runs by itself. A Lockdown also ends each approval of new versions of a page for a day. A share that an approval gave for a time goes on.

**Nobody can ask to resume.** Only somebody who may do it without an approval can.

## Let approvers approve their own requests

Each approver of a share has the choice **May approve their own requests**. It shows only if somebody who gets the share is also that approver, or one of its people. It is on for a new approver.

- **On:** a person can approve what they, or an agent or token of theirs, asked for. They do it from a login of their own. A token can never approve a request of its own person.
- **Off:** somebody else has to approve. If nobody else can, kitshn refuses to save the share and says so.

With several approvers, each of them needs a different person, whatever this choice says. The logins and tokens of one identity count as one person. An agent that is a Member of its own counts as somebody else. Who passes a share on can turn the choice off, but not on.

## Verify a request that you started

If your share needs a passkey, the command line prints a link and waits. Open it on any device where you are signed in, select **Verify** and use your passkey. The command then goes on by itself. For ten minutes, this login needs no other verification, so a whole deploy takes one touch. A share that asks for more, such as a shorter time, still asks. The request names the login that it comes from. The login names itself, so take it as a hint.

## If you did not start a request

Select **This wasn't me** and confirm. kitshn closes the request, signs that login out, and closes what it has open and its other requests. It also disconnects the [apps](connected-apps.md) that this login connected, and names them before. This works as long as the page of the request exists. The page says what stays, and where to undo what already ran. Look for these, because kitshn cannot close them:

- a port for one IP address, for up to 12 hours,
- a local port from `kitshn share`, until somebody stops it,
- a login to an Active Site,
- a GitHub token, for up to an hour,
- access that lasts, such as a proxy token or a device that this login invited. History shows it.

Every other login on the same Cloudflare sign-in ends too. If yours is one of them, kitshn says so before you confirm. A passkey login from before then counts only together with a kitshn login that goes on, so sign in again or wait ten minutes.

You can also sign a login out without a request: in Kitshn Desktop, open **Manage access → Devices and sessions** and select **Revoke**. If you lost a phone, do that too: removing a browser passkey signs nobody out.

If you do not know the login, somebody else may be able to sign in as you. Change the password of the account that you sign in with.

## Remove a person or device

kitshn refuses to remove a person or device while a share needs their approval, or when too few people would remain to give every approval. Change the approvers of that share first. You can always remove someone who only receives the share.

If you delete a Room, a Card or a person that has access through combined approvals, Undo brings the share back with all its approvals. It refuses if an approver is gone. You cannot undo a change of the share itself.

## If passkey confirmation stops working

After the first start, kitshn takes a passkey login only from the last ten minutes, and only if the passkey app in Cloudflare Access has the settings that kitshn gave it. This holds even while the feature is off.

**kitshn also reads one setting of your whole Cloudflare account,** before the first start too. While **Use identity provider MFA** is on, Cloudflare can take the second step of a sign-in provider in place of the passkey. kitshn then takes no passkey, and an open request that needs one ends. **Health** says so when you open it. To repair it:

1. In the Cloudflare dashboard, open **Zero Trust → Access controls → Access settings**. Under **Allow multi-factor authentication (MFA)**, turn off **Use identity provider MFA**, and save.
2. Wait a minute and open Health again. The entry is gone.
3. A passkey login from before does not count, and Cloudflare hands out the same one for ten minutes. So each person waits until ten minutes after their last passkey login, and then confirms again.
4. If the setting was on for a while, each person looks at their own trusted devices in Kitshn Desktop, under **Manage access**, and removes the ones that they do not know. Shares and lasting approvals that somebody gave meanwhile stay. An owner finds them in **History**.

A Site or an app behind a passkey is not covered: there Cloudflare decides alone, so while the setting is on it can open without the passkey.

- If someone changed or deleted that app, run the kitshn installer again. It makes the app again, or says what to set back in Cloudflare.
- If Health says that Cloudflare does not let the token of kitshn read this, open your [API tokens](https://dash.cloudflare.com/?to=/:account/api-tokens) and give it the rights that Health names. Or make a new one with the [setup](https://kitshn.com/install/), and run the installer with `KITSHN_SET_TOKEN=1`.
- If kitshn cannot reach Cloudflare, try again in a minute.

You can still pause kitshn, lock it down and turn combined approvals off meanwhile. Resuming needs a confirmed passkey if your access asks for one. Do that in the map.
