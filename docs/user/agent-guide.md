# Choose the next action

Keep the caller, environment and audience the user chose. Before changing anything, identify the target and how you will verify the result with the intended permissions. Ask for approval or proof only for an action the user wants.

Show setup progress as a short checklist. In HTML chat, use Kitshn cards with warm white backgrounds, dark outlines, small offset shadows, yellow primary buttons and selectable commands. Never show credentials.

## Find the right Card

- Check `kitshn whoami` for the server and Member. Preserve any supplied attestation. Use `--as-machine` only with explicit authority to act as the whole machine.
- Search with `kitshn ls <query>`. Inspect `kitshn show <card>` or `kitshn show <card> <action>`. Use exact IDs for writes. For workload, hostname and inherited access, check `kitshn op state.read`. A visible Action still needs authorization.
- On ordinary MCP, check `tools/list` for `_meta["kitshn.com/passive"] === 1` on each of `state.read` and `state.readiness` before using it for discovery. Send `_passive: true` and only listed fields. If unsupported, use known IDs or request a selection.
- Use `kitshn help <command>` for syntax. Read one task guide with `kitshn skill show <guide>`. For CLI login, passive checks or calling an op, use `kitshn skill show local-cli`. For Google sign-in setup use `kitshn skill show google-login`.

## Run on a machine

For a named Action, inspect its inputs and use `kitshn do <card> <action>`. Find machines with `kitshn ls --kind machine`. Commands run as the daemon’s OS user and require `control` for `exec.run`. Pass literal arguments after `--` as in `kitshn run box --timeout 60 -- df -h`. A timeout also stops the command. Check the Job in the message before retrying. On Linux or macOS, use `kitshn run box --sh 'id -un; pwd'` to check the account and working directory.

- For long work use `kitshn run box --detach -- make build`, then `kitshn jobs logs box <job> --follow`. It waits while the machine is away and exits with the code of the command. After 255, check `kitshn jobs box <job>` before you start another. Add `--notify` only if the person asked to be told.
- For route trouble, use `kitshn connection <machine> --json` from the intended client. Stale results are unknown. A connected daemon proves only the control link.
- To define a reusable command use `kitshn skill show actions`. To trigger it from an event use `kitshn skill show events`.
- For file transfer, SSH or remote builds use `kitshn skill show remote`. For joining or recovering a machine use `kitshn skill show machines`.

## Publish a page or file

Run `kitshn publish <path> --json` for a file or a folder and give the person the `address`. One request covers the page, its address, these files and who can open it.

- **Request (exit 3).** Give the person `askUrl`. Run the same command again after the approval, or add `--wait-for-approval 300`. Changed files need a new request.
- **Lost reply.** Run the same command again. It continues with the same page.
- **Existing page.** The same path updates its page. From elsewhere add `--to <address>`. `kitshn address <page> <hostname>` replaces its address: the old one stops at once.
- **Audience.** Whoever can open the Room can open the page: `--room Family`. `--public` only chooses a Room already open to everyone. If none exists, tell the person and grant no access.
- **Left out.** Name the files in `leftOut` that the person may expect.

Options: `kitshn skill show remote`. For a Site from a repository, with headers, visitor data or more than 500 files, follow `kitshn skill show deploy-app`. For a choice between edge and machine use `kitshn skill show places`.

## Deploy an app

Inspect the existing recipe and workflow first. Use `kitshn skill show deploy-app` to choose between a Site, Worker, Compose or service and supply values. For Site data and hooks use `kitshn skill show active-sites`. To put files into a Site without a browser, or to copy a Site, use `kitshn skill show copy-site`. For a working example with shared data use `kitshn skill show site-examples`. For an app that verifies visitor identity use `kitshn skill show app-identity`.

For publishing domains or Site storage use `kitshn skill show infrastructure`. Run `kitshn check` locally. To compare stored settings and key sources, add `--server "$KITSHN_SERVER"` with the intended server. Preserve the repo workflow for repo deployments. For one local app with a target Card use `kitshn deploy --app <key>`. Bare `deploy` selects every app. Verify the deployed revision and exercise the requested action as its user.

