# WP4.5B: map controls, editors, card menus, palette, job progress, file drop

Scope: `packages/ui/**` only.

## Steps
- [ ] Source: plugin op calls (`stores.*`, `files.publish`) and `job.updated` jobs on `RoomsSource`; live `room.rename` / `room.set_public`
- [ ] `+ New Room` dialog (`room.create`), Room rename and `public` switch in live mode
- [ ] `MemberEditor` (leaf + set, cycle check, K-105) from the Who drawer
- [ ] Full Wire editor in the Access Matrix (level, expiry presets, ops, asks, passkey)
- [ ] `StoreEditor` for `secret-store` / `value-store` cards (demo + live)
- [ ] Card context menu, `⌘K` palette, job progress badges, file drop on a Room
- [ ] Tests, `pnpm run check`, `pnpm --filter @kitshn/ui build`, screenshots

## Files
`packages/ui/src/{app,rooms,viewers,primitives,lib,styles}/**`
