# Overview

The [pillars](../v3/pillars.md) set design goals. The [architecture](../v3/architecture.md) identifies who enforces each boundary. These decisions explain why policy stays consistent across components.

## Authorization

- **authorization/one-audience** Divergent permission projections can allow access that the map denies. Compare generated graphs against an independent [policy oracle](../../packages/core/src/property.test.ts). Test propagation and offline expiry separately.

- **authorization/graph-revision** Reuse a validated graph only while its SQLite revision matches. A trigger on each source relation changes the revision in the same transaction. A random revision prevents an aborted grant from reappearing when another transaction commits. Evaluate time, proof, Pause and eligibility on every call. The [workerd test](../../packages/edge/test/v3-db.test.ts) checks a rollback, a cascade and the row cost of repeated reads.

## Core rules

- **K-001** The repo owns the recipe and build. A recipe can suggest placement, hostnames and access. The kitshn graph determines which resources and grants the caller can use.
- **K-002** A workflow in an allowed repository can deploy with GitHub OIDC. It needs no long-lived kitshn credential. The first deploy of each app asks an owner once, unless a Wire of the repository says otherwise (`deploys/new-app`).
- **K-003** One SQLite Durable Object owns policy in the Cloudflare Worker. Each Active Site has its own object, which holds its data on the edge and only its queue and schedule on a machine. Machines do only machine work: tunnels, local sites, Compose deploys, commands and builds.
- **K-004** A personal installation must fit the Cloudflare free plan. [Check account usage](bootstrap-and-budget.md#free-plan-budget) before claiming that a workload fits.
- **K-005** Programs such as T3 Code integrate through the [local plugin socket](../v3/architecture.md#14-the-local-plugin-socket). Each integration owns its own `external:<plugin>` capability.
- **K-006** Every unexpected state fails closed: a request that kitshn cannot decide gets no access, and the error says why.
