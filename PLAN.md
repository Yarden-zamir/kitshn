# Deploy safety and rollback (#384)

Steps (tick in the PR):
1. core: `rollback`/`restart` job kinds, `compose-ops.ts` (strategy, release types, `compose.restart`, `compose.rollback`, `deploy.redeploy`), `JobView.deploy`.
2. edge: schema v5 (jobs CHECK), `jobView` deploy projection, MCP compose tools, job progress from op output.
3. daemon: blue/green slots, socket swap, TCP proxy, healthcheck gate, releases + pruning, per-card mutex, boot recovery, `compose.restart`, `compose.rollback`, active project for logs/backup/Actions.
4. edge: env fingerprint + `configDrift` on store edits, `deploy.redeploy` routing, GitHub workflow dispatch.
5. kitshn CLI + recipe: `strategy`, `healthcheck`, `commit`, `kitshn restart|rollback|redeploy`, SKILL.md.
6. UI: Deployments section, drift banner + tile tag, demo seed, captures.

Files owned: packages/core/src/{jobs,compose-ops,exec-ops,index,client}.ts, packages/edge/src/v3/{db/schema,kernel/{exec,mcp,op,deploy,connect},plugins/{stores,github-app}}.ts, packages/daemon/src/v3/{plugins/compose,sessions,protocol,main}.ts, packages/kitshn/src/v3/{cli,recipe}.ts, packages/kitshn/skill/SKILL.md, packages/ui/src/{rooms,viewers}/*.
