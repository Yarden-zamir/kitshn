# UI hardening and layout races

Owns `packages/ui/**` only.

- [x] addressUrl: http(s) only; no href/iframe for other schemes; OgImage no-referrer
- [x] useSyncedLayout: in-flight counter + echo grace, save only accepted layouts
- [x] store: loadSeq guard, missed only cleared by last run, batch-indexed optimisticId, transport failure = failed result
- [x] face.ts address order matches Worker cardAddress
- [ ] RoomsMap: Sum skips commitSlot, prune selectedRooms, no throw on vanished grid, justDragged reset, no Rename for Private
- [ ] SettingsPanel: use lib/prefs.ts, wire prefs.tooltips into card-part tooltips
- [ ] drop.ts: keep real card sizes in closed folders in commitGroupSlots
- [ ] pnpm run check
