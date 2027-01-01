# Combined approvals

A share can need several approvals, a recent passkey check, or both. People can also approve from a device that they trust.

This guide is for everybody who asks or approves. [What each approval covers](approval-details.md) has the details for commands, deploys, Actions, Sites, machines and people.

## Update a kitshn that is older than 3.0

A new kitshn has these approvals from its first start, and nobody turns them off. One that is older than 3.0 gets them from kitshn 3.1:

1. Install kitshn 3.1, with the same settings. If you run the newest installer, it stops and prints that command.
2. Open the map as an owner, and wait until it says **kitshn has changed over to the new approvals**. That takes about five minutes. If it takes longer, resume kitshn if it is paused. Then open **Health** and do what **New approvals** says there.
3. Run the [installer](https://kitshn.com/install/) again.

If you already run kitshn 3.0 or later, only do steps 2 and 3.

If you skip a step, the new version does not start and changes none of your data. The installer brings the version from before back, usually within a minute. Until then the map, commands, deploys, webhooks, scheduled Actions and every page that needs a login stand still. An Active Site shows its page, but saves and loads nothing. Public pages and everything that runs on your machines go on. An app on a machine that lets people in by their kitshn login goes on for one to two minutes.

[A copy](infrastructure.md#bring-kitshn-back-from-a-copy) from before that change comes back only into kitshn 3.0 or 3.1. The installer says so and prints the command.

**For four weeks after the change, Health names each share that gave nothing until then.** Decide whether it may stay.

**Only a person can approve.** An agent that a share names as approver, alone or in a group, cannot answer requests.

## Register a passkey

If your share needs a passkey, open `https://<team>.cloudflareaccess.com/AddMfaDevice` with the team name of your kitshn, which stands in the address of its login page. Confirm your email and add a **Security key** or **Biometrics**. kitshn lets exactly the people in whose share needs a passkey. A new share counts there after about a minute.

kitshn turns on the App Launcher of Cloudflare for this and keeps it on. If your team has one of its own, also one that you turned on by hand for an older kitshn, kitshn never changes it. People whom no policy there allows cannot register a passkey. So add the policy `kitshn passkey enrollment` to it once, in Cloudflare under **Access controls → Access settings → App Launcher**. kitshn keeps its list of people. Or remove your App Launcher, if nothing else needs it: kitshn then makes one within a day.

## If the passkey login does not work

Approvals go on without it. Only what needs a passkey is refused, and **Health** says why and what to do.

**If your own share asks for a passkey,** and the passkey login in Cloudflare breaks, run the [installer](https://kitshn.com/install/) again. It repairs that login. Another owner can also give you access, or you [bring back a copy](infrastructure.md#bring-kitshn-back-from-a-copy). **Health** says so before it happens, while every full control of kitshn asks for a passkey.

## What a share can do

These requirements limit what a share does:

- Several approvals.
- A signed check.
- A verification on a trusted device only, without the Cloudflare passkey.
- A verification from less than ten minutes ago.

A share with one of them asks for almost everything that its level allows. kitshn refuses these without asking anyone:

- The live logs of a Worker: Cloudflare keeps them open for hours, and nobody can close them.
- Repeating what an event started for somebody else: a run has the rights of whoever set it up, so only they start it again.
- The download of a copy of kitshn, its recovery key and the machine that keeps it: only an owner does that, in person.

These need an owner too: the first version of a page from `kitshn publish`, and, where several people have to approve, making a Room for Cards together with new shares and Undo when it gives somebody access back.

A person sees the shared Rooms and Cards on the map. An agent sees them only through another share. Whoever also holds another share keeps what that one gives.

## Ask for something

Do it as usual, on the map or in the terminal. If it can work, kitshn asks each person once and gives you a link. After the last approval:

- **A share, or a new Room or Folder for Cards:** there is nothing to do. The last approval makes it, also when your page is closed.
- **Any other change of the map, a deploy, a terminal or a look at logs:** send the same thing again, or [let the command wait](local-cli.md#wait-for-an-approval).
- **`kitshn run` and `kitshn do`** wait for a quarter of an hour and go on by themselves. With `--detach`, the command starts by itself, so do not send it again.
- **A workflow run on GitHub, and a button on a page:** kitshn starts it again.

If something that the request shows changes in the meantime, nothing runs, and the same call asks again.

**Take a request back** with **Take back** on its page or `kitshn asks cancel <link>`, until it runs. An owner who controls that Card or Room alone can do it too. Every approval given so far ends with it.

**Find a request again** in **Activity**: who asked, for what, how it ended and who approved it. kitshn keeps the page of a request for as long as [History](infrastructure.md#keep-history-longer-or-shorter) after its end, which is 90 days if nobody chose another time. It stays longer while something still runs on its approvals, or while kitshn still needs it, such as for a share that it gave. A request that one person decided counts from the day on which somebody made it.

**How many requests can be open.** Up to 256 in one kitshn, and up to 32 of one caller. Some places stay free for people and for a Pause. Each caller can also make 60 new requests in an hour, also counting those that they took back. What a page asks for you counts apart, with 5 open at once, and so do 10 requests for a Pause.

## Approve or deny

Open the **Inbox** on the map. Each request stands there in full with its own buttons, and an answered one stays in its place and says what became of it. A request that comes while the map is open shows itself in the corner with its buttons, so you can answer it right there. ✕ puts it away, and it stays in the Inbox. The link of a request opens it alone. If your share asks for a passkey, kitshn asks for it when you press the button, and sends your answer right after it. If the request changed meanwhile, nothing goes out, and you look at it again. A request about several things has one row for each. Tap it to read the rest. **Before you approve** says what can hurt, who else gets power, and what nobody can take back. **Approve** gives something that lasts, such as a share. **Approve once** covers one call. Both work once all of that and each row was on your screen. Your approval covers everything that the request says, also behind the rows.

In a terminal, `kitshn requests read` prints all of it, and [an approval covers only that](local-cli.md#verify-and-answer-requests).

If you cannot approve a request, you get no message about it. You can still open it and deny it, and the page says why.

**The same request again and again.** When somebody asks for the same operation on the same card for the third time within a week, and you approved it before, the request offers **Give access for a while…**. It opens a small share for this caller, this card and this operation, for 15 minutes, an hour or a day. Read first how far it goes: one for commands covers any command there. You can end it in the access list of the card. Whoever else has to approve is still asked.

**The settings for verification.** Under **Settings → Trusted methods** you choose how long a verification counts for each share that names no time of its own. With `verification.set` you do the same from a terminal or as an agent: `kitshn op verification.set '{"defaultAgeMs": 3600000}'`. You need `control` of the top Room, and whoever has it only with approvals asks for them. Whoever has it for a while, or only for some operations, asks an owner before anything gets easier. The request says first what gets easier: a longer time, or somebody new whose signed checks count. Each change ends every login of kitshn, so everybody signs in again. It also ends each open request that needs a verification. Other requests go on. A passkey at Cloudflare from before can still count until it is ten minutes old.

If a share asks for a recent passkey, an approval waits no longer than the passkey login of whoever asked or approved counts: ten minutes. Send the request again to renew it.

## Pause and Lockdown

Whoever needs approvals can ask to pause kitshn, and sends the same call again after them. **A Pause ends every open request, every approval that nobody used yet, and everything that rests on approvals:** open terminals, ports and looks, unused codes, and what runs by itself. A share that an approval gave goes on.

**You can still take a share away,** on the map or with `kitshn access revoke`, if you may do that without an approval. Nobody can give or change one until somebody resumes.

**Nobody can ask to resume.** Only somebody who may do it without an approval can.

## Let approvers approve their own requests

Each approver of a share has the choice **May approve their own requests**. It shows only if somebody who gets the share is also that approver, or one of its people. It is on for a new approver.

- **On:** a person can approve what they, or an agent or token of theirs, asked for. They do it from a login of their own. A token can never approve a request of its own person.
- **Off:** somebody else has to approve. If nobody else can, kitshn refuses to save the share and says so.

With several approvers, each of them needs a different person, whatever this choice says. The logins and tokens of one identity count as one person. An agent that is a Member of its own counts as somebody else. Who passes a share on can turn the choice off, but not on.

## Verify a request that you started

If your share needs a passkey, the command prints a link and ends with exit code 3. Nothing ran yet. Open the link on any device where you are signed in, select **Verify** and use your passkey. Then run the same command again. With [`--wait-for-approval`](local-cli.md#wait-for-an-approval) it waits, and goes on by itself. For ten minutes, this login needs no other verification, so a whole deploy takes one touch. A share that asks for more, such as a shorter time, still asks. The request names the login that it comes from. The login names itself, so take it as a hint.

## If you did not start a request

Select **This wasn't me** and confirm. kitshn closes the request, signs that login out, and closes what it has open and its other requests. It also disconnects the [apps](connected-apps.md) that this login connected, and names them before. This works as long as the page of the request exists. The page says what stays, and where to undo what already ran. Look for these, because kitshn cannot close them:

- a port for one IP address, for up to 12 hours,
- a local port from `kitshn share`, until somebody stops it,
- a login to an Active Site,
- a GitHub token, for up to an hour,
- access that lasts, such as a device that this login invited. **Activity** shows it.

Every other login on the same Cloudflare sign-in ends too. If yours is one of them, kitshn says so before you confirm. A passkey login from before then counts only together with a kitshn login that goes on, so sign in again or wait ten minutes.

You can also sign a login out without a request: in Kitshn Desktop, open **Manage access → Devices and sessions** and select **Revoke**. If you lost a phone, do that too: removing a browser passkey signs nobody out.

If you do not know the login, somebody else may be able to sign in as you. Change the password of the account that you sign in with.

## If another person uses the same browser

The page says "This browser has another account now." Until it loads again, it changes nothing: kitshn refuses each change from a page that shows somebody else. Only Pause and Lockdown still work there, and a linked account counts as the same person. Select **Sign in** to go on as that person. This signs the first person out of this browser, and their other browsers stay signed in. As after each sign-out, kitshn no longer makes a share that they sent from this browser and that still waits for a yes. They share it again.

A passkey has to belong to the person who is signed in. If kitshn says that it belongs to another account, open the Inbox. If it asks you to sign in, do that first. Otherwise wait ten minutes, because Cloudflare keeps a passkey login that long, and confirm with your own passkey. For a change, a linked account of the same person counts too. **Show all shares here** and the page of a request need the same account.

## Remove a person or device

kitshn refuses to remove a person or device while a share needs their approval, or when too few people would remain to give every approval. Change the approvers of that share first. You can always remove someone who only receives the share.

If you delete a Room, a Card or a person that has access through combined approvals, Undo brings the share back with all its approvals. It refuses if an approver is gone. You cannot undo a change of the share itself.

## If passkey confirmation stops working

After the first start, kitshn takes a passkey login only from the last ten minutes, and only if the passkey app in Cloudflare Access has the settings that kitshn gave it.

**kitshn also reads one setting of your whole Cloudflare account,** before the first start too. While **Use identity provider MFA** is on, Cloudflare can take the second step of a sign-in provider in place of the passkey. kitshn then takes no passkey, and an open request that needs one ends. **Health** says so when you open it. To repair it:

1. In the Cloudflare dashboard, open **Zero Trust → Access controls → Access settings**. Under **Allow multi-factor authentication (MFA)**, turn off **Use identity provider MFA**, and save.
2. Wait a minute and open Health again. The entry is gone.
3. A passkey login from before does not count, and Cloudflare hands out the same one for ten minutes. So each person waits until ten minutes after their last passkey login, and then confirms again.
4. If the setting was on for a while, each person looks at their own trusted devices in Kitshn Desktop, under **Manage access**, and removes the ones that they do not know. Shares and lasting approvals that somebody gave meanwhile stay. An owner finds them in **Activity**.

A Site or an app behind a passkey is not covered: there Cloudflare decides alone, so while the setting is on it can open without the passkey.

- If someone changed or deleted that app, run the kitshn installer again. It makes the app again, or says what to set back in Cloudflare.
- If Health says that Cloudflare does not let the token of kitshn read this, open your [API tokens](https://dash.cloudflare.com/?to=/:account/api-tokens) and give it the rights that Health names. Or make a new one with the [setup](https://kitshn.com/install/), and run the installer with `KITSHN_SET_TOKEN=1`.
- If kitshn cannot reach Cloudflare, try again in a minute.

You can still pause kitshn and lock it down meanwhile. Resuming needs a confirmed passkey if your access asks for one. Do that in the map.
