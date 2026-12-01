# WP4.5A — Edge parity routes, Lockdown, rich askView, admin covers Private, layout guard

Owns `packages/core/**` and `packages/edge/**` only.

1. Lockdown on `pause.set` (`lockdown?: boolean`), `meta` key `pause_mode`, compile/reconciler drop Bypass, `pauseMode` in `/api/state`.
2. Admin full `control` covers cards in Private (core audience), unit + property tests.
3. `PUT /api/layout` admin-only; rich `askView` names, reason, durations.
4. Parity routes in `kernel/parity.ts`: changes, jobs, notifications (+mute), push (+subscribe, delete), sessions sign-out-all, machines (+join-token), library.
5. Tests: core unit/property, workerd kernel + e2e.
