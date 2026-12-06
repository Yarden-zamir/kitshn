# Portability pass over agent docs

Owned files: CLAUDE.md (new), AGENTS.md, docs/v3/WORKFLOW.md, .claude/skills/{kitshn-coordinate,kitshn-pr-flow,kitshn-ui,kitshn-migrate-v3}/SKILL.md.

1. CLAUDE.md with `@AGENTS.md`.
2. kitshn-coordinate: cross-model Claude review, post-merge sync and prune, file freeze, live machine ops, public hygiene.
3. kitshn-pr-flow: packages/core path, review pointer, /ask budget and workerd lockstep traps.
4. kitshn-ui: SitePreview download rule, /ask CSS budget, top Room and MatrixDiff.
5. kitshn-migrate-v3: drop the logs-bridge.ts line.
6. AGENTS.md and WORKFLOW.md: stale wording.
7. pnpm run check.
