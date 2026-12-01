import { VERIFIERS } from "@kitshn/core";
import { Schema } from "effect";
import type * as store from "../src/v3/db/store.ts";
import { KitshnV3 } from "../src/v3/kernel/do.ts";
import { routeKernel, type Verify } from "../src/v3/kernel/router.ts";

/** WP2.1: the v3 kernel behind a stand-in verifier, until the `cf-access` and `github` verifiers land (WP2.3). */

export const TEST_IDENTITY_HEADER = "x-test-identity";
/** Each test names its own Durable Object, so no test sees another test's graph. */
export const TEST_OBJECT_HEADER = "x-test-object";

const TestIdentity = Schema.fromJsonString(
  Schema.Struct({
    verifier: Schema.Literals(VERIFIERS),
    externalId: Schema.String,
    passkeyApp: Schema.Boolean,
  }),
);

const verify: Verify = async (request) => {
  const header = request.headers.get(TEST_IDENTITY_HEADER);
  return header === null ? null : Schema.decodeUnknownSync(TestIdentity)(header);
};

/** Keeps the Wires that each alarm handed to the K-409 hook. */
export class TestKitshnV3 extends KitshnV3 {
  revoked: string[] = [];
  failRevoke = false;

  protected override async revokeSessions(expired: readonly store.Wire[]): Promise<void> {
    if (this.failRevoke) throw new Error("revocation failed");
    this.revoked.push(...expired.map((wire) => wire.id));
  }
}

export interface TestEnv {
  readonly KITSHN_V3: DurableObjectNamespace<TestKitshnV3>;
}

export default {
  async fetch(request: Request, env: TestEnv) {
    const stub = env.KITSHN_V3.getByName(request.headers.get(TEST_OBJECT_HEADER) ?? "kitshn");
    return (await routeKernel(request, stub, verify)) ?? new Response("Not found", { status: 404 });
  },
};
