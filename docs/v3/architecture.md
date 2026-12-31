# kitshn v3 architecture

The control plane decides who can act. Targets apply changes. Clients show what the targets report.

For a lost reply, first identify the record that can answer the question.

| Question | Evidence |
| --- | --- |
| What did the approver allow? | The [Ask](#23-requests--approvals-asks) records the effects and the answer. |
| Did the map change? | A [command receipt](#11-kernel-responsibilities) and History identify the change. |
| Did a target apply the change? | A [projection](#5-data-model-and-projections) needs evidence for the same target and revision. |
| Did work finish? | Check the [execution](#4-logs-backups-and-jobs) or [Site release](#41-site-releases). |

## 1. System topology & runtimes

The [Worker](../../packages/edge/src/v3/worker.ts) checks the host, origin and proof at the network boundary. One [Durable Object](../../packages/edge/src/v3/kernel/do.ts) owns policy and commands in SQLite. Each edge Active Site has its own database. R2 holds objects such as files and release artifacts. A [Bun daemon](../../packages/daemon/src/v3/daemon.ts) owns work on each machine.

### 1.1 Kernel responsibilities

The [operation engine](../../packages/edge/src/v3/kernel/op.ts) decodes the call, applies Pause and checks the caller against the current graph. It can refuse, request proof, open an Ask or act.

For tracked writes, the [command handler](../../packages/edge/src/v3/kernel/commands.ts) scopes the request ID to the caller and context. It rejects reuse with different input. A local graph change, its Undo patch, approval consumption and safe result share a transaction. External dispatch first records `unknown`. Handler acceptance means `committed`. The target still owes a result.

After a lost reply, the original signed-in caller can check `command.status` with the request ID. [Clients](../../packages/core/src/commands.ts) recover a confirmed, replayable result. An `ask` outcome identifies the original Ask. Read its decision before acting. Inspect the target if the receipt is absent, private or inconclusive. Receipts qualify for cleanup after seven days. Delivery leases and Site releases have their own recovery paths.

### 1.2 Providers and workload drivers

Only a trusted [platform provider](../../packages/edge/src/v3/plugins/contract.ts) can verify identity. The [registry](../../packages/edge/src/v3/plugins/registry.ts) separates those providers from operation groups and workload adapters. The [driver contract](../../packages/core/src/drivers.ts) selects adapters by workload and placement and declares log access. A Card's appearance has no authority over dispatch.

### 1.3 Built-in and external integrations

Built-in machine operations have [contracts](../../packages/edge/src/v3/plugins/machine-contracts.ts) that the Worker checks against daemon reports. An external integration supplies a [manifest](../../packages/core/src/integrations.ts) at runtime. Its namespace and `external:<plugin>` capability limit its reach. A label or glyph changes presentation only.

A machine can sign a short-lived [attestation](../../packages/core/src/attest.ts) for an integration identity. The kernel evaluates that identity's Wires. An attestation grants no Access service token.

T3 can supply a public thread title in `labels.displayName`. The title appears with the integration and machine in the Member directory, approvals and History. Omit private or provisional titles. Send the title event time in `labels.displayNameAt` as epoch milliseconds in a string. Without a timestamp, a title can only fill an empty label. Only a later title event can replace a label. The machine, plugin and subject still identify the caller. A title refresh preserves approvals and group membership. An owner’s explicit Member name takes precedence.

For T3, an allowed machine or device visitor can carry `visitor.displayName`. A peer may include `machineName` for the local machine or a remote machine the caller can view. These labels are optional. Keep using the verified external ID and machine ID for identity.

### 1.4 The local plugin socket

The [socket server](../../packages/daemon/src/v3/socket.ts) validates [messages](../../packages/daemon/src/v3/protocol.ts), routes calls and limits visitor checks and grant updates to the integration's Cards. The daemon uses its current policy snapshot for local checks. The integration can declare a [recipe schema](../../packages/core/src/json-schema.ts).

A plugin connects like this:

- The answer to `register` names every machine that this one reaches (`peers`). After a start of the daemon it waits up to 10 seconds for kitshn, so give it a longer timeout. An empty list means that there is none.
- If kitshn said nothing in that time, the answer is `ok: false` and the socket closes. Keep the last list and connect again.
- The socket is there only while the daemon takes connections. After a crash of the daemon an old file can stay, and it refuses each connection at once.
- `state-set` waits up to 10 seconds for kitshn too. If its answer got lost, a write with `expectedRev` fails, because kitshn may have it already: read the state again.
- Every machine gets a `shared` state, but only a machine that runs a Card with the capability of the plugin writes it. The refusal names the missing capability. The state that a plugin keeps for its own machine needs no Card ([tests](../../packages/edge/test/v3-e2e.test.ts)).

A plugin reports the problems of a Card that holds its capability, and Health and the notifications show them:

```json
{
  "type": "card-issue",
  "id": "i1",
  "cardId": "<cardId>",
  "issues": [{ "kind": "backup.no_space", "severity": "warning", "since": 1700000000000 }]
}
```

- Each kind is `<plugin>.<kind>` and stands in `issues` of the plugin's `register`. `slotId` tells several problems of one kind apart.
- `advice` says what somebody can do: `{ "steps": ["…"], "command": "…" }`. It takes 1 to 3 steps of up to 160 characters, and at most one command, on one line, of up to 200 ordinary letters and signs. The note behind the "!" shows it with the name of the plugin, and never as advice of kitshn. kitshn runs the command nowhere. Only whoever controls the Card gets the advice, and everybody else who sees the Card gets the problem alone. Advice that breaks a limit goes, and the problem stays. The advice of one Card takes at most 2 KB, that of the worst problems first.
- `"issues": []` clears the reports of this plugin for the Card. So does the end of its connection.

[Socket permissions](../internals/providers.md) define a local trust boundary. Other processes under the same OS account can connect. A caller that receives a value must also respect its [key metadata](../../packages/core/src/key-meta.ts).

### 1.5 Active Sites

The [router](../../packages/edge/src/v3/shared/site-router.ts) and [data layer](../../packages/edge/src/v3/shared/site-data.ts) serve `/_kitshn/*`. The [edge](../../packages/edge/src/v3/site/do.ts), [machine](../../packages/daemon/src/v3/plugins/site-active.ts) and [local trial](../../packages/kitshn/src/v3/active-try.ts) supply identity, storage and external services. They share [permission scenarios](../../packages/edge/test/site-conformance.ts). Local trials use an explicit test identity. See the [runtime limits](../user/active-sites.md#limits).

The edge Site saves a submission with the new row or the finished upload and schedules delivery. Its [outbox](../../packages/edge/src/v3/site/submissions.ts) keeps the event ID across retries until the kernel acknowledges it. A machine Site keeps the same outbox in `site.db` and sends each event with `events.publish`.

A machine holds no key of a hook and no right of a visitor. So it [passes the calls](../../packages/daemon/src/v3/site-calls.ts) for hooks, op buttons and notifications to the Worker with its own service token and the visitor's login. The Worker checks that this machine runs the Site and that the login is for the address of the Site. Then it runs the same router over the same `SiteDO`, which also queues the calls and runs the crons. [One browser test](../../packages/edge/src/v3/site-page.fixture.ts) opens the same page at both places.

### 1.6 Events, subscriptions and deliveries

A [subscription](../../packages/edge/src/v3/kernel/pubsub.ts) selects facts about a Card or Room. A delivery pairs an event with a subscription version and execution target. `subscriptions.replace` checks the expected versions and the complete recipe scope before one transaction. An edit fences old work. A retry cannot switch to a new handler or Git revision.

The Worker checks the subscriber's authority without interactive proof. An edge operation stays in the Worker. A [machine handler](../../packages/daemon/src/v3/deliveries.ts) needs a current lease to obtain credentials. The owner, attempt and deadline fence late reports. [Event decisions](../internals/events.md) cover offline triggers, retries and cancellation.

## 2. Trust, identity, Wires, and the one rule

### 2.1 Four nouns

A [Card](../../packages/core/src/model.ts) represents a resource in a Room. A Wire grants a Member access to a Card or Room. The graph expands Member sets and inherited Wires. Even Private inherits the top Room. A move into Private removes direct Card Wires.

For `organize.createRoomAndMove`, the [planner](../../packages/core/src/organize.ts) checks the original graph. A proposed Wire cannot authorize the move. The [writer](../../packages/edge/src/v3/kernel/organize.ts) creates the Room, moves the Cards, promotes selected Wires and removes emptied Folders as one change. One Undo covers that change.

### 2.2 The one rule, Access boundary, and passkey routing

[Effective audience](../../packages/core/src/audience.ts) explains each grant's source, level, operation scope, conditions and lifetime. The [rule](../../packages/core/src/rule.ts) checks every requirement. Delegation cannot exceed the grantor's authority. The [lockout guard](../../packages/core/src/k105.ts) preserves a person with permanent full control of the top Room.

[Cloudflare Access](../internals/access.md) authenticates people and service tokens. The Worker verifies the audience for the requested host and route. A kernel operation that needs fresh passkey proof uses `/op/passkey/*`. A Site login cannot supply that proof. Anonymous calls to `/public/op/*` act as `everyone` even with a cookie.

The [compiler](../../packages/core/src/compile.ts) projects eligible grants into Access and machine policy. The kernel enforces operation scopes and approval conditions. [Pause](../internals/history-and-pause.md#the-pause) blocks new work while it permits reads and specific access reductions. Lockdown also restricts public exposure.

#### External app connections

An app can connect to kitshn itself with OAuth. It then is a Member with ordinary Wires, and `/oauth/mcp` runs its calls through `runOp` ([decisions](../internals/agent-rights.md#connected-apps), [guide](../user/connected-apps.md)). The rest of this section is about an app that connects to a plugin behind a Card, such as an agent surface on a machine. Both use the same parts of the consent page.

A registered plugin can submit a [proposal](../../packages/edge/src/v3/kernel/client-grants.ts) for a visitor of its own Card. The plugin keeps OAuth credentials, client registration and the browser continuation. The Worker validates the return host against that plugin's accepted tunnel and returns only the connection ID. The plugin rechecks the original browser and reads the decision before it completes OAuth.

The person confirms a mode, a lifetime and explicit target Cards. The kernel checks `client.grant` on each target. Confirmation must match the previewed Cards, mode, duration and approval route. An Ask routes to a common approver. Direct consent or the final answer creates one connection Member and all scoped Wires in a single transaction. A connection Member has a separate identity under the entry machine. It cannot sign in through Access or a normal plugin attestation. Editing or deleting a consent Wire on the map retires that destination. Deleting the connection Member retires every destination. When the last Wire goes, also because its time is over, the Member goes in the same change. These changes require fresh consent to restore access, so Undo is unavailable.

The entry receives the selected destinations through its policy lease. Each destination receives its own grant. Each application checks that grant, the authenticated source machine and the existing link limits. A client operation cannot grant machine access. Token renewal never extends a Wire. Changes to the grantor's own Wires leave prior grants intact.

| State | Confirm or answer | Cancel or withdraw | Retry or interruption |
| --- | --- | --- | --- |
| Proposed | Check every Card and grant directly or queue one Ask | Deny without a Member | Resume the same proposal before expiry |
| Waiting | Recheck the request and all grants at approval | Close the Ask | Read the existing decision |
| Approved | Reject duplicate consent | Remove one or all original grants | Resume OAuth within its own window |
| Denied, expired or revoked | Require a new request | Leave access closed | Never create a second grant |
| Paused | Refuse new work | Allow reductions | Recheck after Resume |

### 2.3 Requests & Approvals (`Asks`)

The [kernel](../../packages/edge/src/v3/kernel/asks.ts) computes redacted effects. It binds the decision to the caller, input, requirements, material state and approver choices. A caller's intent provides context only. The kernel checks both parties again before it spends consent. A material change ends the request: its page offers no answer, and [the same call makes a new one](../internals/agent-rights.md#consent-and-revocation).

A request shows every input of its call. Each operation gives each input a place in `shows`, next to its `ask` text: the first screen (`decides`), Details (`details`) or neither, with the reason (`leftOut`). The [places](../../packages/core/src/ask-inputs.ts) turn a value into words, quote the text of the caller and hide the values of free names. The page states what the call will do, not what the caller wrote. So an input that is left out also has words: what stays or what kitshn chooses, from the function that the call itself uses. An operation does not compile without a place for each input. [One test](../../packages/edge/src/v3/kernel/ask-shows.test.ts) walks all of them and lists each optional input that says nothing when it is left out, with the reason. See [approval/inputs](../internals/agent-rights.md#consent-and-revocation) for what this binds.

A connection Ask expires with the ten-minute proposal. Other Asks expire after 24 hours. The [store](../../packages/edge/src/v3/db/store.ts) reuses a matching pending Ask before it applies the limit of ten per caller. Whoever did not sign in cannot ask. The Ask ID alone grants nothing.

Anonymous requests, Room organization, Site releases and [new Wires that require the approver’s authority](../internals/agent-rights.md#consent-and-revocation) allow one use only. Other approvals can create timed or permanent Wires. A one-time answer can still authorize a lasting change, such as a first deploy that grants the repo control. The original approver can [revoke unchanged grants together](../internals/agent-rights.md#consent-and-revocation).

Normally the caller repeats the approved request. The approval of a share [makes the Wires itself](../internals/agent-rights.md#consent-and-revocation). For an [eligible detached Job](../internals/agent-rights.md#calls-and-approvals), approval starts the work. If the start remains unconfirmed, check Jobs before another attempt.

### 2.4 Preview gating & secrets

[GitHub OIDC](../../packages/edge/src/v3/plugins/github.ts) identifies the repository. The event and trusted ref determine production authority. Preview control stays on the corresponding preview. [Store policy](../../packages/edge/src/v3/plugins/stores.ts) checks each key and preview permission separately.

The Worker seals secrets at rest. Delivery paths carry secret markers with the values so consumers can [mask output](../internals/logs-and-backups.md#secret-masking). Docker logs can still contain application secrets. An [offline vault](../internals/agent-rights.md) requires explicit consent, encryption and a bounded lifetime. Revocation cannot erase a value from a process that already received it.

### 2.5 Card capabilities

[Capability rules](../../packages/core/src/capability-rules.ts) define prerequisites, conflicts, writers, synchronization and Undo. The Card panel uses those rules to offer edits. The kernel validates each write independently. See [Cards](../user/cards.md).

### 2.6 Places and ingress

`place-edge` represents Cloudflare. Use [machinePlace](../../packages/core/src/model.ts) to identify a machine. [Placement](../../packages/edge/src/v3/kernel/placement.ts) matches a request against eligible machines. A change of place alone transfers no data. Active Sites stay on their current place.

Machines use a tunnel. The [daemon](../../packages/daemon/src/v3/policy.ts) enforces timed permission changes locally. After at most two minutes without fresh policy, protected connections close. Local workloads and detached Jobs can continue.

## 3. Two paths to a machine: direct and relay

The daemon proves its machine key on [the control connection](../../packages/edge/src/v3/kernel/connect.ts). The [link proxy](../../packages/daemon/src/v3/link.ts) reaches allowed destinations directly with the machine's identity. Session clients can connect directly or use the Worker's browser or deploy relay. A client that shares a network with the machine goes [straight to it](../internals/machines.md) (`machines/local-network`).

A [Pass](../../packages/edge/src/v3/kernel/passes.ts) binds a Session to a caller, Job, machine and client key. The [daemon](../../packages/daemon/src/v3/sessions.ts) checks proof of possession and redeems the Pass against current authority. Bundle bytes and interactive output travel over the Session. The control database stores no machine artifact.

## 4. Logs, Backups, and Jobs

A [Job](../../packages/core/src/jobs.ts) represents observable work. An execution describes an attempt, its cause, target and outcome. A stop request still needs confirmation. A lost dispatch reply leaves work unconfirmed. The [daemon](../../packages/daemon/src/v3/jobs.ts) retains terminal reports until the Worker acknowledges persistence.

[Log viewers](../../packages/ui/src/rooms/logs.ts) use the driver's transport. Machine output stays on the machine. A [restore](../../packages/daemon/src/v3/backup.ts) is a separate operation. Undo only restores eligible authoritative rows. Once the kernel [claims a Site purge](../../packages/edge/src/v3/kernel/site-retention.ts), Undo stays blocked even if deletion fails halfway.

### 4.1 Site releases

The [CLI](../../packages/kitshn/src/v3/cli.ts) submits file hashes and managed configuration to [release.deploy](../../packages/edge/src/v3/kernel/release.ts). The plan binds the destination, previous revision, authority and exact predecessor. Omitted Active Site configuration survives.

The [page of a release](../../packages/edge/src/v3/plugins/release-shows.ts) says what differs from the app now: features, addresses, headers and files. The live release keeps its file list for this, and an older one drops it. When kitshn does not know the files from before, as for an imported app, the page gives their number and says that it cannot compare. The features and the Actions go through [one comparison](../../packages/edge/src/v3/plugins/entry-shows.ts), also for `site.configure`, `actions.configure` and every deploy. It compares what kitshn would store with what it stores now, with the defaults filled in, so an entry that only spells out a default is no change. What stays is one line in Details. [One test](../../packages/edge/src/v3/plugins/release-shows.test.ts) changes each field of a manifest and fails when the page stays the same.

The edge stages immutable R2 objects. A [machine](../../packages/daemon/src/v3/plugins/site.ts) verifies a bundle before it switches revisions. Activation and [route confirmation](../../packages/edge/src/v3/kernel/release-store.ts) are separate. Only fresh evidence for the current revision and Access plan permits retirement.

After interruption, reuse the same request ID and manifest. Resume routing or cleanup with `release.activate` for that Card and revision. Unconfirmed routing keeps the old workload. Failed cleanup leaves the Site active. See [move constraints and permanent losses](../internals/deploys.md#site-moves-and-recovery).

## 5. Data model and projections

The [schema](../../packages/edge/src/v3/db/schema.ts) defines authoritative rows. The [graph loader](../../packages/edge/src/v3/kernel/graph.ts) reuses a snapshot only while its SQLite revision matches. Each call still checks time and proof.

A [change patch](../../packages/edge/src/v3/kernel/projections.ts) narrows which targets need updates. Unknown impact triggers a full check. The [reconciler](../../packages/edge/src/v3/reconcile/engine.ts) reports held routes separately. [Capability synchronization](../../packages/edge/src/v3/kernel/capability-sync.ts) matches the target, generation and desired version. A socket write proves dispatch only.

The [event engine](../internals/events.md) stops new leases at 50,000 row writes per UTC day, including indexes, or at 500,000 once an owner says that the account has the paid plan. Completions and cleanup can take the count higher. The alarm wakes deferred work at the next UTC reset. Include receipts, alarms, Site storage and reads when [checking the free plan](../internals/bootstrap-and-budget.md#free-plan-budget).

## 6. Typed `OpRegistry` & React 19 UI architecture

### 6.1 End-to-end typed operations (Worker, UI, CLI, MCP)

[Built-in schemas](../../packages/core/src/ops.ts) feed the [generator](../../packages/edge/scripts/generate-contracts.ts), [client types](../../packages/core/src/builtin-client.ts) and [operation reference](../reference/operations.md). The CLI composes workflows. [MCP](../../packages/edge/src/v3/kernel/mcp.ts) exposes tools. Both use the same authority as the UI. Dynamic integrations require runtime validation.

### 6.2 React 19 + Vite frontend

The [app](../../packages/ui/src/app/App.tsx) owns gestures, navigation and previews. The URL preserves the view, for example `#activity/<cardId>`. The map stays mounted and inert behind other views. Below 65% zoom by default, desktop cards show lines in place of small text. Hover, focus or zoom in to read a name. Phone layouts keep labels.

Map shows resources and access. Inbox collects decisions. Activity says who did what, one sentence per entry. Its Deploys filter starts with the apps that are live and separates the reported release from deploy attempts. The card holds the recovery actions. Health sorts problems by their effect on people. The reconciler states that effect for each failed Cloudflare object, and `diagnostics.read` carries it, so a client never derives it from an error text. The views identify people with full control. A restricted graph can hide some of them. Each action still passes the kernel gate.

The full map includes an index of recipe cards for viewers with unrestricted control. The UI skips environment checks that have no stored recipe. Other viewers keep the per-card permission checks.

[Live refreshes](../../packages/ui/src/panels/load.tsx) group view updates over 250 ms. A pending read can delay a queued refresh by up to ten seconds. Inbox updates, access changes and manual reloads bypass the delay. A failed or lost deploy leaves the last reported release in Live now. Activity reads the output of at most five failed commands, and only where the viewer needs no passkey or approval. Health skips [History counts](../internals/history-and-pause.md#history-and-undo).

The Inbox, the standalone [approval page](../../packages/ui/src/ask/RequestInbox.tsx), a pending move on the map and the desktop tray share [one decision screen](../../packages/ui/src/ask/Decision.tsx). The page shows server effects without the map. The Worker states the meaning of each line (cannot be undone, open to the internet, an input that decides, an input for Details, other change), whether History can take the change back and how long the access lasts. Each operation declares this in `after`, next to its `ask` text. The screen never reads it from prose, and a missing statement counts as "cannot be undone". The buttons never scroll away. Effects that cannot be undone and inputs that decide never fold, whatever the title says, and Approve waits until all of them were on screen. Open Details for the exact text, the other inputs and the permissions. A request that changed, expired or was decided elsewhere takes no answer, and the next one waits for a tap. The [browser check](../../packages/ui/scripts/overflow.ts) proves this for each kind of request. The [mobile check](../../packages/ui/scripts/approval-performance.ts) measures cold transfer, requests and time to read and answer. The [device invite](../../packages/ui/vite.join.config.ts) has its own public entry under `/join`.

## 7. Delivery and migration

Follow the [workflow](WORKFLOW.md). Test the combined tree, build the UI separately and verify packaged clients. The [release workflow](../../.github/workflows/edge.yml) ties artifacts to a source revision. Publication, Worker deployment and daemon adoption each need [separate evidence](../operations/delivery.md). Check the [machine upgrade boundary](../internals/machines.md#machine-authority) before relying on offline expiry.
