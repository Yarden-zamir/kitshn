# PLAN: Events, pub/sub and automated sets (PR A of 3)

- [ ] core: `SetMember.managedBy`, `RunOnTarget`, retire `place.set_labels`
- [ ] core: `events.ts` (EventDef, registry, envelope), `event:` op patterns, typed event ops
- [ ] edge: schema 12 (managed_by, kernel and place auto sets, label migration, event_subscriptions, deliveries)
- [ ] edge: placement on `RunOnTarget`, deploy.ensure_card, asks, managed set guards, place set sync on /connect
- [ ] edge: delivery engine (cache, budget guard, leases, fencing, onLost, concurrency, debounce, throttle, catchUp, startTimeout, loop guard, Pause), alarm + constructor re-arm, ops
- [ ] kitshn recipe + ui updates for retired labels
- [ ] docs
- [ ] tests and `pnpm run check`
