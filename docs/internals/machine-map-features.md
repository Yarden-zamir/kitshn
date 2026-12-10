# Devices, links and features from the machine map

kitshn replaced the machine map portal of the T3 Code fork. This file holds the rules for device invites, links between machines and the hosts that the portal held (K-16xx).

## Devices

- **K-1601** Phone and desktop app invites. An invite is a link `https://<KITSHN_HOST>/join/device#code=<code>` with a one-time code of 128 bits that expires after 15 minutes. Like join codes (K-602), it has no attempt limit. The op `device.invite` makes it and needs `control` on the top Room `kitshn`, as `member.set`. The invite names a Member set: the set that the inviter names, else the one set that holds the inviter. The answer of `POST /join/device` names that set as `actor: { id, name }`.
  - The code stays in the URL fragment, so it never reaches a server log. The page reads it in the browser and shows the link, the code and a QR code of the link. It names no app.
  - Only `/join` is public in Access, so the page is its own Vite build with base `/join/` (`packages/ui/vite.join.config.ts`). It never loads the map files below `/assets/`, which need a login.
  - kitshn keeps only the SHA-256 hash of the code, in `plugin_kv` (`device-invites`), with no schema change.
  - The app sends `POST /join/device` once. kitshn deletes the invite before it calls Cloudflare, makes a `kitshn device <name>` service token, and puts its `token` leaf in the set in one change. The Wires of the set reach the device, and the reconciler names the token in Access policies (K-402). kitshn stores the client id and the token id, never the secret. A failed Cloudflare call puts the code back.
  - kitshn makes the token at the exchange, not at the invite, so an invite that nobody uses leaves no token behind. The set of the invite places the device, so the owner does not wait for the app.
  - A used or unknown code gets 404, also when the first answer got lost, so the app asks for a new invite and never retries. An expired code gets 410. During the pause, the exchange gets 423 and the code stays valid. A set that went away gets 410.
  - `device.revoke` removes a `token` leaf, its set edges and its Wires, and deletes the service token that an invite made. An undo brings the Member back without that token id, so Access policies never name a deleted token. A rename keeps the token id and the invite mark.
  - `GET /device/machines` takes a service token only. It lists each placed card with an address that the token reaches at `view` or more through Access (no `ops`, no `asks`), with its sorted `capabilities` and with `online` from the machine's open socket. kitshn knows no T3 kind (K-005), so the client picks its own cards (e.g. `external:t3`). The path needs the `/device` Access application that lets any service token in. Without it (`ACCESS_DEVICE_AUD` unset), `device.invite` and `POST /join/device` refuse with "Run the bootstrap again", so no app gets a token that cannot read its list.
- **K-1617** A phone or desktop app uses its own device token, never the machine token. It gets the token through an invite (K-1601) and its cards from `GET /device/machines`: every placed card with an address that the token reaches at `view` or more through Access.

## Links between machines

- **K-1609** The link, on the direct path between machines. The daemon serves a link proxy on `link.sock` (or a named pipe on Windows, K-621). A local plugin such as T3 reaches a card on another machine through it, and holds no credential. Rules:
  - A request to `/<cardId>/<path>` goes to the address of that card, only for a card in the reach list that the Worker pushed. HTTP streams both ways, and a WebSocket upgrade becomes a byte tunnel.
  - The proxy adds the Access service token of its own machine, so the other machine always sees the machine, never a person or an old session.
  - The proxy sends the machine's credentials to the address, so the daemon refuses an address that is no bare hostname.
  - `/<placeId>/session?pass=<id>` goes to the session host of that place (K-637), so a caller with no credential of its own opens its Sessions through its daemon. The Pass still decides (K-1779).
- **K-1610** The link proxy reports each forwarded call with an audit name and the status of its answer, never its body. The plugin names the call in a request header, which the proxy reads and never passes on. A name is one word of at most 100 characters. A call without a valid name still gets an event, named by its method and path, so leaving out the header never hides a call.
- **K-1623** A host can carry Access applications that kitshn did not make, such as the path applications of the machine map portal. The reconciler reads the Access applications of the account at most every 10 minutes. In each tunnel, the paths of such applications come before their host, each with the check of its own application, or with no check for a Bypass application. A kept path rule keeps the AUD of its own application. Without that list, the reconciler leaves every tunnel as it is and tries again after 1 minute.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

