# PLAN: http Actions, hidden Actions, Action health (Key Metadata & Expiry PR 1)

Steps
1. Recipe schema: `kind: "http"` Action (url, method, headers, body, expectStatus, expectJsonPath, timeoutMs 1-30 s), `hidden`; `actionProblems` rules; `action()` of `kitshn`.
2. Edge: `checkActions`, `syncSchedules`, `runOne`, `actionWebhook`, `actionPlan` accept http Actions on any card; `{secret:KEY}`/`{value:KEY}` grants checked at configure, at each unattended run (grantedBy) and at each manual run (caller).
3. Edge: run http Actions in the Worker (`kernel/http-action.ts`): SSRF check, no redirects, 64 KiB cap, timeout, scrubbed errors, a `jobs` row, `job.ended`.
4. Schema 14: health columns on `action_schedules`; flap protection; `action.failed` / `action.recovered` events; owner push.
5. UI: hidden Actions out of the button bar; schedule health fields; http Actions in the card panel.
6. Tests (unit, workerd), docs, property test timeout.

Files: packages/kitshn/src/{index.ts,v3/recipe.ts}, packages/core/src/events.ts, packages/edge/src/v3/{kernel/{schedules,exec,do,http-action}.ts,plugins/actions.ts,db/schema.ts}, packages/ui/src/rooms/{actions.ts,CardJobs.tsx}, docs.
