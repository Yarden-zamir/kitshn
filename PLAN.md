# PLAN: key metadata, expiry alarms and key badges (key metadata PR 2 of 2)

1. core: `KeyMetaSchema` (description, expiresAt, warnBeforeDays, rotateUrl, rotateAction, testAction) + pure expiry helper in `@kitshn/core/client`.
2. core + kitshn: `value.expiring` / `value.expired` events (mirrored in `packages/kitshn/src/index.ts`).
3. edge: schema 15 `value_expiry_state`, expiry sweep folded into the single DO alarm, owner push, key-name gating at delivery.
4. edge: retest after `secrets.set` / `values.set` (reset failures, run `testAction`).
5. edge: card health carries key health for `secrets.list` holders; `shownCard` privacy check.
6. ui: map tile badge, StoreEditor key stickers, Test now / Rotate, key metadata editor, HTTP test presets, demo data.
7. tests, docs, captures.

Files: packages/core/src/{capabilities,events,key-expiry}.ts, packages/kitshn/src/index.ts, packages/edge/src/v3/{db/schema.ts,kernel/{expiry,do,stats,state}.ts,plugins/stores.ts}, packages/ui/src/rooms/{StoreEditor,RoomCard,demo*}.ts(x), docs.
