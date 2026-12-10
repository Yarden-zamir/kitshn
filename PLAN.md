# Plan: card-owned deploy secrets + workload driver transitions

Branch: card-deploy-secrets-driver-transition

## Steps
1. Recipe: `secrets?: true | string[]` on compose() and cfApp() (index.ts, recipe.ts), resolved as store bags
   (the app card itself, then the named vault cards) through `secrets.inject`, so caller Wires and preview rules apply.
   Merge order: secrets bags < `KITSHN_*` params < `stores` bags < typed `env`.
2. Edge: stored recipe (`envOfCard`) counts `secrets` for redeploy and drift.
3. Edge: `deploy.ensure_card` moves an existing `cf-worker` or `compose` card to `site` behind an Ask on the card's
   Room (`deploy.transition`), keeps id/Room/Wires/links/values, retires the old Worker script or Compose project.
4. `/ask`: DeployAsk shows the before → after of a transition.
5. Tests (workerd, kitshn, ui), docs (cards.md, places.md, SKILL.md, architecture), checks, builds.

## Files
packages/kitshn/src/index.ts, packages/kitshn/src/v3/recipe.ts, packages/kitshn/src/v3/cli.ts,
packages/edge/src/v3/kernel/{deploy,recipes,asks,do}.ts, packages/edge/src/v3/plugins/{cf-app,site}.ts,
packages/ui/src/ask/{DeployAsk.tsx,model.ts,demo-deploy.ts,deploy-ask.css}, tests, docs.
