# PLAN: fix the Gemini audit findings of main (1efd002c)

Files owned: packages/edge/src/v3/{kernel/{proxy,exec,introspect,op,state,parity,event-ops,history,backup,do,restic}.ts,plugins/{actions,proxy,drops,clipboard}.ts,shared/{site-router,site-data,site-sdk}.ts,worker.ts} and tests,
packages/ui/** (not src/ask), packages/kitshn/src/v3/{mcp-stdio,commands}.ts, packages/edge/public/{install,join,join.ps1},
docs/user/actions.md, docs/v3/roadmap.md, site/architecture/how.js, .claude/skills/kitshn-ui/SKILL.md, packages/core/src/model.ts.

- [ ] 1. Edge security, privacy and kernel correctness
- [ ] 2. UI fixes, demo fixtures, capture script
- [ ] 3. CLI, public scripts, docs, site
- [ ] 4. pnpm run check + UI build
