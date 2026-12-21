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
5. Select **Reload** when the section says that it is on. Reload other open tabs too. A tab that kitshn no longer accepts shows a banner with **Reload**, so you can finish what you are writing first.

If a machine is offline when you start, kitshn asks before it continues. That machine may keep its current rules until it reconnects. A machine that goes offline while you wait does not stop the start, because its old rules end within the two minutes. A machine that connects with an older daemon gets no rules until you update it.

If a check fails while you wait, kitshn stops the start and leaves everything as it was. The History names the reason.

To check it, share something with two approvals. The recipient's request should stay open until both people approve.

## Turn it off

Select **Turn off…** in the same section. It takes effect at once and also works while kitshn is paused. Shares that only combined approvals can enforce give no access until you turn it on again. The section shows how many there are. Other shares keep working.

## Use the CLI

Reading the status needs view access to the whole kitshn, and changing it needs control. Turning it on also needs a person: an agent can do it only through a share that asks for approval. The request shows the approver that the first start is one-way and which machines are offline. An agent with full control can turn it off without asking.

```sh
kitshn op identity.status
kitshn op identity.set '{"enabled":true}'
kitshn op identity.set '{"enabled":false}'
```

To start while machines are offline, name each one: `"acceptOffline":["<machine card id>"]`. `identity.status` lists them. A machine that drops later needs its own consent. After a start, read `identity.status` until `state` is `on`.
