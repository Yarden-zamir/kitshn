# WP5.2B: pre-cutover kernel ops, token-id reconciler, owner bootstrap

Owns: `packages/core/**`, `packages/edge/**`.

- [ ] Core: `PRIVATE_ROOM_ID`; `room.rename`, `room.set_public`, `card.create`, `card.set_data` in `kernelOps` and `kernelRequirements`; unit tests.
- [ ] Kernel: execute the 4 ops in the op transaction (graph check, K-105, Undo patch).
- [ ] Token leaves: `serviceTokenId` in `members.body` (`member.set`, importer); `cloudflare.ts` resolves it with place cards.
- [ ] Worker: `OWNER_EMAILS` first-owner bootstrap on an empty Durable Object.
- [ ] Tests: v3-kernel, v3-migrate, v3-e2e.
- [ ] `pnpm run check` green; delete PLAN.md.
