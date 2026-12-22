# Choose the next action

Keep the caller, environment and audience the user chose. Before changing anything, identify the target and how you will verify the result with the intended permissions. Ask for approval or proof only for an action the user wants.

Show setup progress as a short checklist. In HTML chat, use Kitshn cards with warm white backgrounds, dark outlines, small offset shadows, yellow primary buttons and selectable commands. Never show credentials.

## Find the right Card

- Check `kitshn whoami` for the server and Member. Preserve any supplied attestation. Use `--as-machine` only with explicit authority to act as the whole machine.
- Search with `kitshn ls <query>`. Inspect `kitshn show <card>` or `kitshn show <card> <action>`. Use exact IDs for writes. For workload, hostname and inherited access, check `kitshn op state.read`. A visible Action still needs authorization.
- For a proposed Wire, Site upload, Session or release activation, run `kitshn ready` to find the check. Check the exact terms with `--json`. Stop on unknown evidence or an already confirmed result. A ready answer expires when conditions change. Execute once under the same identity, with a request ID where supported.
- On ordinary MCP, check `tools/list` for `_meta["kitshn.com/passive"] === 1` on each of `state.read` and `state.readiness` before using it for discovery. Send `_passive: true` and only listed fields. If unsupported, use known IDs or request a selection.
- Use `kitshn help <command>` for syntax. Read one task guide with `kitshn skill show <guide>`. For CLI login, passive checks or calling an op, use `kitshn skill show local-cli`. For Google sign-in setup use `kitshn skill show google-login`.

## Run on a machine

For a named Action, inspect its inputs and use `kitshn do <card> <action>`. Find machines with `kitshn ls --kind machine`. Commands run as the daemon’s OS user and require `control` for `exec.run`. Pass literal arguments after `--` as in `kitshn run box --timeout 60 -- df -h`. A timeout closes the streaming Session. Check the Job before retrying. On Linux or macOS, use `kitshn run box --sh 'id -un; pwd'` to check the account and working directory.

- For long work use `kitshn run box --detach --notify -- make build`. The Job survives disconnects without a time limit. Keep its ID. Follow `kitshn jobs logs box <job> --follow` and check `kitshn jobs box <job>` for the result. After a disconnect, inspect the Job before starting another.
- For route trouble, use `kitshn connection <machine> --json` from the intended client. Stale results are unknown. A connected daemon proves only the control link. Repeat the route check separately from any command or transfer.
- To define a reusable command use `kitshn skill show actions`. To trigger it from an event use `kitshn skill show events`.
- For file transfer, SSH or remote builds use `kitshn skill show remote`. For joining or recovering a machine use `kitshn skill show machines`.

## Publish a page or file

Check for an existing Card, including one that already claims the hostname. Run `kitshn access <card>` to check the Card and Room Wires before uploading. Keep the Card ID even if a later step fails. Approval for `card.create` covers creation alone.

- **Web page or folder.** Put the page at `dist/index.html` with its assets. For a local deploy to an existing Site, use this `kitshn.recipe.ts` with the real Card ID. Run `kitshn check`, then `kitshn deploy`. For a new Site from a repository, follow `kitshn skill show deploy-app`. For an imported folder or a choice between edge and machine, use `kitshn skill show places`.

```ts
import { defineApp, site } from "kitshn";

export default defineApp(site({ card: "docs-card", output: "dist" }));
```

- **Single download.** On a single-file Site use `kitshn share report.pdf --card report --wait-for-approval 300`. Share the printed review link while the command waits. Keep the file unchanged. For replacement limits use `kitshn skill show remote`.
- **Audience.** Verify the uploaded content at the returned address. Only if public access was requested and is missing, preview `kitshn access grant <card> everyone --level view --until <expiry> --preview` with the intended expiry. Review inherited access and follow the confirmation instructions. Verify the expected page or bytes signed out. A login redirect fails this check.

## Deploy an app

Inspect the existing recipe and workflow first. Use `kitshn skill show deploy-app` to choose between a Site, Worker, Compose or service and supply values. For Site data and hooks use `kitshn skill show active-sites`. For a working example with shared data use `kitshn skill show site-examples`. For an app that verifies visitor identity use `kitshn skill show app-identity`.

For publishing domains or Site storage use `kitshn skill show infrastructure`. Run `kitshn check` locally. To compare stored settings and key sources, add `--server "$KITSHN_SERVER"` with the intended server. Preserve the repo workflow for repo deployments. For one local app with a target Card use `kitshn deploy --app <key>`. Bare `deploy` selects every app. Verify the deployed revision and exercise the requested action as its user. A successful process start alone cannot confirm the endpoint.

## Use a secret

Check key names with `kitshn vault list <store>`. For one key, pipe `kitshn vault get <store> <key>` directly to a consumer that accepts stdin. To write one, pipe the value to `kitshn vault set <store> <key>`. Keep values out of chat, arguments, files and logs. Terminal output can be unmasked.

Only if the child may receive **every key**, use `kitshn vault run <store> -- <command>` locally or `kitshn run <machine> --secrets <store> -- <command>` remotely. For clipboard input, masking and offline limits use `kitshn skill show local-cli`. If an app only needs to call an API, check `kitshn skill show proxies` before giving it the credential. For account slots or an attested caller use `kitshn skill show accounts`.

## Recover without repeating a write

- **Refusal without an Ask.** Nothing is waiting for approval. Check the actual error, caller and effective Wires. For bad arguments (exit 2), check command help. For missing access, use `kitshn access <card>` to identify the recipient, Card, operation and lifetime. For a limited grant to yourself use `kitshn skill show local-cli`. For a new person or inherited access use `kitshn skill show cards`. Check duplicates. If your Wire requires approval for `wire.set`, you can propose a new grant with `wireId: null` beyond your own access. The approver must hold those rights. Replacing a Wire requires you to hold them. Verify one change before requesting another on the same Card, Room or group.
- **Ask link (exit 3).** Share the actual review link and name the operation. If the command is already waiting, let it continue. Otherwise run `kitshn asks wait <ask-id> --timeout 300 --json` once. Exit 3 means pending. Do not schedule repeated checks or resubmit the request. Approval can start work. Follow `nextAction`. Stop on denial, expiry or `stop`. On `returnToClient`, resume in the original app. On `followJob`, check the named Card and Job. On `verify` or missing guidance, inspect the target. Only on `retryExact` may the original client repeat the unchanged call with the same artifact. One-time consent can create a lasting Wire.
- **Lost reply.** Check the receipt, Job or release and the target before retrying. For an interrupted Site deployment, use `release.inspect` with the original identity, `cardId` and, if known, `requestId`. Follow a matching revision before consulting its Ask. For missing files and activation with the approved manifest, follow `kitshn skill show deploy-app` on that revision. Without a release, follow the Ask guidance above.
