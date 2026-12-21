# Notifications

This file holds the rules of notifications and Web Push (K-19xx).

- **K-1904** The kernel keeps the notification sources. It pushes each new Ask to the devices of its approvers, a failed job, a machine that stays offline (K-1910), and a newly active plugin-reported card issue (`card-issue` / `card-issue-sync`, after any transient debounce) to the people who see that event in the bell or card and did not mute or snooze its kind (globally or per card in `notify_mutes`).
- **identity/request-prompts** A lock screen can be visible to anyone. A combined request sends only a generic message and a link that requires authentication. The kernel checks current eligibility before claiming each delivery. An uncertain send stays in the inbox without a second push. Connected clients refresh after a decision. A delivered system notification can remain visible until opened. See the [delivery tests](../../packages/edge/test/v3-request-notifications.test.ts).
- **K-1907** Web Push, because it needs no third party, costs nothing, and works on Android once the map is installed. Rules:
  - The Durable Object makes the VAPID key on first use and keeps it in `meta` under `push_vapid_jwk`. The in-place import keeps the key of kitshn 2, so old subscriptions stay.
  - One person has at most 20 push devices.
  - A device that the push service no longer takes goes. Any other failure keeps it.
  - The pushes share the subrequests of the alarm run with the reconciler (K-406).
  - A lock screen shows the title of a push to anyone near the phone, so a push names a card, an Action or a Job, never a key. The expiry push of a key goes to the people who may list the keys of the card or read that key and who did not mute Jobs, and its title names the card only (`A key on <card> expires soon`); its tag holds the key, so the next stage of the same key replaces it.
- **K-1908** App events. When a Compose job carries a notify token, each service of the app gets `KITSHN_NOTIFY_URL` and the token. The token reaches the services through the environment of `docker compose up`, so it stays in no file that the daemon writes. Known limit: the v3 Worker sends no notify token and serves no `/notify` route. Revisit when apps send their own events again.
- **K-1910** A machine pushes "offline" only when it stays offline for 15 minutes, so a daemon that restarts or connects again pushes nothing.
