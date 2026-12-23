# Publishing domains and Site storage

Open **Settings → Infrastructure**. From a blocked drop, choose **Review Site storage**. Keep that tab open while you work. **Keep draft** takes you back with the same files, Room, title and address. Reloading the page can lose local files.

An owner with permanent control of the top Room can make changes with a fresh passkey while Pause is off. Other Members can ask an owner to check storage or add a domain. No one needs to send credentials.

## Add a publishing domain

Choose **Check** beside an active zone in the same Cloudflare account. This read needs no change approval. Kitshn checks the zone, DNS read access, Worker routes and custom domains. An overlapping zone, existing Worker route or custom domain blocks attachment. The map lists up to 50 visible active zones. A scope-limited token can hide others.

**Add** creates its Zone Card in Private. A Member needs Use on that Card to claim a new address. Adding a domain changes no DNS records. The map URL, passkeys, machine Session hosts and existing addresses stay where they are. A map without a primary zone still has no machine Session hosts or legacy pages and files hosts. Attaching a publishing domain does not move the map.

The installer owns installed zones. For a domain added here, move listed addresses and wait for outstanding routes to settle before detaching. Remove direct Wires and return the Zone Card to its original state. **Detach** removes only the unused Zone Card and publishing configuration.

## Repair storage

1. If Cloudflare asks you to enable R2, review billing and enable it there. Return to the map. It checks again when the window regains focus. If permissions are missing, expand **Review token permissions** and edit the existing token in Cloudflare.
2. Use only the dedicated `kitshn` bucket. If it is missing, create it in Infrastructure. Creating an empty bucket cannot restore previous files. Stop and check backups first if you expected data.
3. If the Worker lacks `BUCKET`, save the version shown for rollback. Stop if a deployment is in progress or Cloudflare shows a different version. Ask whoever manages deployments to resolve any pending upload or split deployment first.
4. Choose **Open Worker bindings**. In Cloudflare, go to **Workers & Pages → kitshn → Bindings → Add binding → R2 bucket**. Set the variable name to `BUCKET`, select the `kitshn` bucket and deploy only this change. Use your Cloudflare account. The map never needs a deployment credential for this step.
5. Return to the map and choose **Test upload**. This writes, reads and removes one small object. **Return to draft** keeps the original selection. Review the Room and audience again before publishing.

If the result is unclear, choose **Check again** before repeating a change. If the map stops working, open **Workers & Pages → kitshn → Deployments** in Cloudflare. From the saved version’s menu choose **Rollback**. Keep the bucket and its data. [Cloudflare’s rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#limits) apply.

## Keep a copy of kitshn

kitshn keeps copies of itself in the bucket for 30 days: one a day if something changed, and one before an update changes its data. A copy holds people, Rooms, access, cards, settings and encrypted secrets. It holds no files of pages, no data of apps, no logins and no open requests. Text that you wrote yourself stands in it as you wrote it: notes, addresses, commands and plain values. So keep each key in a secret.

Keep one outside of Cloudflare too. As an owner, open **Settings → Copies**:

- **Download** saves the last copy. **Older copies** has the others, and **Make a copy now** makes a new one.
- **Show** gives the recovery key. The secrets in a copy open only with it. Keep it in your password manager, never next to the copy.

Each download and each look at the key asks for your passkey, and every owner gets a message about it.

The section also says when a copy did not work and what to do. After more than two days without a working one, Health says so too.

You can do the same in a terminal. Sign in with `kitshn login`, then run:

```sh
kitshn export > kitshn.json
```

Each export asks for your passkey in the browser. Approve it only if you started it yourself. The recovery key is `KITSHN_STORES_KEY`:

```sh
kitshn login --passkey
kitshn op copies.recovery_key '{}' --passkey
```

The terminal gives the key only while [combined approvals](combined-approvals.md) are off.

The installer cannot bring a copy back yet. [#759](https://github.com/Yarden-zamir/kitshn/issues/759) tracks that step.

## Recover a single-file Site

After the first verified upload to a new file Card, the active file needs both its R2 object and the matching publication record in the Durable Object. A copy of kitshn includes that record, but not the file itself. It leaves out an upload that was still being verified.

Avoid rolling back past this feature. An older Worker cannot see these files. Deleting or replacing one through that Worker can leave the previous version visible when you upgrade again. If a rollback already happened, pause file changes, reconcile the intended version and its access on a compatible Worker, then check each affected address and compare its bytes with the original.
