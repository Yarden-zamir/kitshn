# Choose the next action

kitshn puts your websites, apps and files online from your own Cloudflare account, and one map shows who can open each.

Keep the caller, environment and audience the user chose. Before changing anything, identify the target and how you will verify the result with the intended permissions. Ask for approval or proof only for an action the user wants. Never show credentials.

Read a task guide with `kitshn skill show <guide>`, and the syntax with `kitshn help <command>`.

| Task | Guide |
| --- | --- |
| Log in, check access, call an op, wait for an approval, use a vault | `local-cli` |
| Give a script or service that runs by itself its own access | `program-access` |
| Run commands, copy files, SSH, builds on a machine, pages | `remote` |
| Deploy an app, supply its values, recover a deploy | `deploy-app` |
| Choose the edge or a machine | `places` |
| Data, hooks and uploads of a Site, examples, limits for visitors | `active-sites`, `site-examples`, `visitor-limits` |
| Files into a Site, or a copy of a Site | `copy-site` |
| Make a view of kitshn, such as "my machines as a table" | `views` |
| Share a Card, change its keys or its capabilities | `cards` |
| Several Screens, a display on the wall, open something in front of a person | `screens` |
| A command with a name, or one that an event starts | `actions`, `events` |
| Build each push or tag, files into a GitHub release | `commit-builds` |
| Several approvals for one change | `combined-approvals`, `approval-details` |
| Who visits an app, Google sign-in, apps with OAuth | `app-identity`, `google-login`, `connected-apps` |
| Join or recover a machine, domains, Site storage | `machines`, `infrastructure` |

## Find the right Card

- Check `kitshn whoami` for the server and Member. Preserve any supplied attestation. Use `--as-machine` only with explicit authority to act as the whole machine.
- Search with `kitshn ls <query>`. With `--json`, each card has its `status`, `version`, `addresses` and `everyone` (open to the internet). Add `--all` before you count or filter, because a list stops at 25. `kitshn show <card>` says the status, machine, live version, addresses and who has access. `kitshn show <card> <action>` has the inputs. Use exact IDs for writes.
- **A read asks nobody by itself.** Without the right it fails, says so, and prints the same command with `--intent "<why>"`, which asks. Ask only if you need the answer for your task, and write the real reason: the person reads it. If no such command is printed, nobody can be asked for it. Over MCP the addition is `_intent`. A command that changes something asks as ever.

## Run on a machine

Find machines with `kitshn ls --kind machine`. Prefer a named Action: `kitshn do <card> <action>`. Else pass literal arguments after `--`: `kitshn run box -- df -h`. For long work add `--detach`, then use `kitshn jobs logs box <job> --follow`.

For more than one line, use `kitshn run box --script deploy.sh -- staging`. Never encode a script.

Check the Job in the message before retrying, also after exit 255. Add `--notify` only if the person asked to be told. For route trouble, use `kitshn connection <machine>` from the intended client.

## Publish a page or file

Run `kitshn publish <path> --json` and give the person the `address`. The same path updates its page.

- **Audience.** Whoever can open the Room can open the page: `--room Family`. `--public` only chooses a Room already open to everyone. If none exists, tell the person and grant no access. `cards` says how they open one Card to everyone.
- **Request (exit 3).** Give the person `askUrl`. The same command finishes after the approval. Changed files need a new request.
- **Left out.** Name the files in `leftOut` that the person may expect.

## Deploy an app

Inspect the existing recipe and workflow first. Run `kitshn check` locally. To compare stored settings and key sources, add `--server "$KITSHN_SERVER"` with the intended server. Preserve the repo workflow for repo deployments. The first deploy of a new app makes its Card, from GitHub Actions and from a laptop. For one local app use `kitshn deploy --app <key>`, with `--room` for the Room of a new Card (else Private). A Card that GitHub Actions deploys changes from here only with `--to <card>`: use that only if the person asked for it. Bare `deploy` selects every app. Verify the deployed revision and exercise the requested action as its user.

