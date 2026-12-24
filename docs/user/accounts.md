# Managed local accounts

A card on a machine with the `accounts` capability names local account slots (such as provider OAuth subscriptions) managed by an external plugin on that machine. Provider refresh tokens stay on the machine: they never reach the Worker, its database, History or an Ask.

## Configure account slots

Add the `accounts` capability to a card placed on a machine that runs its manager plugin (`external:<plugin>`), then configure its slots with `accounts.configure`:

```sh
kitshn op accounts.configure '{
  "cardId": "<cardId>",
  "accounts": {
    "slots": [
      { "id": "claude", "provider": "anthropic", "label": "Claude Max", "required": true },
      { "id": "codex", "provider": "openai", "label": "ChatGPT Pro", "staleAfterDays": 30 }
    ],
    "loginOp": "claude-accounts.login",
    "authOrigins": ["https://claude.ai", "https://auth.openai.com"]
  }
}'
```

- `loginOp` names the `<plugin>.<op>` Session op of the paired `external:<plugin>` capability on the same card. Leaving it out disables remote sign-in and logout.
- `authOrigins` lists the exact `https://` origins the map may open as clickable sign-in links during guided login. When the plugin manifest declares `authOrigins`, every configured origin must be a subset of the manifest list.

## Grant slot access

Grant a local machine subject or group access to one slot with a `use` Wire on the accounts card naming `ops: ["accounts.use.<slotId>"]`.

- `accounts.use.<slotId>` is a Wire-only op: it is never callable through `/op` or `/mcp`.
- The daemon projects `accounts.use.<slotId>` grants into `clientGrants` for the card's leased policy so local checks cost zero Worker requests and fail closed during Pause or lease expiry.
- Only machine-scoped place leaves (`<placeId>/<plugin>:<subject>`) and deterministic plugin group sets (`grp-*`) receive local `accounts.use.<slotId>` grants. Removing a leaf from a wired `grp-*` set puts that leaf in `excluded`, so the daemon refuses it locally without needing a Worker round trip.

## Guided login and logout

### Guided login (`accounts.login`)

`accounts.login` requires `control` on the card, a fresh passkey, and no active Pause. It returns a Session Pass bound to the caller's Session key thumbprint (`key`) and starts the configured `loginOp` on the machine.

The manager plugin speaks newline-delimited JSON on stream 0 (`stdout` to the browser, `stdin` from the browser):

- Machine to browser (`stdout`):
  - `{"kind":"device_code","verificationUrl":"https://...","userCode":"ABCD-1234","expiresAt":1700000000000}`
  - `{"kind":"pkce_redirect","authUrl":"https://...","hint":"optional note","expiresAt":1700000000000}`
  - `{"kind":"done"}`
  - `{"kind":"error","message":"reason"}`
- Browser to machine (`stdin`):
  - `{"kind":"callback","value":"http://localhost:.../callback?code=..."}`
  - `{"kind":"cancel"}`

The UI opens `verificationUrl` or `authUrl` only when it parses as `https:` with no credentials and matches an exact origin in `authOrigins`. Any other URL renders as a warning without a link.

### Logout (`accounts.logout`)

`accounts.logout` requires `control` on the card and refuses during Pause. It dispatches `<plugin>.logout` with `{ cardId, slotId }` to the card's manager plugin.

## Plugin socket contract (`plugins.sock`)

### Registering (`register`)

- The answer names every machine that this one reaches (`peers`). After a start of the daemon it waits up to 10 seconds for kitshn, so give it a longer timeout. An empty list means that there is none.
- If kitshn said nothing in that time, the answer is `ok: false` and the socket closes. Keep the last list and connect again.
- The socket is there only while the daemon takes connections. After a crash of the daemon an old file can stay, and it refuses each connection at once.
- `state-set` waits up to 10 seconds for kitshn too. If its answer got lost, a write with `expectedRev` fails, because kitshn may have it already: read the state again.

### Checking an attested caller (`check`)

A calling plugin requests an audience-bound attestation from the daemon with `{"type":"attest","subject":"...","group":"...","aud":"accounts:<cardId>"}`. The manager plugin verifies it locally against the daemon's lease:

```json
{"type":"check","id":"c1","cardId":"<cardId>","level":"use","op":"accounts.use.<slotId>","attest":"<token>"}
```

- The daemon verifies the attestation signature, requires `aud === "accounts:<cardId>"`, checks the leased `clientGrants` (respecting `paused`, `endsAt`, and group `excluded` lists), and answers without calling the Worker.
- Both `plugins.sock` `forward` and the Worker `/op`, `/mcp`, `/proxy/*` routes refuse any attestation carrying `aud`, so a manager plugin cannot replay a caller's attestation against kitshn.

### Reporting card issues (`card-issue`)

A plugin reports active issues for a card with its capability on `plugins.sock`:

```json
{
  "type": "card-issue",
  "id": "i1",
  "cardId": "<cardId>",
  "issues": [
    {"kind": "accounts.logged_out", "severity": "warning", "slotId": "codex", "since": 1700000000000}
  ]
}
```

- Allowed kinds are `accounts.logged_out`, `accounts.expiring`, `accounts.stale`, `accounts.error` (when the card holds `accounts`), and `<plugin>.<kind>` entries declared in the plugin's `register` manifest (`issues`).
- Send `"issues": []` to clear all issues reported by this plugin for the card. Closing the plugin socket clears its reported issues automatically.
- Transient warnings (`accounts.expiring`, `accounts.error` with severity `warning`) wait 15 minutes from daemon first-seen before showing or pushing. `accounts.logged_out` and `critical` issues show and push immediately.
- Viewers can ignore an issue kind globally (`<kind>`) or per card (`<kind>@<cardId>`) via `/api/notifications/mute`. Ignoring hides the issue from Health and push notifications without weakening enforcement.
