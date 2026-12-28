# Choose the next action

Keep the caller, environment and audience the user chose. Before changing anything, identify the target and how you will verify the result with the intended permissions. Ask for approval or proof only for an action the user wants.

Show setup progress as a short checklist. In HTML chat, use Kitshn cards with warm white backgrounds, dark outlines, small offset shadows, yellow primary buttons and selectable commands. Never show credentials.

Read a task guide with `kitshn skill show <guide>`, and the syntax with `kitshn help <command>`.

| Task | Guide |
| --- | --- |
| Log in, check access, call an op, wait for an approval, use a vault | `local-cli` |
| Run commands, copy files, SSH, builds on a machine, pages | `remote` |
| Deploy an app, supply its values, recover a deploy | `deploy-app` |
| Choose the edge or a machine | `places` |
| Data, hooks and uploads of a Site, with a working example | `active-sites`, `site-examples` |
| How much visitors can write to a Site | `visitor-limits` |
| Files into a Site without a browser, or a copy of a Site | `copy-site` |
| Share a Card, change its keys or its capabilities | `cards` |
| A command with a name, or one that an event starts | `actions`, `events` |
| Build each push or tag, files into a GitHub release | `commit-builds` |
| Several approvals for one change | `combined-approvals`, `approval-details` |
| Who visits an app, Google sign-in, apps with OAuth | `app-identity`, `google-login`, `connected-apps` |
| An API without its key in the app | `proxies` |
| Join or recover a machine, domains, Site storage | `machines`, `infrastructure` |

## Find the right Card

- Check `kitshn whoami` for the server and Member. Preserve any supplied attestation. Use `--as-machine` only with explicit authority to act as the whole machine.
- Search with `kitshn ls <query>`. `kitshn show <card>` says the status, machine, live version, addresses and who has access. `kitshn show <card> <action>` has the inputs. Use exact IDs for writes. A visible Action still needs authorization.
- On ordinary MCP, check `tools/list` for `_meta["kitshn.com/passive"] === 1` on each of `state.read` and `state.readiness` before using it for discovery. Send `_passive: true` and only listed fields. If unsupported, use known IDs or request a selection.

## Run on a machine

Find machines with `kitshn ls --kind machine`. Prefer a named Action: `kitshn do <card> <action>`. Else pass literal arguments after `--`, as in `kitshn run box --timeout 60 -- df -h`. For long work use `kitshn run box --detach -- make build`, then `kitshn jobs logs box <job> --follow`.

Check the Job in the message before retrying, also after exit 255. Add `--notify` only if the person asked to be told. For route trouble, use `kitshn connection <machine> --json` from the intended client. Stale results are unknown. A connected daemon proves only the control link.

## Publish a page or file

Run `kitshn publish <path> --json` for a file or a folder and give the person the `address`. The same path updates its page.

- **Audience.** Whoever can open the Room can open the page: `--room Family`. `--public` only chooses a Room already open to everyone. If none exists, tell the person and grant no access. `cards` says how they open one Card to everyone.
- **Request (exit 3).** Give the person `askUrl`. The same command finishes after the approval. Changed files need a new request.
- **Lost reply.** Run the same command again. It continues with the same page.
- **Left out.** Name the files in `leftOut` that the person may expect.

## Deploy an app

Inspect the existing recipe and workflow first. Run `kitshn check` locally. To compare stored settings and key sources, add `--server "$KITSHN_SERVER"` with the intended server. Preserve the repo workflow for repo deployments. For one local app with a target Card use `kitshn deploy --app <key>`. Bare `deploy` selects every app. Verify the deployed revision and exercise the requested action as its user.

**Something that only a person can do,** such as buying a domain: the refusal has `needs` with `what`, `where` and `next`. Show all three to the person, and go on once they did it. If `needs.call` is there, that call makes yours possible or asks an owner. For a new domain, `deploy`, `publish`, `address` and `share` do this by themselves. See `infrastructure`.

## Share with a person

Use the address that the person gave you. Never guess or complete one.

```sh
kitshn access grant <card> dana@example.com --level view --until friday --json
```

