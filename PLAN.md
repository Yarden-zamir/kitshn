# Post-merge review fixes

- [ ] `packages/kitshn/src/v3/evaluate.ts`: recipe child uses a temp dir for the runtime module and the output (no fd 3, no large env var), plus tests.
- [ ] `packages/edge/src/v3/plugins/stores.ts` + `shared/store-env.ts`: the convention store check no longer tells a caller whether a store it cannot see exists, plus a test.
- [ ] `packages/edge/src/v3/kernel/suggest.ts` `writeWires`: skip an approved Wire whose Member or approver was deleted before the deploy writes it, plus a test.
- [ ] `packages/edge/test/v3-e2e.test.ts`: generic user name in the exec.ssh fixture.
