# The pillars of kitshn

kitshn puts your websites, apps and files online from your own Cloudflare account, and one map shows who can open each. Run applications, connect machines, share resources and automate work without assembling infrastructure yourself. Decide who can do what, understand the consequences of each change, and know what actually happened. Give people and agents access through the same permission model.

These are design requirements. Check the [task guides](../README.md) for current behavior and limits.

## 1. Own your infrastructure

A complete personal installation must fit the Cloudflare free plan, with half of each daily limit left on a busy day. Keep work and data where the owner chooses. Test cost, backup, restore and local operation on a representative installation. Keep the choice of providers in the [architecture](architecture.md).

## 2. Know who can do what

Cards, Rooms, Members and Wires explain permissions on the map. One policy decides access. Deny by default. Preserve non-escalation, lockout protection and Pause. Put every condition into the Wire, where people see it, never into a hidden rule. Warn about a risky share, and let the owner make it. No rule asks whether the caller is a person, an agent or a script. Explain the source, scope and lifetime of each grant. Test both the policy and its enforcement after a disconnect.

## 3. Authorize consequences

Show who gains access, what changes and what cannot be recovered. Bind consent to those effects. Recheck authority before acting. Match the proof to the risk and identity. Keep credentials with their authority where possible. Protect and expire explicit offline copies. Revocation cannot erase a secret already given to a process.

## 4. Tell the truth about state

Show feedback immediately. Distinguish requests, committed decisions and observed outcomes. Report failure and uncertainty separately. Recover after interruption without repeating irreversible work. Offer Undo only for reversible changes. Explain when recovery requires another action or when loss is permanent.

## 5. Make ordinary tasks ordinary

Provide equivalent workflows for people and agents: what works over MCP also works in the CLI. kitshn does not watch or manage agents. Show names in full words, and never make a person type an ID. A recipe holds only what a person can write. Choose safe defaults, and set a limit only for a real cause that its text names. Use the map to explain relationships. Give decisions, progress and recovery a clear place of their own.

## 6. Stay quiet and readable

Interrupt a person only for a decision or a failure. An update, a background task or another agent must not restart their work. Show the few facts that matter at a readable size, as names, icons and links. Fold the rest.

## Design test

Which ordinary task gets easier? Exercise it from start to finish, including refusal, interruption and recovery. Check that it needs no extra infrastructure or copied credential.

- Let an agent publish a page: one approval, one address.
- Decide on a request from a phone notification, on one screen.
- Release a new version while people and machines work, without interrupting them.
- Reach a daily limit of the free plan and keep public pages up.
- Deploy an application from GitHub with a recipe, workflow and short-lived identity.
- Share a local server, stop it and reconnect.
- Expose a game server to selected people and withdraw access.
- Share a file, replace its contents at the same address and revoke the share.
- Automate a task and trace its result back to the trigger and authority.
