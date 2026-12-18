# Machine task receiver

Run a calculation or record a task through a private Kitshn hook. The task itself is one SQLite row. A receiver confirmation means that row exists. Kitshn tracks queue and transport state separately.

## Run locally on Unix

Use Node 24 with its built-in SQLite module. From this directory, run the tests without installing packages.

```sh
node --test receiver.test.mjs
```

The tests use disposable Unix sockets and databases. Two processes share one database. A local proxy drops a successful reply before the test kills and restarts the receiver.

For a direct process, run this in a shell and leave it open.

```sh
root=$(mktemp -d /tmp/receiver.XXXXXX)
export KITSHN_SOCKET_DIR="$root" KITSHN_DATA_DIR="$root/data"
printf 'Socket directory is %s\n' "$root"
node receiver.mjs --local
```

In a second shell, set `root` to the printed directory and send a sample envelope. Expect `{"total":7}`.

```sh
curl --unix-socket "$root/default.sock" http://localhost/calculate \
  -H 'Content-Type: application/json' \
  -d '{"actor":{"principalId":"ana","name":"Ana","kind":"identity","sets":[]},"cardId":"board","hook":"calculate","at":"2026-01-02T00:00:00.000Z","payload":{"quantities":[2,5]}}'
```

Stop with Ctrl+C. Restart in the same shell to reuse the database. Remove the temporary directory when finished. Local mode skips Access verification. Keep the directory private and use dummy data. The receiver refuses `--local` with `KITSHN_DEPLOYMENT` set.

## Verify persistence in Docker

With Node 24 and a running Docker engine that supports Compose `up --wait`, run this from the receiver directory.

```sh
node check-compose.mjs
```

Expect `managed passed`, `first passed` and `replay passed`. The check creates a disposable Compose project. It keeps the recipe’s data volume and puts the socket in private temporary storage. The containers have no network access.

First, the managed receiver must refuse a request without Access settings. The check then uses local mode to record a synthetic task, kills the container and creates a replacement. It verifies that only the original caller can read the task status, replay leaves one row and a changed payload is rejected. The check removes its project, image and volume on exit. It does not exercise a hosted Access login.

## Hook contract

Use POST with `application/json` and the default [Kitshn envelope](../../../docs/user/active-sites.md). The whole request must fit in 16 KiB. A sync hook returns the receiver JSON as text in `body`.

| Path | Mode | Envelope payload | Successful receiver response |
| --- | --- | --- | --- |
| `/calculate` | sync | `{"quantities":[2,5]}` with 1–50 integers from 0 through 1000 | `{"total":7}` |
| `/tasks` | queue | `{"title":"Review","reference":"…"}` with a nonblank title up to 200 UTF-16 code units | `{"recorded":true}` |
| `/status` | sync | `{"reference":"…"}` | `{"recorded":true}` or `{"recorded":false}` |

Generate a fresh reference with `crypto.randomUUID()` before each new submission. Keep it for readback. The receiver checks lowercase UUIDv4 syntax. Only the generator can ensure randomness. Tasks and status require a nonempty `actor.principalId`. Status checks the exact Site card, principal and reference. A negative answer can mean the request is still in transit. Keep checking the original request.

Kitshn adds a UUIDv4 `X-Kitshn-Delivery-Id` on queued attempts. Repeating that ID with the same Site, principal, reference and title succeeds. Changing any of those values returns 409. Reusing a reference under the same Site and principal with a different ID also returns 409. Invalid input returns 400. Storage failures return 503. There is no list or delete endpoint.

The database retains tasks indefinitely. Plan for disk usage. Losing the volume or restoring an older copy loses the corresponding replay protection. Extending the example with an external effect needs its own recovery protocol.

## Run behind Kitshn

- **Compose** builds this directory with Node 24. The named `tasks` volume holds `/data/tasks.sqlite`. The host's `KITSHN_SOCKET_DIR` mounts at `/sockets`. The service listens on `/sockets/default.sock` and publishes no TCP port. Use the default connection probe. Check the file locally with `KITSHN_SOCKET_DIR=/tmp/example docker compose config --quiet`.
- **Native service** requires Node 24 and both runtime modules already installed on the machine. Set an absolute `cwd` pointing to that directory and `command: ["node", "receiver.mjs"]`. The service recipe does not ship source. Kitshn supplies `KITSHN_DEFAULT_SOCKET` and `KITSHN_DATA_DIR`. Each deployment owns its own database.

Keep the target private. The [Access settings](../../../docs/user/app-identity.md) supply `KITSHN_ACCESS_TEAM_DOMAIN` and `KITSHN_ACCESS_AUDIENCES`. The receiver also requires `KITSHN_HOOK_CLIENT_ID`, the Access client ID of this target's hook service token. Kitshn sets it in every service while a Site hook may call the card, so the Compose file needs no line for it. Missing settings return 503. The first deploy of a new target comes before kitshn makes the token, so deploy the target again after the Site deploy. A running app picks up a new value only at its next deploy.

The receiver verifies the Access signature, issuer, audience, time window and service client ID. It also requires `X-Kitshn-Envelope: kitshn`, which only kitshn sets, so a Site with `envelope: "raw"` that shares the hook token cannot reach it. It caches signing keys for one minute. Invalid assertions return 403. The email header and the envelope cannot authenticate a service.

The hook token belongs to the target. It can be shared across sending Sites. The signed assertion authenticates the service only. The Site supplies the visitor context. Trust only controlled senders using Kitshn envelopes. A sender able to post arbitrary raw bodies with the same service identity could forge that context. Use harmless data and keep access to hook configuration restricted.
