# Publishing domains and Site storage

Open **Settings → Infrastructure**. From a blocked drop, choose **Review Site storage**. Keep that tab open while you work. **Keep draft** takes you back with the same files, Room, title and address. Reloading the page can lose local files.

An owner with permanent control of the top Room can make changes with a fresh passkey while Pause is off. Other Members can ask an owner to check storage or add a domain. No one needs to send credentials.

## Add a publishing domain

Choose an active zone in the same Cloudflare account. Kitshn checks the zone, DNS read access, Worker routes and custom domains. An overlapping zone, existing Worker route or custom domain blocks attachment. The map lists up to 50 visible active zones. A scope-limited token can hide others.

**Add** creates its Zone Card in Private. A Member needs Use on that Card to claim a new address. Adding a domain changes no DNS records. The map URL, passkeys, machine Session hosts and existing addresses stay where they are. A map without a primary zone still has no machine Session hosts or legacy pages and files hosts. Attaching a publishing domain does not move the map.

The installer owns installed zones. For a domain added here, move listed addresses and wait for outstanding routes to settle before detaching. Remove direct Wires and return the Zone Card to its original state. **Detach** removes only the unused Zone Card and publishing configuration.

## Repair storage

1. If Cloudflare asks you to enable R2, review billing and enable it there. Return to the map. It checks again when the window regains focus. If permissions are missing, expand **Review token permissions** and edit the existing token in Cloudflare.
2. Use only the dedicated `kitshn` bucket. If it is missing, create it in Infrastructure. Creating an empty bucket cannot restore previous files. Stop and check backups first if you expected data.
3. If the Worker lacks `BUCKET`, choose **Prepare binding repair**. Download the repair on a computer with Node 22 or newer and a local `CLOUDFLARE_API_TOKEN` with Workers Scripts Edit on that account. In the download directory run `node kitshn-storage.mjs` within five minutes. Keep the token out of command history. Avoid concurrent deployments.
4. Return to the map and choose **Test upload**. This writes, reads and removes one small object. **Return to draft** keeps the original selection. Review the Room and audience again before publishing.

The local repair stages a Cloudflare version with one binding change. It checks the code and other settings before directing traffic to that version. A split deployment, a different pending version or an unconfirmed comparison stops the repair. If a reply is lost, run the same unexpired file again. It checks for a matching version first. If the plan expires, check Infrastructure and review pending versions in Cloudflare before continuing. To recover independently, use **Cloudflare → Workers & Pages → kitshn → Deployments** and roll back to the version printed by the repair. Keep the bucket and its data.
