# What each approval covers

This is for shares that need [several approvals](combined-approvals.md) or one of [the other requirements that limit a share](combined-approvals.md#what-a-share-can-do). The request itself says what it covers. This guide says what comes after it: how long it counts, what ends it, and what needs approvals of its own.

## What ends an approval

Some approvals open something for a time, such as a terminal, or let something run by itself, such as an Action. These always end it:

- **End** on the card. You can press it, and so can whoever controls the card. If something runs by itself, whoever approved it can too.
- A Pause.
- A share or an approver that it rests on goes away or changes.

Nothing that ended comes back by itself, also not with a new share or the next deploy. A run that goes on at that moment ends by itself, or with **Stop** under Jobs. Every other approval counts once.

- Somebody uses **Sign out everywhere**. An approval from before does not count any more, unless the call ran already. The request stays open, and the same person can approve it again on its page.

## Look inside

**Logs, Jobs and status.** The first read asks once for all of it on that card: the logs, the Jobs and what they wrote, the events and their runs, the problems, and the use of memory and processor. You can read exactly that for an hour, and nobody else can. "Who has access" of the card shows who looks inside and until when. Your own Jobs need no request. A workflow run on GitHub asks for each read by itself. A [connected app](connected-apps.md) cannot look inside.

**The data of a Site** is a request of its own, also for an hour: its entries, its shared state, its visitors and the calls of its hooks. You see the entries that the rules of the Site show to the level of your share. With `view` these are the ones that `view` opens, and with `control` those of everybody. A share for single operations counts the same, for the operations that it names. The request says which it is. The files that people uploaded stay closed, and a copy of all the data needs a request of its own.

**Secrets and values.** A request names the key, never the value. A call that only reads may run again for a day, by the same caller, until any stored value changes. So a deploy from the command line that reads its keys from kitshn asks once for the keys and once for the files. If somebody sets another value before a change of a key runs, the same call asks again.

## Run a command

The request shows the command exactly as the machine gets it. It runs once. These need something extra:

- **Input:** a command that needs approvals gets none, unless you add `--stdin`. The request then warns that somebody can type anything into it. With `--stdin-file <path>`, the request shows the size and digest of the file, and the machine starts nothing if other bytes arrive.
- **`--detach`:** it starts by itself after the last approval, but not with variables in the call, because kitshn keeps no value of them. If the machine is offline then, kitshn tries for an hour. It starts only while the login that asked still exists.

A new key in a store, or another version of the app, asks again. A new value of a key does not: what the keys hold when the command runs counts. If somebody connected the machine again since you asked, the request ends. If a break leaves it open whether the command started, kitshn says so and never starts it a second time by itself.

## Open a connection

**A share with a machine,** with an agent on it or with a group that holds it, is for the computer that the machine was when somebody asked. If somebody connects the machine again or deletes it before the share exists, the request ends, and the same call asks again. Shares that the machine has already stay.

**An app that asks through its machine,** such as T3 Code, asks one person. Through a share that needs several approvals nobody can connect it. Then an owner can, or somebody whose share asks one person at most.

**Terminals and other connections.** `kitshn ssh`, `kitshn forward`, `kitshn connect` and `kitshn jobs attach` ask once. For an hour, you can then open the same thing as often as you like: the same user of the machine, the same port or the same Job. If somebody connects the machine again, all that is open for an hour there asks anew. Whoever works in a terminal could copy the key of the machine. If you doubt that, connect the machine again: the copy ends at once.

**A port for one address.** `ports.open_door` opens the port of a card for one IP address, for an hour and not for twelve. Everybody behind that address reaches it. Another address asks anew.

**A local port at an address of its own.** `kitshn share localhost:5173 --card <card> --hostname <name>` works for an hour, for everybody who may open the card. It needs `--card`, and a card that people can reach outside the local network.

**An SSH key of a machine.** `kitshn ssh-agent --target <machine> -- git commit -S` or `-- ssh deploy@server` asks once, before it starts the command. For 15 minutes it then signs with one key, either to log in elsewhere or to sign commits and files. For another command, or with `--socket`, add `--for login` or `--for sign`. If the machine offers several keys, name one with `--key <fingerprint>`. The key never leaves its machine.

## Deploy

A deploy can finish within a day without asking again. A newer deploy of the same app ends the older request. Somebody can share the app in the meantime: that does not stop a deploy that started.

**A new app** asks once. If the deployer lacks something else that the app needs, such as a machine, one of the approvers must hold it without a condition. If the share asks one person or one group, one yes must cover everything: kitshn asks those of them who can give all of it, or else one owner, and whoever asks reads only "an owner". A Room that does not exist is not made. There are two ways to say yes:

- **Approve** gives whoever deploys control of this one app, for good. They deploy new versions, run commands in it, read its keys, share it and remove it without asking, also where several people approved. The page names the machines where the builds of the repository run. They run as the user of kitshn there, and get all keys of the cards that the page names. Everyone who can push to a [branch or tag that deploys](deploy-app.md#choose-which-branches-and-tags-deploy) can do all of this, and the page names them. Its builds can start from any branch, so everyone who can push to the repository can change what they run. None of this covers another app, another machine, another computer that takes over that machine, or any other command there. The page also says which files the builds put into a GitHub release, and which workflow runs when no machine can.
- **Approve once** makes the app and lets one deploy of it go live, within a day. No share comes from it, also none that the recipe suggests, and no buttons. That stays so if the deployer gets more access before the app is there, or makes the app again later, until people approve shares for it. A share that somebody makes by hand stays. The next deploy asks again, and builds do not start by themselves.

If several people approve, one **Approve once** is enough to make it once. **Approve** shows only if each of them could share the app like this. To take it back, open the app, choose **Who has access** and remove the deployer. That also ends the right of its builds on their machines, and their keys. What runs already goes on until somebody stops it.

If kitshn knows the needs of the builds only later, for example from an older command line, it asks for them on a page of their own. If the repository gets another name on GitHub, its next deploy asks again, because kitshn knows who deploys by the name and the number together. If it gets another owner, or its owner gets another name, its builds stop too. To let them go on, share the app with the repository under its new name and deploy from there. That deploy asks for the builds again. Then remove the old name under **Who has access**.

**The address of a preview** comes from the recipe of the last deploy of the default branch, or is the one that kitshn makes up: `<repository>-<app>-pr-<number>` on your domain. If a pull request wants another one, a person says yes to it, also where the repository needs no approval for previews. kitshn asks somebody who fully controls the app and may use the domain themselves: first whoever has a share of the app, then of its Room, and an owner last. That yes counts until this pull request closes. The next pull request asks for itself, until the default branch has the address in its recipe.

**A preview of a pull request** asks once for the pull request. **Approve** covers its later pushes too, until its preview goes. Everyone who can push to the repository can then change what runs there, so the page says which repository and branch it is. It also names the machine where the preview runs, and the cards whose keys its code can get now. Those keys come from shares that the repository has already, and this approval gives none. **Approve once** covers only this push, and no share that the recipe suggests comes from it. A later **Approve** for the same preview gives them. Another pull request asks for itself, and a stranger's fork still starts nothing. The approval also ends when the app goes to another machine or another computer takes over its machine, with a Pause, and when the repository loses its share of the app. No share can say that kitshn asks at each push: for that, choose **Approve once** each time. For the two other terms, use a share of the app for the repository, limited to the operation `deploy.preview_ensure`:

- **Do not ask for a while:** give the repository that operation without an approver, with an end. When the same request came three times in a week, its page offers this as **Give access for a while…**.
- **Never ask:** the same without an end.

**A page that you drop on the map** asks once, for the page and its first files. Other files ask again. A page that has no files after a day goes away again. If you ask for an address that only an approver may give, it stays reserved for this page. For an address in another domain than that of the map, which you do not see, [ask for the domain first](infrastructure.md#add-a-publishing-domain). `kitshn publish` does that by itself.

**A page from `kitshn publish`.** If somebody else can open the page before it starts, the same command asks again.

**The recipe.** The approvals of a workflow run cover the recipe that it stores, and the Actions, functions and commands in it. The app gets them when it is live, so a deploy that fails changes none.

## The functions and commands of a recipe

`kitshn deploy` asks once for all that is new or changed. The rest keeps its approvals, and a removal asks nobody.

- **Another commit asks again,** because a function belongs to the commit of its deploy. Until everybody said yes, the functions of the last deploy go on.
- **A newer deploy ends the older request** if both change the same function or command. If the newer one changes nothing, or only drops a function that never ran, the older request stays open. Deny it then.
- **Only what rests on a share ends with it.** The others of the same request go on. A function also ends with the share of its app, because it reads that code.
- **What somebody ended stays ended,** also with the next commit. To start it again, delete it and deploy once more.
- **If the approvers of a deploy cannot give what a function needs,** the app goes live without it, and `kitshn deploy` says what is missing.
- **A function that needs you to verify,** for example with a passkey, is asked for after the deploy of a Site, except if the deploy needs that too. Then one request asks for both.
- **If you hold a machine alone,** it runs there, and nobody is asked for the others of its group.

## Actions that run by themselves

An Action can start on a schedule, when kitshn starts on its machine, or when somebody calls its webhook. You ask once, when you set it up or change it, and then it runs without a question.

The approvals are for its own time and trigger only. It also ends when its card moves to another machine. A changed or renamed Action is a new one. To start one that ended, press **Ask again**, and once more after the last approval. If it is also the test of a key, a new value of the key starts it only when you could run it alone.

## Events that start a command

`subscriptions.create` asks once, and then the command runs at each event. For a Room, a card that joins later counts too. A machine that comes later needs approvals of its own. Uploads need the page itself instead of its Room.

The card shows it under **Events**. When it ends, events that wait never run, also not at GitHub Actions. To start it again, press **Ask again**, or send `subscriptions.update` with the same spec. Ending it, or cancelling one of its runs, asks once if somebody else set it up.

A command that a machine also starts while it is offline, and an event that starts another operation of kitshn, need somebody whose share has no such requirement.

## The hooks, webhooks and buttons of a Site

`site.configure` and a deploy ask once for each one that needs something you do not hold alone. What did not change keeps its approvals. New ones start when the new version is live, and until then the old ones go on. **Automation** on the tab of the Site shows who approved each one.

- **An address in a key:** whoever can change the key can send the data of the hook somewhere else, and nobody is asked again.
- **What a hook sends and answers:** anything that the visitor types or the page can read. Whoever sends a hook without a queue reads up to 2,048 characters of the answer, also without a right on the app that answers.
- **While kitshn cannot check the approvals,** a hook with a queue takes new calls and keeps them. One that ended sends nothing any more. A call that waited since before the hook changed never goes to the new address. If you take a hook out of the config and add it again later, a call that still waited can go out.

**Buttons.** The approvals cover one operation on one card. They give the visitor nothing: whoever presses must be signed in and hold the same right without the button. The code of the page can press it by itself for such a person. If an Action gets other keys later, its button stops until people approve it again. A button that needs more than its card, such as a command with the keys of another card, cannot rest on approvals. Neither can one that reads logs, Jobs or data. It works only while whoever set it up holds its operation alone.

**When a press itself needs approvals,** the last approval starts it, once, also when the page is closed. A button that the page did not [prepare](site-examples.md#recover-an-edit-upload-queued-call-or-button-press) waits for its page, which sends the call again.

## Somebody shares something

`wire.share`, `wire.set` and `wire.delete` ask for all approvals at once. The request says who gets what, where and until when. The last approval makes the share, also when whoever asked is gone by then, and the same call again reads what it made. The map shares the same way. Each approver needs all of the access that the share gives, and a new email address needs one who may add people. If `wire.share` or `wire.set` goes through a share that asks one person, and nobody whom your shares name can give all of it, alone or together, one owner is asked in their place, and whoever asks reads only "an owner". If your shares only ask several people who hold less, it is refused. `wire.delete` is refused then, and so is a share by a login of kitshn whose own share needs a passkey besides. If the end has passed, or somebody changed or lost what the request rests on, nothing is made. A request of a connected app ends with its connection, also one to several people.

**Conditions of its own.** A share can need what `asks` and `needsPasskey` cannot say, such as two approvers. Send `requirements` in place of both:

```json
{
  "wireId": null,
  "who": "kim",
  "targetKind": "card",
  "targetId": "menu",
  "level": "use",
  "ops": null,
  "endsAt": null,
  "requirements": [
    { "kind": "approval", "memberId": "dana", "self": true },
    { "kind": "approval", "memberId": "sam", "self": true }
  ]
}
```

- You see the person who gets the share and each approver on your map. Otherwise kitshn refuses it.
- A new share can be easier than your own. Then everybody who approves for you decides, and the request says that not all of them approve later. The map and `kitshn access` name before you confirm who decides.
- A share that is there keeps every condition that you are under yourself, or an owner changes it.
- A change with `asks` and `needsPasskey` alone is refused if the share has more conditions, so none goes away unseen.
- `wire.share` and a new Room with shares take no `requirements`.

**A new Room or Folder for Cards** (`organize.createRoomAndMove`) is made by the last approval in the same way, with its shares. If a Card or a share that it moves changed meanwhile, nothing is made, and you ask again. A place that you chose on the map for a new Folder needs your open page. Without it, the Folder stands at a free place.

## Machines

**Add machine** and **Connect again** ask once. After the approvals, press the same button again. The code shows once, and lets one computer in within an hour. Taking the request back ends it, and so does asking again for the same machine. The old computer then keeps its access. **Sign out everywhere** ends every unused code.

Cutting off a lost or stolen computer asks nobody, if you may do it alone, and then it also works during a Pause. **Update now** asks once and closes only what the request counted.

## People, groups and devices

Adding, changing or deleting a person or a group asks once, and so does pairing or removing a device. Read **More than it seems** first. It names who can then do everything, who can approve requests, and which login then acts as somebody else.

- **Nobody approves what gives them more,** also not for another login of theirs. If that leaves nobody, kitshn says so and asks nobody. Whoever controls all of kitshn alone gets nothing more, so they can approve.
- **Whoever becomes an approver counts for new requests only.**
- **The link to pair a device** works once, and ends with its approval.
