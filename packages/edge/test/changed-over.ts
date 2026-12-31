// The production kitshn after its change-over, for the tests that call it. Its passkey login is always the right one, so
// no test needs a Cloudflare that says so. `v3-identity-switch.test.ts` has the change-over, and what stops it.
import { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { publishedKeys } from "./access.ts";
import { testBindings } from "./turned-on.ts";

Object.assign(ProductionKitshnV3.prototype, {
  passkeyProblem: async () => null,
  passkeyLook: () => ({
    prepare: async () => {},
    confirmed: () => true,
    possible: () => true,
    takesProvider: () => false,
  }),
  identityBindings(this: { env: V3Env; installationPolicy(): { enabled(): boolean } }) {
    const runtime = this.installationPolicy();
    if (!runtime.enabled()) return null;
    const { KITSHN_HOST: host, ACCESS_ADMIN_AUD: admin, ACCESS_PASSKEY_AUD: step } = this.env;
    const bindings = testBindings(publishedKeys());
    return {
      ...bindings,
      origin: "https://" + host,
      adminAudience: admin,
      passkeyAudience: step || bindings.passkeyAudience,
      runtime,
    };
  },
});
export { turnOn } from "./turned-on.ts";
