# Security hardening batch (temporary plan, deleted before the final commit)

Owner files: kernel/router.ts, kernel/proxy.ts, kernel/do.ts, kernel/op.ts, kernel/content.ts, worker.ts,
plugins/cf-access.ts, plugins/github.ts, reconcile/plan.ts, .github/workflows/edge.yml, docs.

- [ ] C1 same-site CSRF guard on kernel write routes (shared `fromOtherSite`)
- [ ] H1 host-bound Access audiences on card hosts; no admin AUD on content hosts
- [ ] H2 GitHub-only `/deploy/*`; `signedOutAt` on every person JWT
- [ ] H4 GitHub OIDC: preview events, trusted refs, repository_id binding, opt-in `github:<owner>`
- [ ] H5 split CI build (contents: read) from release publish (contents: write)
- [ ] H6 kernel takenHost check; fault-isolated Access plan
- [ ] M3 `job.updated` to the card audience only; DEV_IDENTITY refused with Access set
- [ ] Docs