## Share with a person

Use the address that the person gave you. Never guess or complete one.

```sh
kitshn access grant <card> dana@example.com --level view --until friday --json
```

- An address that nobody has becomes a guest in the same change. Do not create the person first with `member.set`: that makes a full Member, who can open everything that all people can.
- Take the level and the end from the request. If it names no end, ask, or choose a short one and say so. Use `--permanent` only when the person asked for access with no end.
- Exit 3 means that one approval covers the person and the access. Share the Ask link and the full address with the approver. After `retryExact`, repeat the command with the `--until <time>` that it printed. With `--wait-for-approval <seconds>` the same command finishes by itself.
- When the reply is lost, repeat the command with the `--until <time>` that it printed. The same share again changes nothing and gives the same invitation. A guest approves no request of others, so never name one as `--approver`.
- A machine goes by `machine:<name>` instead.
- kitshn sends no message. Hand `people[].invitation` and `until` to the person who asked you.

## Use a secret

Put a key for one app on the Card of that app, and name the key in the recipe. The next `kitshn deploy` or `kitshn apply` gives it to the app. No place is narrower: everybody with `control` on the Card can read the key, and could also take it from the running app. So store it there without asking first, and then name these people (`kitshn access <card>`) to the person who asked you.

```sh
pbpaste | kitshn vault set shop STRIPE_KEY
# In the recipe: env: { STRIPE_KEY: secret.string() }
```

A new app has no Card yet. In GitHub Actions the first deploy makes it, and so does `kitshn apply` for a service. From a laptop, `kitshn deploy` needs a Card that exists: name it with `card` in the recipe. When a key is missing, the deploy stops and prints the link and the command for it. Add the key and deploy again.

A `KITSHN_<KEY>` GitHub secret or variable wins over the Card. When both hold a key, the deploy and `kitshn check --server` say that the key on the Card is not used.

Name a Card with `secret.string({ from: "<card>" })` only for a key that several apps share, or that pull request previews get too. In the short form, a preview takes no key from the Card of the production app.

A Compose app also names the key under `environment` in its Compose file. A Site takes no keys.

Check key names with `kitshn vault list <store>`. Pipe `kitshn vault get <store> <key>` directly to a consumer that accepts stdin. Keep values out of chat, arguments, files and logs. Terminal output can be unmasked.

Only if the child may receive **every key**, use `kitshn vault run <store> -- <command>` locally or `kitshn run <machine> --secrets <store> -- <command>` remotely. For masking and offline limits use `kitshn skill show local-cli`. When you choose how an app calls an API, see `kitshn skill show proxies`: the app can call it without ever holding the credential. For account slots or an attested caller use `kitshn skill show accounts`.

## Recover without repeating a write

- **Refusal without an Ask.** Nothing is waiting for approval. For bad arguments (exit 2), check command help. For missing access, the error names what you need. If the person wants the action, propose the smallest grant at once: `kitshn access grant <card> <your ID from whoami> --level control --op exec.run --until 1h`. Its Ask is the question to the approver, so do not ask in chat first. If the proposal is refused too, name who can grant it: `kitshn access <card>` shows who has `control`.
- **Ask link (exit 3).** Share the link and name the operation. If the command is already waiting, let it continue. Otherwise run `kitshn asks wait <ask-id> --timeout 300 --json` once. Exit 3 means pending, never denied. Until then, send nothing again and schedule no checks.
- **Approved.** Follow the `nextAction` that it prints. One-time consent can create a lasting Wire.
  - `retryExact`: run the same command again with the same files.
  - `followJob`: run `kitshn jobs logs <card> <job> --follow`.
  - `returnToClient`: continue in the app or workflow that asked.
  - `resubmit`: nothing ran, because the target changed. Run the same command once more and share its new link, or wait for the `askId` that it names.
  - `verify` or none: look at the target first.
  - `stop`, a denial or an expiry: stop.
- **Lost reply.** After an interrupted deploy of a Site, run the same command or the same GitHub workflow run again. It finishes the release and asks for no second approval. `kitshn show <card>` names the live version and its time. For any other command, check its receipt, Job or target before you repeat it.