**What only a person can do,** such as to buy a domain, comes as `needs`. Show its `what`, `where` and `next` to the person, then go on. `needs.call` is a call that makes yours possible. `deploy`, `address` and `share` ask for a domain themselves. See `infrastructure`.

## Share with a person

Use the address that the person gave you. Never guess or complete one.

```sh
kitshn access grant <card> dana@example.com --level view --until friday --json
```

- A new address becomes a guest in the same change. Never create the person first with `member.set`: that makes a full Member, who can open everything that all people can.
- Take the level and the end from the request. If the person named no end, use the time that the task needs, or 3 days (`--until 3d`), and say so. Use `--permanent` only when the person asked for access with no end.
- Exit 3: one approval covers the person and the access. Share the Ask link and the full address with the approver. The access starts with the approval.
- For the invitation after the approval, repeat the command with the `--until <time>` that it printed.
- kitshn sends no message. Hand `people[].invitation` and `until` to the person who asked you.

## Use a secret

Put a key for one app on the Card of that app, and name the key in the recipe. The next `kitshn deploy` gives it to the app. No place is narrower, although everybody with `control` on the Card can read it. So store it there without asking first, and then name these people (`kitshn access <card>`) to the person who asked you.

```sh
# shop is the ID of the Card.
pbpaste | kitshn vault set shop STRIPE_KEY
# In the recipe: env: { STRIPE_KEY: secret.string() }
```

When a key is missing, the deploy stops and prints the link and the command for it. Add the key and deploy again. A Compose app also names the key under `environment` in its Compose file. A Site takes no keys. Name a Card with `secret.string({ from: "<card>" })` only for a key that several apps share, or that pull request previews get too. More is in `deploy-app`.

`kitshn vault list <store>` names the keys. Pipe `kitshn vault get <store> <key>` directly to a consumer that accepts stdin. Keep values out of chat, arguments, files and logs. Terminal output can be unmasked.

Only if the child may receive **every key**, use `kitshn vault run <store> -- <command>` locally or `kitshn run <machine> --secrets <store> -- <command>` remotely.

## Recover without repeating a write

- **Refusal without an Ask.** Nothing is waiting for approval. For missing access, the error names what you need. If the person wants the action, propose the smallest grant at once: `kitshn access grant <card> <your ID from whoami> --level control --op exec.run --until 1h`. Its Ask is the question to the approver, so do not ask in chat first, and do not switch to `--as-machine`. Take the level and the operation from the error. If the command prints a review, nobody is asked yet: run it again with the printed `--confirm`, and with the exact end from the review in place of `1h`. If the proposal is refused too, name who can grant it: `kitshn access <card>` shows who has `control`.
- **Ask link (exit 3).** Nothing ran yet. Share the link, name the operation and run the same command again after the approval. To wait, add `--wait-for-approval` or set `KITSHN_WAIT_FOR_APPROVAL=300`, never write a loop. `kitshn asks show <id>` says what to do next, `asks cancel` takes it back. Without a link, 3 is the exit code of the command itself.
- **Answered or over.** Follow the `nextAction` of `asks show --json`, whatever the `state` says; `local-cli` explains each. Only two let you send a write again: `retryExact`, with the same files, and `resubmit`, because the target changed and nothing ran. After `done` the change is made. The same command changes nothing then and prints the result, such as the invitation of a share with an email address. Share the new link of `resubmit`, or wait for the `askId` that it names. With `verify` or none, look at the target first. At `stop`, end there. One-time consent can create a lasting Wire.
- **kitshn updates itself.** `kitshn deploy` and `kitshn publish` wait for it. If they say that kitshn may still be updating, wait a few minutes and run the same command again.
- **Lost reply.** Only these find their first call again, so run the same command again:
  - `kitshn publish`. It continues with the same page.
  - A share with an email address, with the exact `--until` that it printed.
  - A deploy of a Site, or the same GitHub workflow run. It finishes the release and asks for no second approval. Make no new build, because the files have to be the same.
- **Lost reply of any other command,** also of `run`, `do` and a share with a Member ID: check the receipt, Job or release and the target first. Use `kitshn jobs <card>`, `kitshn asks` and `kitshn access <card>`. Repeat it only if nothing happened.
