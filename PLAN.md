# Plan: no horizontal overflow in the v3 UI

Files: packages/ui/src/**/*.css, packages/ui/scripts/ (overflow check).

- [ ] Overflow check script (Playwright, demo, mobile 360/390 + 416px panel) to find every overflow
- [ ] Grid tracks: minmax(0, 1fr) on single-column grids; `.tier` track
- [ ] Chips, tags, segmented controls, long strings wrap or clip
- [ ] /ask and /join
- [ ] pnpm run check + UI build (/ask <= 15 KB gzip)
- [ ] Screenshots
