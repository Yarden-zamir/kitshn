# PLAN: daemon observability and preview resource caps

Steps (one push each):

1. core: `stats-ops.ts` (`compose.stats`, `place.stats`), types in `client.ts`.
2. daemon: `metrics.ts` (ring buffers, single-flight tick, zero Docker when idle), `HealthTracker`,
   protocol 4.1.0 (`stats`, `card-health`, `card-health-sync`), `preview-limits.ts`, compose plugin wiring.
3. edge: `kernel/stats.ts`, health in `plugin_kv`, `card.health` live event, `cardHealth` in state,
   preview limits forwarded only for previews, op + MCP registration.
4. kitshn: recipe `previews.limits`, `kitshn stats`, SKILL.md.
5. ui: Sparkline, CardStats, PlaceStats, status badges, demo data, captures.
6. docs: K-906 rule, architecture lines.

Files owned: packages/core/src/stats-ops.ts, packages/daemon/src/v3/{metrics,preview-limits,protocol,daemon,connect}.ts,
packages/daemon/src/v3/plugins/compose.ts, packages/edge/src/v3/kernel/{stats,connect,deploy,events,state,do,op,mcp}.ts,
packages/kitshn/src/v3/{recipe,cli}.ts, packages/kitshn/skill/SKILL.md, packages/ui/src/viewers/*, packages/ui/src/rooms/*.
