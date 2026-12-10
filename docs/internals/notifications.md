# Notifications

This file holds the rules of notifications and Web Push (K-19xx).

- **K-1904** The kernel keeps the notification sources. It pushes each new Ask to the devices of its approvers, a failed job, and a machine that stays offline (K-1910), to the people who see that event in the bell and did not mute or snooze its kind.
- **K-1907** Web Push, because it needs no third party, costs nothing, and works on Android once the map is installed. Rules:
  - The Durable Object makes the VAPID key on first use and keeps it in `meta` under `push_vapid_jwk`. The in-place import keeps the key of kitshn 2, so old subscriptions stay.
  - One person has at most 20 push devices.
  - A device that the push service no longer takes goes. Any other failure keeps it.
  - The pushes share the subrequests of the alarm run with the reconciler (K-406).
  - A lock screen shows the title of a push to anyone near the phone, so a push names a card, an Action or a Job, never a key. The expiry push of a key goes to the people who may list the keys of the card or read that key and who did not mute Jobs, and its title names the card only (`A key on <card> expires soon`); its tag holds the key, so the next stage of the same key replaces it.
- **K-1908** App events. When a Compose job carries a notify token, each service of the app gets `KITSHN_NOTIFY_URL` and the token. The token reaches the services through the environment of `docker compose up`, so it stays in no file that the daemon writes. Known limit: the v3 Worker sends no notify token and serves no `/notify` route. Revisit when apps send their own events again.
- **K-1910** A machine pushes "offline" only when it stays offline for 15 minutes, so a daemon that restarts or connects again pushes nothing.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

