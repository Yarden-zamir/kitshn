# PLAN: free web UI performance pass (packages/ui)

Owned files: packages/ui/** only.

- [ ] 1. Drag shield instead of inherited `.map.dragging` / `.pan-active .world` styles; selectstart guard; pan/pinch in dragRef; will-change lifetime.
- [ ] 2. Cached `packRoom` per room; narrow `folderPack` deps; deferred retilt during drag; `topRoomAt` only with nest key; skip same-size `onLayout`.
- [ ] 3. Whole-pixel pan translation in `syncViewDom`.
- [ ] 4. Ref-driven ghost and marquee; geometry hit tests; cached group slot plan; memoized `AccessMatrix`.
- [ ] 5. Deduped zoom label; cached viewport rect; no `glide` state.
- [ ] 6. React Compiler bailout fixes + regression test.
- [ ] 7. Deferred search, `useNow` transition, prefs cache, scoped ask toasts, lazy tooltip portal.
- [ ] Benchmarks before/after, Playwright check, PR text.
