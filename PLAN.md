# PLAN: edge + daemon security hardening (Gemini 4 Neon retrospective, PRs 315-341)

Owns: packages/edge/** and packages/daemon/** only.

- [ ] 1 machine plugin ops bound to card kinds; daemon exec checks cardId === machineId
- [ ] 2 x-kitshn-plugin: built-in kinds refused, plugin must be a registered external plugin, hostname uniqueness
- [ ] 3 reachOf address validation; daemon linkTarget bare-hostname check, no uncaught throw
- [ ] 4 exposures: all claimed hosts, lowercase, duplicates, comparator; expose ownership; unix path limits
- [ ] 5 keyless machines fail closed; rekey refused while paused; passkey on join token and reset key
- [ ] 6 signOutAll covers adopted v2 Access apps
- [ ] 7 comma-separated ACCESS_*_AUD
- [ ] 8 signedOutAt in content login; private no-store on private content
- [ ] 9 attested leaf creation refused on pause / reads; ask-status scoping
- [ ] 10 framing headers; site-meta hardening
- [ ] 11 diagnostics.read crash; controls() over-grant
- [ ] 12 pushGrants waitUntil; setState send guard and pause
- [ ] 13 exec kill escalation, abort on disconnect, timeout cap
- [ ] 14 minor: rekey race, member_edges, join pause re-check, content 404/503, upgrade header, cardCircles