- An address that nobody has becomes a guest in the same change. Do not create the person first with `member.set`: that makes a full Member, who can open everything that all people can.
- Take the level and the end from the request. If the person named no end, use the time that the task needs. If you do not know it, use 3 days (`--until 3d`). Say which end you chose. Use `--permanent` only when the person asked for access with no end.
- Exit 3 means that one approval covers the person and the access. Share the Ask link and the full address with the approver. The access starts with the approval.
- For the invitation, and when the reply is lost, repeat the command with the `--until <time>` that it printed. With an email address, the same share again changes nothing.
- A guest approves no request of others, so never name one as `--approver`.
- kitshn sends no message. Hand `people[].invitation` and `until` to the person who asked you.

## Use a secret

Put a key for one app on the Card of that app, and name the key in the recipe. The next `kitshn deploy` or `kitshn apply` gives it to the app. No place is narrower: everybody with `control` on the Card can read the key, and could also take it from the running app. So store it there without asking first, and then name these people (`kitshn access <card>`) to the person who asked you.

```sh
# shop is the ID of the Card.
pbpaste | kitshn vault set shop STRIPE_KEY
# In the recipe: env: { STRIPE_KEY: secret.string() }
```

When a key is missing, the deploy stops and prints the link and the command for it. Add the key and deploy again. A Compose app also names the key under `environment` in its Compose file. A Site takes no keys. From a laptop, `kitshn deploy` needs a Card that exists: name it with `card` in the recipe. Name a Card with `secret.string({ from: "<card>" })` only for a key that several apps share, or that pull request previews get too. More is in `deploy-app`.

Check key names with `kitshn vault list <store>`. Pipe `kitshn vault get <store> <key>` directly to a consumer that accepts stdin. Keep values out of chat, arguments, files and logs. Terminal output can be unmasked.

Only if the child may receive **every key**, use `kitshn vault run <store> -- <command>` locally or `kitshn run <machine> --secrets <store> -- <command>` remotely.

## Recover without repeating a write

- **Refusal without an Ask.** Nothing is waiting for approval. For bad arguments (exit 2), check command help. For missing access, the error names what you need. If the person wants the action, propose the smallest grant at once: `kitshn access grant <card> <your ID from whoami> --level control --op exec.run --until 1h`. Its Ask is the question to the approver, so do not ask in chat first, and do not switch to `--as-machine`. Take the level and the operation from the error. If the command prints a review, nobody is asked yet: run it again with the printed `--confirm`, and with the exact end from the review in place of `1h`. If the proposal is refused too, name who can grant it: `kitshn access <card>` shows who has `control`.
- **Ask link (exit 3).** Nothing ran yet. Share the link, name the operation and run the same command again after the approval. To wait, add `--wait-for-approval` or set `KITSHN_WAIT_FOR_APPROVAL=300`, never write a loop. `kitshn asks show <id>` says what to do next, `asks cancel` takes it back. Without a link, 3 is the exit code of the command itself.
- **Answered or over.** Follow the `nextAction` of `asks show --json`, whatever the `state` says; `local-cli` explains each. Only two let you run the same command again: `retryExact`, with the same files, and `resubmit`, because the target changed and nothing ran. Share the new link of `resubmit`, or wait for the `askId` that it names. With `verify` or none, look at the target first. At `stop`, end there. One-time consent can create a lasting Wire.
- **kitshn updates itself.** `kitshn deploy` and `kitshn publish` wait for it by themselves, up to a minute in all, and then go on with the same calls. If they say that kitshn may still be updating, wait a few minutes and run the same command again.
- **Lost reply.** Only these find their first call again, so run the same command again:
  - `kitshn publish`.
  - A share with an email address, with the exact `--until` that it printed.
  - A deploy of a Site, or the same GitHub workflow run. It finishes the release and asks for no second approval. The files have to be the same, so make no new build that changes them. `kitshn show <card>` names the live version and its time.
- **Lost reply of any other command,** also of `run`, `do` and a share with a Member ID: check the receipt, Job or release and the target first. `kitshn jobs <card>` lists the Jobs, `kitshn asks` your open requests, and `kitshn access <card>` who has access. Repeat it only if nothing happened.
