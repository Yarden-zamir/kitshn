# Overview

kitshn runs apps, sites, files and machines on Cloudflare, and decides who may open each one. [docs/v3/architecture.md](../v3/architecture.md) is the source of truth for the design, and [docs/v3/pillars.md](../v3/pillars.md) holds the values. This file holds the core rules that code and docs cite by number.

## Authorization

- **authorization/one-audience** Divergent permission projections can allow access that the map denies. Compare generated graphs against an independent [policy oracle](../../packages/core/src/property.test.ts). Test propagation and offline expiry separately.

- **authorization/graph-revision** Reuse a validated graph only while its SQLite revision matches. A trigger on each source relation changes the revision in the same transaction. A random revision prevents an aborted grant from reappearing when another transaction commits. Evaluate time, proof, Pause and eligibility on every call. The [workerd test](../../packages/edge/test/v3-db.test.ts) checks a rollback, a cascade and the row cost of repeated reads.

## Core rules

- **K-001** The app and what it needs to deploy live in its repo. The places (machines, the Cloudflare account, domains, who may open what) live in kitshn, never in the repo.
- **K-002** "Create a repo, push, and it deploys" stays true. A new app repo needs a recipe and a workflow file, and nothing else: no per-repo secret, no setup step in kitshn. The one exception is the first deploy of an app, which waits for one answer of the owner (K-819).
- **K-003** One SQLite Durable Object owns policy in the Cloudflare Worker. Each Active Site on the edge has its own data object. Machines do only machine work: tunnels, local sites, Compose deploys, commands and builds.
- **K-004** kitshn fits the Cloudflare free plan. A paid plan only raises limits, and no feature needs it.
- **K-005** kitshn knows nothing about T3 Code. T3 Code and other programs are external plugins on the plugin socket of the daemon, and each adds only its own capability `external:<plugin>` ([architecture.md section 1.4](../v3/architecture.md#14-the-local-plugin-socket)).
- **K-006** Every unexpected state fails closed: a request that kitshn cannot decide gets no access, and the error says why.
