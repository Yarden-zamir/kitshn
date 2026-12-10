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

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: the importer (`packages/edge/src/v3/migrate/`), a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

- **K-1901** A notification has a source (for example `uptime`, `deploy` or `kitshn.ask`), a key that is unique within its source, an optional card, recipients, a level (info, warn, error), a priority (normal, high), a title of at most 100 characters, a text of at most 500, actions and a state. A source opens, changes and closes a notification through the same source and key, so a key that is still open makes no second notification. Any state other than "open" closes it. Known limit: so a source state that must stay open, such as "asked, waiting", needs a separate field. kitshn keeps notifications for 30 days, at most 500.
- **K-1905** The Notifications view lists the notifications of the last 30 days. The bell counts open notifications that are not info, muted or snoozed. An open info notification closes itself a day after it opened, so it needs no Dismiss. Ways out: "Dismiss" closes one, and the same source and card open a new one only for a new episode. "Snooze 1 h" hides one, and "Unsnooze" shows it. "Mute" hides one card and source for a time or until "Unmute". Mute, snooze and dismiss never answer a notification of a source with answers. A push without answers has "Dismiss" where Android has room for a button. Only an ask sends a push when it closes (K-1907), so when the Notifications view opens, it closes each push of its browser whose notification the list has closed, if the push showed before the list was read. Known limit: until then, a phone keeps the push of a closed notification, such as "X is down". Revisit if stale pushes confuse.
- **K-1906** A notification writes 1 row when it opens and 1 when it closes, and a mute or snooze 1 row. The reconcile after each change reads only the open notifications, from memory after the first read. The view reads at most 500 rows, only while it is open.
