# Turn on combined approvals

With combined approvals on, a share can need several approvals, a recent passkey check, or both. People can also approve from a device that they trust. This is off until an owner turns it on.

## What these shares do not do yet

These requirements limit what a share does:

- Several approvals.
- A signed check.
- A verification on a trusted device only, without the Cloudflare passkey.
- A verification from less than ten minutes ago.

A share with one of them works for changes of the map, for deploys, for a new app, for sharing, for secrets, values and the list of their keys, for settings, files and the data of a Site, and for starting, stopping and removing apps, for commands and Actions, and for sending a file to a machine, using its clipboard, stopping a Job, ending a local port, opening a port for one address, opening a local port at an address of its own, using an SSH key of a machine, adding, changing and removing people, groups and devices, adding or replacing a machine, starting its waiting update, starting a service, Actions that run by themselves, the hooks, webhooks and buttons of a Site, and events that start a command or a function of a recipe. One request also opens the inside of an app or a machine for an hour. kitshn refuses these without asking anyone:

- The live logs of a Worker: Cloudflare keeps them open for hours, and nobody can close them.
- Previews: a pull request starts them, and nobody waits there for an answer.
- Repeating what an event started for somebody else: a run has the rights of whoever set it up, so only they start it again.
- How people approve here: only an owner decides that.
- Going back in time with the data of a Site: a person confirms it with a passkey on the spot.

