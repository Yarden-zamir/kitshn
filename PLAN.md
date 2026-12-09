# Drag spring physics

Files: `packages/ui/src/rooms/physics.ts` (+ test), `RoomsMap.tsx` (drag hot path only), `rooms.css` (ghost rules).

- [ ] physics.ts: closed-form spring, body (x, y, scale, tilt from speed), rAF driver that sleeps when still
- [ ] physics.test.ts
- [ ] RoomsMap: card/folder ghost glides from its slot; room tilt from speed
- [ ] rooms.css: drop CSS transforms that fight the driver
- [ ] browser check on ?demo=1, pnpm run check, UI build budget
