# kitshn docs

kitshn puts your websites, apps and files online from your own Cloudflare account, and one map shows who can open each.

## Using kitshn

| Task | Guide |
| --- | --- |
| Handle a refusal, approval or lost response | [Choose the next action](user/agent-guide.md) |
| Ship an app or recover a deploy | [Recipes and GitHub Actions](user/deploy-app.md) |
| Manage resources, access and keys | [Cards and capabilities](user/cards.md) |
| Install kitshn on a phone and get notifications | [Notifications on your phone](user/cards.md#get-notifications-on-your-phone) |
| Add a publishing domain or repair Site storage | [Infrastructure](user/infrastructure.md) |
| Choose how long kitshn keeps History | [History](user/infrastructure.md#keep-history-longer-or-shorter) |
| Keep a copy of kitshn, or bring it back after a loss | [Copies](user/infrastructure.md#keep-a-copy-of-kitshn) · [Bring it back](user/infrastructure.md#bring-kitshn-back-from-a-copy) |
| Join, verify or retire a machine | [Machine setup and access](user/machines.md) · [Optional Windows builder](operations/windows-builder.md) |
| Choose a machine or the edge | [Places and ingress](user/places.md) |
| Add data and live updates to a Site | [Active Sites](user/active-sites.md) |
| Limit how much visitors write to a Site | [Visitor limits](user/visitor-limits.md) |
| Put files into a Site without a browser, or copy a Site | [Copy a Site](user/copy-site.md) |
| Add Google sign-in to the map | [Google login](user/google-login.md) |
| Connect an app that speaks MCP and OAuth | [Connected apps](user/connected-apps.md) |
| Add a view of your own beside Map and List | [Views](user/views.md) |
| Require several approvals or a trusted device | [Combined approvals](user/combined-approvals.md) · [What each approval covers](user/approval-details.md) |
| Identify visitors | [App identity](user/app-identity.md) |
| Run a named task by hand or on a schedule | [Actions](user/actions.md) |
| React to a change | [Events and subscriptions](user/events.md) · [Build commits on your machines](user/commit-builds.md) |
| Let a script or service call kitshn by itself | [Give a program its own access](user/program-access.md) |
| Work from a terminal or agent | [CLI, vault and MCP](user/local-cli.md) · [Command coverage](reference/commands.md) |

On a joined machine, run `kitshn skill install` to install the [app guide](../packages/kitshn/skill/SKILL.md) for coding agents.

## Working on kitshn

Start with the [repository instructions](../AGENTS.md) and [pillars](v3/pillars.md). Use the [architecture](v3/architecture.md) to find the component that owns a decision. Follow the [workflow](v3/WORKFLOW.md) and [release checks](operations/delivery.md) for delivery.

- **Contracts** define behavior in schemas, code and tests. Regenerate the [operation reference](reference/operations.md) and client types with `pnpm run contracts`.
- **Decisions** explain why a constraint crosses components. Keep the reason and its test together in the relevant domain below.
- **Task guides** explain how to use kitshn and recover from errors. Edit the guides first. Run `node scripts/generate-app-skill.ts` to regenerate the short entry and task guides.

### Run kitshn on your computer

This starts the Worker, its database and the map with example data. It needs no Cloudflare account. Run it in the root of the repository:

```sh
pnpm install
printf 'DEV_IDENTITY=owner@example.com\nDEV_DEMO=1\n' > packages/edge/.dev.vars
pnpm --filter @kitshn/edge dev:v3
```

Then open <http://localhost:8787>. You are an owner there without a login, because kitshn takes `DEV_IDENTITY` as the person who asks. It does so only on localhost and only without Cloudflare Access. Git ignores the file.

- A change of the Worker loads by itself. While you work on the map, also run `pnpm --filter @kitshn/ui dev` and open <http://localhost:5173>, which shows each change at once. The first page there can take half a minute.
- No machine is connected, so machines show as offline.
- **Approvals work as on a real kitshn.** kitshn takes `DEV_IDENTITY` as the login and as the passkey, so it asks for none. To try a request, share something with **Partner** that asks you. Stop the server, start it with `DEV_IDENTITY=partner@example.com`, and make the call. Then start it as the owner again and approve.
- The data stays in `packages/edge/.wrangler`. Stop the server and delete that folder to start again.

CI starts the server with the same command: `pnpm --filter @kitshn/edge dev-start`.

### Decisions

When a change needs a new cross-component constraint, add a bullet under its domain in `internals/`. Start the line with a unique `- **domain/decision**`. On the same line, explain the failure it prevents and link the protecting test with a relative Markdown link.

When the constraint changes, update that entry, its test and affected callers together. If the decision no longer applies, check its references and explain its replacement. Keep existing K numbers stable. Allocate no new numbers.

Run `node scripts/check-decisions.ts` to check unique names, local file links and test references. The check cannot verify what a test proves.

### Existing numbered rules

The index groups existing K numbers by domain.

| Numbers | File |
| --- | --- |
| K-001 to K-006 | [Overview](internals/overview.md) |
| K-1xx, K-4xx | [Login and Access](internals/access.md) |
| K-5xx | [Map](internals/map.md) |
| K-6xx | [Machines and the daemon](internals/machines.md) |
| K-7xx | [Providers and the local interface](internals/providers.md) |
| K-8xx, K-9xx | [Recipes, deploys and previews](internals/deploys.md) |
| K-10xx, K-11xx | [Library, files and sites](internals/library-and-sites.md) |
| K-12xx, K-13xx | [Bootstrap, budget and migration](internals/bootstrap-and-budget.md) |
| K-15xx | [History, Undo and the Pause](internals/history-and-pause.md) |
| K-16xx | [Devices, links and features from the machine map](internals/machine-map-features.md) |
| K-17xx | [Machine identity, approvals and GitHub tokens](internals/agent-rights.md) |
| K-18xx | [Logs, backups and copies of kitshn](internals/logs-and-backups.md) |
| K-19xx | [Notifications](internals/notifications.md) |
| K-20xx | [Ports](internals/ports.md) |
| K-21xx | [Events and deliveries](internals/events.md) |

### kitshn 2 maintainer procedures

- [Host move to `kitshn.<zone>`](operations/host-move.md)