**Logs, Jobs and status.** The first read of any of them asks once for all that you may read only with several approvals: the logs, the Jobs and what they wrote, which events start something there, the problems, which apps use its keys, and the use of memory and processor. The request names each of them. After the last approval, you can read exactly that for an hour, and nobody else can. It ends earlier when a share or an approver that it rests on goes away or changes, and with a Pause. Once it is over, only a new request opens it. "Who has access" of the app shows who looks inside and until when. You can end it there, and so can whoever controls the app. This works the same on the map, with `kitshn logs`, `kitshn jobs` and `kitshn stats`, and for an agent: run the same command again after the approvals, or [let it wait](local-cli.md#wait-for-an-approval). Your own Jobs need none. A workflow run on GitHub asks for each read by itself, and the approvals count for that run only. A connected client cannot ask.

**A new machine, or another computer for one.** **Add machine** and **Connect again** ask once. All of this is the same for a share that asks one person. After the approvals, press the same button again: the code shows once, and lets one computer in within an hour. The request says who gets the code and whether that is an agent, who can run commands on the machine, and what every machine can reach. Until a computer uses the code, it ends when a share or an approver that it rests on goes away or changes, with a Pause, when somebody takes the request back, and when somebody asks again for the same machine. The old computer then keeps its access. The page of the request says whether a computer used the code, and `ask.read` says it for one approver too. **Sign out everywhere** ends every unused code, also yours. Cutting off a lost or stolen computer asks nobody, if you may do it alone. On a share that asks one person, a cut off during a Pause gives no code. Ask for one after Resume. **Update now** also asks once. It closes only what the request counted, and kitshn asks nobody before an update waits.

**People, groups and devices.** Adding, changing or deleting a person or a group asks once, and so does pairing a phone or a desktop app and removing it. The request says who gets which place, and with what access. What gives somebody power stands apart under **More than it seems**:

- somebody can then do everything, or gets a right that leads there: to change people, to pair devices or to undo changes of all of kitshn,
- somebody can then approve requests, also yours,
- a login or an Access token then acts as somebody who is there already,
- a login leaves its account and counts as somebody else, who can then approve what the others in the account ask, or give a second approval of the same share.

There, everybody has a name and an address, also the people in a group. Only for more than ten, the request says how many, and its details name each one. If a group joins another one and gets no such power, the request says how many people are in it, and its details name them. It also says if you, or another login of yours, asked to bring that person in, for as long as History keeps it. All of this is the same for a share that asks one person.

- **Nobody approves what gives them more,** also not for another login of theirs. If everybody who could approve it would get more by it, kitshn says so and asks nobody. Whoever controls all of kitshn alone gets nothing more, so they can approve.
- **Whoever becomes an approver counts for new requests only.**
- **The link to pair a device** follows the rules of the code for a machine: it works once, and it ends with its approval.
- **Deleting somebody** says what they lose, what they set up that stops, how many open requests and connected apps of theirs end, and which other logins of the same person go on. Removing a device says the same. If a share needs them as its approver, kitshn refuses, and says which one.

**Pause and Lockdown.** Whoever needs approvals can ask to pause kitshn. After the approvals, send the same call again. The request says what a Pause ends for good: open terminals, ports and looks, unused codes, and what runs by itself, wherever it rests on approvals. A Lockdown also ends each approval of new versions of a page for a day. A request to several people that is open during a Pause can end, and then you ask again. **Nobody can ask to resume.** Only somebody who may do it without an approval can. An approval of a Pause counts once, also on a share that asks one person. **History** shows who paused kitshn, who put it in lockdown, who resumed it, and who approved that.

**What events start.** `subscriptions.list` and `deliveries.list` with a `cardId` belong to that hour. They show which events start something on the card, and how those runs went. A command stays hidden from whoever may not run commands on its machine. What starts on a card that you do not see shows only as something outside of this. Whoever approved that something runs by itself finds it in the list as long as they can end it. Ending or deleting it, or cancelling one of its runs, asks once if somebody else set it up.

**The recipe of a deploy.** The approvals of a workflow run cover the recipe that it stores, also if the run changed only Actions. Its request says so. The recipe of an app that nobody approved in the run stays the one from before.

**Terminals and other connections.** `kitshn ssh`, `kitshn forward`, `kitshn connect` and `kitshn jobs attach` ask once. Run the same command again after the approvals, or [let it wait](local-cli.md#wait-for-an-approval). For an hour, you can then open the same thing as often as you like: the same user of the machine, the same port or the same Job. Nobody sees what happens in it, so the request names what it can reach. kitshn says five minutes before the end that it closes what is open. It ends earlier when a share or an approver that it rests on goes away or changes, with a Pause, or with End under "Who has access". Whoever works in a terminal could copy the key of the machine. If you doubt that, connect the machine again: the copy ends at once.

**A port for one address.** `ports.open_door` opens the port of a card for one IP address. With several approvals it stays open for an hour, and not for twelve. The request names the port and the address, and everybody behind that address reaches it. Another address asks anew. The machine closes it by its own clock, also while it does not reach kitshn, and earlier with End, a Pause, another port on the card, or a share or an approver that goes away.

**A local port at an address of its own.** `kitshn share localhost:5173 --card <card> --hostname <name>` asks once. After the approvals, the same command opens the address. It works for an hour, for everybody who may open the card, and then it goes away. A machine that was offline at the end does not bring it back. A card that answers only on the local network asks nobody, because kitshn could not close it there. `kitshn share 5173` without `--card` makes a card, opens it and deletes it again. Each step would ask by itself, so it asks nobody and names the command with `--card`.

**An SSH key of a machine.** `kitshn ssh-agent --target <machine> -- git commit -S` or `-- ssh deploy@server` asks once, before it starts the command. For 15 minutes it then signs with one key, and only for one of two things: to log in elsewhere, or to sign commits and files. kitshn sees from the command which one it is. For another command, or with `--socket`, add `--for login` or `--for sign`. If the machine offers several keys, name one with `--key <fingerprint>`. Its owner sees them with `kitshn ssh-agent list --target <machine>`. The request names the key, and says what each of the two gives away. The key never leaves its machine.

**The data of a Site.** The first read of its entries, its shared state, its visitors or the calls of its hooks asks once for all of them, for an hour. It is a request of its own, never together with the logs. A share with approvals shows what the same share shows without them: with `view` the entries that the rules of the Site show to `view`, and with `control` those of everybody. A share for single operations shows what `view` shows, in both cases. The files that people uploaded stay closed, and a copy of all the data is a request of its own.

**How many requests can be open.** Up to 256 in one kitshn, and up to 32 of one caller. The last places stay free for people and for a Pause, so no agent can take them. If kitshn says that too many are open, answer some or take them back.

**Take a request back.** Whoever asked can take their request back until it runs, and so can an owner of what it is about: somebody who controls that Card or Room alone, without an approval. Run `kitshn asks cancel <link>`. Every approval given so far ends with it, and nothing starts afterwards, also a command that kitshn was about to start. The page then says who took it back, and History keeps it. A request that ran already stays as it is. To ask again, send the same change again. It needs all of its approvals anew.

**Find a request again.** **History** on the map lists each request beside the ordinary ones: who asked, for what, how it ended and who approved it, with a link to its page. You see the requests whose page you may open, and an open History follows their changes. **Changed** means that something it decides on changed, and that kitshn noticed it in time. Otherwise a request that nobody answered ends as **Expired**. A request from another login of yours names that login. kitshn keeps the page of a request for 90 days after its end, or longer while something still runs on its approvals. After a week, only what the page shows is left.

If a change needs access in several places, each approver needs that access only where a share asks for their approval.

Changing the default verification time takes an owner whose share needs no approval and no signed check. You can make all of these changes in the map, except a deploy and a new app.

A change of the map asks each person once, and it runs once. After the last approval, send the same change again. kitshn first checks that the change can work, so nobody is asked for one that cannot. If the map changes in the meantime in a way that the request shows, nothing runs and the same change asks again. These still need an owner: adding a page by dropping files, making a Room for Cards together with new shares, and Undo when it gives somebody access back.

An agent that deploys gets a link for the approvers. With `--wait-for-approval`, the deploy goes on when all of them answered. Else run the same deploy again. It can finish within a day without asking again. A workflow run on GitHub does not wait: kitshn starts it again after the last approval, as it does for one approval. A newer deploy of the same app ends the older request. Somebody can share the app in the meantime: that does not stop a deploy that started, and it ends an open request only if its page would say something else.

`kitshn publish` asks in the words of a page: which files it publishes, at which address and who can open it. If somebody else can open the page before the publishing starts, the same command asks again. The first version of a new page still needs an owner.

A new app asks twice, once in its life: first for the app, then for its files. The first request says where the app runs, its addresses and who may open it, also through its Room. If one person can approve all of it, kitshn asks only that person. If the deployer lacks something else that the app needs, such as a machine, one of the approvers must hold it without a condition. The deployer gets no share of the new app, so each later deploy asks again, unless the deployer controls the Room without approvals. A Room that does not exist is not made.

**How a request reads.** A request about several things has one short row for each of them: a function, an Action, a hook, the files, the settings. The row says who or what starts it, and the start of its command. Tap it to read the rest. If a command does not fit in its row, **Approve** waits until you opened it and read it to the end. Things that run by themselves stand apart, and nobody is asked again for those. **Before you approve** is always open. It says what can hurt: what can do everything on a machine, who else can change the code, the keys or the target, and what nobody can take back. What gives somebody else power stands there too, and also what takes a protection away: a change of who may do something, who can read a log or an answer, and an address that changes or goes. **Approve** works once all of that and each row was on your screen. Your approval covers everything that the request says, also behind the rows. The command line prints all lines as a list.

**An Action that runs by itself.** A deploy of a Compose app or a service asks once for the app and for its Actions, and the request names what each of them runs. On its own, it works like this. With a schedule, when kitshn starts on its machine, or when somebody calls its webhook. You ask once, when you set it up or change it, and then it runs without a question. The request says what it runs, and what can differ at each run, such as the scripts on the machine or the values of its keys. The card shows "Runs by itself, approved by …" with **End**. Whoever set it up, whoever approved it and whoever controls the card can end it. A run that goes on at that moment ends by itself, or with **Stop** under Jobs. It also ends with a change of the Action, with a Pause, when its card moves to another machine, and when a share that it rests on changes or ends, for you or for somebody who approved it. Only its own shares count, so another Action of the same request can go on. Each Action needs control of its own card, so it also ends when that share goes. A Pause ends them all. That is no failure, so nobody gets a notification. It never comes back by itself, also not with a new share or the next deploy, and `kitshn deploy` says so. A changed or renamed Action is a new one. To start the old one, press **Ask again**, and once more after the last approval. The approvals are for its own time and trigger only. If it is also the test of a key, a new value of the key starts it only when you could run it alone. An Action that an ordinary share set up goes on after a Pause as before.

**An event that starts a command.** `subscriptions.create` asks once, and then the command runs at each event without a question. The request says what starts it, such as a tag like `v*` or any branch, who writes the code that runs, the machines that may run it, how often it tries, and the keys that it gets. If each run also shows on its commit, the request says that everybody who sees the commit reads the end of the log. For a Room, a card that joins later counts too. Uploads need the page itself instead of its Room. A machine that comes later needs approvals of its own. The card shows it under **Events**, with **End**. It ends in the same ways as an Action. Events that wait then never run, also not at GitHub Actions, and the check of a new commit says that the approvals ended. A run that goes on ends by itself, or with **Cancel** under Deliveries. To start it again, press **Ask again**, or send `subscriptions.update` with the same spec. A command that a machine also starts while it is offline, and an event that starts another operation of kitshn, need somebody who has no such share.

**The functions and commands of a recipe.** `kitshn deploy` and `kitshn apply` ask once for all that a deploy adds or changes, and the request names each of them. Each row says what is new since the last approvals, as far as the recipe and the rights go: new, changed, or starts again. If only the code is new, the request says it once, with the commit. It says nothing about what changes without approvals, or whether a card links to another repository by now. What did not change keeps its approvals, and a removal asks nobody. A newer deploy ends the open request of an older one when both change the same function or command, also when the newer one asks nobody. Two apps of one recipe leave each other's requests alone. If the newer deploy changes nothing at all, `kitshn deploy` sends nothing, and the older request stays open. It also stays when the newer deploy drops a function that never ran and shares no other name with it. Deny the older request then. When a share changes or ends, only the functions and commands that rest on it stop running by themselves. The others of the same request go on. A function reads the code of the app of its recipe, so it ends with that share too. The request names only the machines where a function can run. If you hold one machine of a group alone, it runs there, and nobody is asked for the others. Once you hold another one of them alone, it runs there too, and the request says so. A function belongs to the commit of its deploy, so each deploy with another commit asks again. Until everybody said yes, the functions of the last deploy go on. If the people who approve a deploy cannot give what one of them needs, the app goes live without it. The request says so, and `kitshn deploy` then says what is missing. `kitshn apply` asks nobody in that case. The request of a Site cannot ask you to verify, for example with a passkey. A function that needs it is asked for after the deploy, and the request names it. What somebody ended stays ended with the next commit, and the deploy says so. To start it again, delete it and deploy once more. A deploy of a Compose app, a service, a Site or a Worker brings them along, so its request names them too, and the app gets them when it is live. A deploy that fails changes none. If you may deploy a Site or a Worker alone, `kitshn deploy` asks for them after the deploy, unless a hook, webhook or button of the Site needs approvals too. Then one request covers all of it. `kitshn apply` also asks for them on its own, and so does a function that approvals cannot cover, such as one that also runs offline.

**The hooks and webhooks of a Site.** `site.configure` asks once for each hook or webhook that needs something you do not hold alone: the app that a hook calls, or a key. Then each call goes out without a question. The row of a hook says who can start it, for example everybody on the internet, and whether the data goes to an app or to an address outside. If the address of a hook is in a key, the request names the key and not the address. The hook sends to whatever address the key holds at that moment, so whoever can change the key can send the data somewhere else, and nobody is asked again. A hook sends what the page puts in: anything that the visitor types or the page can read. Whoever sends a hook without a queue reads up to 2,048 characters of the answer, also without a right on the app that answers. The request says that too. A schedule that calls a hook belongs to the hook, so a changed schedule asks again. **Automation** on the tab of the Site shows who approved each one, with **End**. Each call asks kitshn again whether the approvals still stand. They end as those of an Action do, and one that ended sends nothing any more, also not what waited to be tried again. That holds too when one person starts it alone after that. If you take a hook out of the config and add it again later, a call that still waited can go out. While kitshn cannot check the approvals, a hook with a queue takes new calls and keeps them. A share that goes away ends only the hooks and webhooks that rest on it. To start one again, press **Ask again**, and once more after the last approval. A deploy of the Site keeps what did not change, and its request also asks for each new or changed hook, webhook and button. They start when the new version is live. Until then the old ones go on. A call that waits for a hook since before it changed is not sent, so it never goes to the new address. A Pause in between ends the approvals of the new ones. If you may deploy the Site alone but not set up its hook, the deploy asks for the hook, and nothing goes live before the approvals. What you hold alone works as before, without a request.

**The buttons of a Site.** `site.configure` and a deploy also ask once for a button whose operation you do not hold alone. The approvals cover that one operation on its one card, and nothing else. They give the visitor nothing: whoever presses must be signed in and hold the same right without the button. The request also says that the code of the page can press a button by itself, for such a person who has the app open. A button ends and starts again like a hook, and whoever presses an ended one reads only that it does not work any more. A button that needs more than its card rests on no approvals, such as a command with the keys of another card, a deploy of a service or a port with an address. Neither does one that kitshn asks nobody about, or one that reads logs, Jobs or data. If an Action gets other keys later, its button stops until people approve it again. A button without approvals works only while whoever set it up holds its operation alone.

**When somebody presses a button that needs approvals for them,** the request says who pressed which button on which page. The last approval starts it, once, also when the page is closed. The page of the request then says what became of it. A button that the page did not [prepare](site-examples.md#recover-an-edit-upload-queued-call-or-button-press) waits for its page, which sends the call again.

**A service.** It runs directly on its machine and not in a container, so the request says that first: it can do what the user of kitshn there can do, and read the values of the other apps there. Then come the command, the files or the folder, and how long it runs. The deploy needs the app and also the right to run commands on that machine. With files from the recipe (`source: true`), the machine takes exactly the approved ones. If that deploy fails, the same one may go out again for a day. Without files, the service runs what is on the machine at each start, and each start by a deploy needs approvals of its own. A deploy, a stop or a removal by somebody else in between ends the request. The request also covers the Actions of its recipe. kitshn gives them to the card when the service is live, so a deploy that fails changes none. What somebody changes on the card in the meantime stays. The names of the variables show, and never what they hold.

A request for a secret or a value names the key, never the value. It says whether there is one now that gets replaced or deleted, and since when. If somebody sets another one before the call runs, the same call asks again. Each approval lets the call run once. Only a call that reads may run again for a day, by the same caller and exactly as it was, until any stored value changes or the call would read from another place. So a deploy from the command line that reads its keys from kitshn asks once for the keys and once for the files. kitshn never stores an answer with a value.

A request for a command shows it exactly as the machine gets it, with the machine, the folder, the names of the variables and the names of the keys that it reads, never a value. It says too whether the command gets input that somebody types. `kitshn run` and `kitshn do` say whom they wait for, and go on by themselves after the last approval, for a quarter of an hour at most. Any other call has to be sent again. The command then runs once. A command that needs approvals gets no input, unless you add `--stdin`. `kitshn run` says so before it waits, and the request shows it. With a file (`< dump.sql`), it asks nobody and names `--stdin-file`. The request then warns that somebody can type anything into it. With `--stdin-file <path>`, the request shows the size and digest of the file, and the machine starts nothing if other bytes arrive. A command with `--detach` starts by itself after the last approval, so do not send it again. If its machine is offline then, kitshn tries for an hour. It starts only while the login that asked still exists, or the token or computer of an agent or a machine. With variables in the call it does not start by itself, because kitshn keeps no value of them. If a store has another key by then, or kitshn put another version of the app there, the same command asks again, also in the moment before it starts. A key whose value changed does not: what the keys hold when the command runs counts. If the machine is offline, the approvals wait. If a break leaves it open whether the command started, kitshn says so and never starts it a second time by itself.

A request to remove an app names the version that goes and the addresses that stop answering. If the data goes too, it says when kitshn keeps no backup. If the app changes before everybody answered, the same call asks again.

A person can still see the shared Rooms and Cards on the map. An agent sees them only through another share.

A share with one approval, a passkey check of ten minutes or longer, or both does not have this limit. The sharing editor and the review tell you when a share has this limit. A person who also holds another share keeps what that share gives.

## Before you start

- Update kitshn and connect your machines, so that they run the current daemon.
- Resume kitshn if it is paused.
- Decide whether you may need an older release. After the first start, this kitshn cannot go back to a release from before combined approvals. You can still turn the feature off.

## Turn it on

1. Open **Settings → Combined approvals & trusted devices** on the map as an owner.
2. Fix anything that the section lists, then select **Check again**.
3. Select **Turn on…**, confirm, and use your passkey.
4. Wait about two minutes. Your machines switch to the new rules first. You can cancel until then.
5. When the section says that it is on, select **Access rules changed** at the bottom of the page. This reloads the tab. Other open tabs show the same button. They never reload by themselves after this change, so you can finish what you are writing first.

If a machine is offline when you start, kitshn asks before it continues. That machine may keep its current rules until it reconnects. A machine that goes offline while you wait does not stop the start, because its old rules end within the two minutes. A machine that connects with an older daemon gets no rules until you update it.

If a check fails while you wait, kitshn stops the start and leaves everything as it was. The History names the reason.

To check it, share a Room with control and two approvals. Ask the recipient to rename the Room. The request should stay open until both people approve, and the Room should then get its new name once.

## Turn it off

Select **Turn off…** in the same section. It takes effect at once and also works while kitshn is paused. Shares that only combined approvals can enforce give no access until you turn it on again. The section shows how many there are. Other shares keep working.

## Let approvers approve their own requests

Each approver of a share has the choice **May approve their own requests**. It shows only if somebody who gets the share is also that approver, or one of its people. It is on for a new approver.

- **On:** a person can approve what they, or an agent or token of theirs, asked for. They do it from a login of their own. A token can never approve a request of its own person.
- **Off:** somebody else has to approve. If nobody else can, kitshn refuses to save the share and says so.

A person in the group who can't approve a request gets no message about it, no count in the Inbox and no **Approve** button. That is so if they asked themselves and the choice is off, or if their own access is too low for it. They can still open the request and deny it, and the page says why. If the approver still has to choose something, such as the machine of a new app, kitshn can't know this before. Then it asks everybody in the group and checks the access when somebody approves.

The choice stays when you turn combined approvals off again: access shows it as "never for their own request". A new Room that somebody makes through such a share keeps it. If you give the same share again, kitshn keeps the one that exists, with its choice.

An agent that is a Member of its own counts as somebody else. With several approvers, each of them needs a different person, whatever this choice says. The logins and tokens of one identity count as one person.

Who passes a share on can turn the choice off, but not on.

## Verify a request that you started

You can start something on one device and verify it on any other device where you are signed in. The request names the login that it comes from, such as "Chrome on a Mac", and when that login began. The login names itself, so take it as a hint.

If your share needs a passkey, the command line asks for it this way: it prints a link and waits. Open the request on your phone or in your browser (in the map: **Inbox**), select **Verify** and use your passkey. The command then goes on by itself. For ten minutes after that, this login needs no other verification, so a whole deploy takes one touch. The page says this above the button and names the login. It counts for no other login, no agent and no answer to a request of somebody else. A share that asks for more, such as a shorter time, still asks. Signing out, revoking the login and Pause end it. What an owner does in person, such as turning combined approvals on, works only in the map. `kitshn login --passkey` is not needed any more.

If you did not start the request, select **This wasn't me** and confirm. kitshn closes the request, signs that login out and closes its other open requests too. Their pages say why. It also closes the open requests of yours that name no login, because they can be from there. What that login has open closes as well, such as a terminal, a forwarded port or a look inside, and a command that waits for it never starts. A code that it got for a machine does not work any more. A command that runs by itself goes on, and so does a deploy that started. The page says so, and you can stop the command in the Jobs of its card. A terminal that the login joined closes too, also one of yours, because it could type there. So does yours if it runs on a request that the login sent. kitshn also closes what it cannot match to any login of yours, such as a terminal of a program that named none and whose sign-in ran out since. Some things kitshn cannot close: a port that the login opened for one IP address without approvals stays open for up to 12 hours, and the page names it with its end. A local port that it shared with `kitshn share` stays open until somebody stops it, and the page links to its card. If it signed in to an Active Site, it stays signed in there. A GitHub token that it got works for up to an hour. Access that lasts stays too, such as a proxy token or a device that this login invited. History shows it. History records on the row of the request that it was not yours, without the name of the login. This works on every request that another login of yours started, however it ended, for as long as its page exists: at least 90 days after its end. If the request ran already, signing the login out does not take back what it did. The page says so, and then where to undo it. Every other login on the same Cloudflare sign-in ends too. If yours is one of them, you are signed out here too, and kitshn says so before you confirm. The button does not show in the login that sent the request.

Once you have a login that kitshn knows, a call on the passkey path that opens something, such as a terminal or a port, has to name it, because only then kitshn can close it later. A command line from before 21 December 2026 cannot do that. kitshn refuses such a call and says what to do: update kitshn on that computer, then run `kitshn login`. Everything else works without it, also an approval on a phone that has no login of kitshn yet.

You can also sign another login out without a request: in Kitshn Desktop, open **Manage access → Devices and sessions** and select **Revoke**. It ends the same things as **This wasn't me**. Before you confirm, it names every login that ends and what stays open. If that changes while you read, kitshn asks again once, and also a second time if you would be signed out here. The other browser or program then needs a new sign-in at Cloudflare. History records it under Access, without the name of the login.

A trusted device that you remove takes the logins that are linked to it along. A browser passkey is linked to no login, so removing one signs nobody out. If you lost a phone, also select **Revoke** on its login under **Other sessions**.

A passkey login names nobody's browser, and Cloudflare keeps it for ten minutes. So after you sign a login out in one of these ways, a passkey login of yours from before counts only together with a kitshn login that goes on. Where you have none, sign in to kitshn there again or wait ten minutes. Pause always works.

If you do not know that login, somebody else may be able to sign in as you. Change the password of the account that you sign in with too.

## If kitshn refuses

kitshn says what stopped the change and what to do next, in the map, the Inbox, the command line and Kitshn Desktop. If the reason depends on access that you cannot see, it says only that.

## If passkey confirmation stops working

After the first start, kitshn checks each passkey login more strictly, even while the feature is off. The login must be from the last ten minutes, and the passkey app in Cloudflare Access must have the settings that kitshn gave it.

- If someone changed that app, run the kitshn installer again to repair it.
- If kitshn cannot reach Cloudflare, try again in a minute.

You can still pause kitshn, lock it down and turn combined approvals off meanwhile. Resuming needs a confirmed passkey if your access asks for one. Do that in the map.

A share that asks for a recent passkey also limits how long an approval waits. Ten minutes after the passkey login of the person who asked or approved, that login no longer counts. Send the request again to renew it. An approval that you give for a longer time does not depend on that login afterwards.

## Remove a person or device

kitshn refuses to remove a person or device while a share needs their approval. The same applies when too few people would remain to give every approval, also after you edit a group. Change the approvers of that share first. You can always remove someone who only receives the share.

If you delete a Room, a Card or a person that has access through combined approvals, Undo brings the share back with all its approvals. It refuses if an approver is gone or too few people remain to give every approval. The same applies to a Card that you move to Private, which loses its own shares.

History shows each change under Share with the access before and after it. You cannot undo such a change. Undo of an older change refuses when somebody changed or removed the same share later.

## Use the CLI

Reading the status needs view access to the whole kitshn, and changing it needs control. Turning it on also needs a person with a passkey. An agent can do it only through a share that asks a person for approval, and that person confirms with a passkey. The request shows the approver that the first start is one-way and which machines are offline. An agent with full control can turn it off without asking.

```sh
kitshn op identity.status
kitshn op identity.set '{"enabled":true}'
kitshn op identity.set '{"enabled":false}'
```

To start while machines are offline, name each one: `"acceptOffline":["<machine card id>"]`. `identity.status` lists them. A machine that drops later needs its own consent. After a start, read `identity.status` until `state` is `on`.
