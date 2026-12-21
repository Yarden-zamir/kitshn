# Turn on combined approvals

With combined approvals on, a share can need several approvals, a recent passkey check, or both. People can also approve from a device that they trust. This is off until an owner turns it on.

## Before you start

- Update kitshn and connect your machines, so that they run the current daemon.
- Resume kitshn if it is paused.
- Decide whether you may need an older release. After the first start, this kitshn cannot go back to a release from before combined approvals. You can still turn the feature off.

## Turn it on

1. Open **Settings → Combined approvals & trusted devices** on the map as an owner.
2. Fix anything that the section lists, then select **Check again**.
3. Select **Turn on…**, confirm, and use your passkey.
4. Wait about two minutes. Your machines switch to the new rules first. You can cancel until then.
5. Select **Reload** when the section says that it is on. Reload other open tabs too.

If a machine is offline, kitshn asks before it continues. That machine may keep its current rules until it reconnects.

If a check fails while you wait, kitshn stops the start and leaves everything as it was. The History names the reason.

To check it, share something with two approvals. The recipient's request should stay open until both people approve.

## Turn it off

Select **Turn off…** in the same section. It takes effect at once and also works while kitshn is paused. Shares that only combined approvals can enforce give no access until you turn it on again. The section shows how many there are. Other shares keep working.

## Use the CLI

An agent or script can read the status. `identity.set` needs a passkey, so a call from an agent asks an owner first.

```sh
kitshn op identity.status
kitshn op identity.set '{"enabled":true}'
kitshn op identity.set '{"enabled":false}'
```

Add `"acceptOffline":true` to start while machines are offline. After a start, read `identity.status` until `state` is `on`.
