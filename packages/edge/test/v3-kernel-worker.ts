import { VERIFIERS } from "@kitshn/core";
import { Schema } from "effect";
import { KitshnV3 } from "../src/v3/kernel/do.ts";
import { routeKernel, type Verify } from "../src/v3/kernel/router.ts";
import type { CloudflareConfig } from "../src/v3/kernel/cloudflare.ts";
import { cfAppPlugin, type CloudflareApi } from "../src/v3/plugins/cf-app.ts";
import type { Plugin } from "../src/v3/plugins/contract.ts";
import { filesPlugin, type Bucket } from "../src/v3/plugins/files.ts";
import { sqlCards, sqlValues } from "../src/v3/plugins/sql.ts";
import { storesPlugin } from "../src/v3/plugins/stores.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";

/** The v3 kernel behind a stand-in verifier, with the edge plugins on fakes and a recording Cloudflare client. */

export const TEST_IDENTITY_HEADER = "x-test-identity";
/** Each test names its own Durable Object, so no test sees another test's graph. */
export const TEST_OBJECT_HEADER = "x-test-object";
export const TEST_MASTER_KEY = "test-master-key-with-at-least-32-characters";

const TestIdentity = Schema.fromJsonString(
  Schema.Struct({
    verifier: Schema.Literals(VERIFIERS),
    externalId: Schema.String,
    passkeyApp: Schema.Boolean,
    preview: Schema.optionalKey(Schema.Boolean),
  }),
);

const verify: Verify = async (request) => {
  const header = request.headers.get(TEST_IDENTITY_HEADER);
  if (header === null) return null;
  const identity = Schema.decodeUnknownSync(TestIdentity)(header);
  return { ...identity, preview: identity.preview ?? false };
};

/** An R2 bucket in memory. */
export class MemoryBucket implements Bucket {
  readonly objects = new Map<string, { text: string; contentType: string }>();
  async put(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: { httpMetadata: { contentType: string } },
  ) {
    this.objects.set(key, {
      text: await new Response(body).text(),
      contentType: options.httpMetadata.contentType,
    });
  }
  async delete(keys: string | string[]) {
    for (const key of typeof keys === "string" ? [keys] : keys) this.objects.delete(key);
  }
  async list(options: { prefix: string }) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(options.prefix));
    return { objects: keys.map((key) => ({ key })), truncated: false };
  }
}

/** The Worker API calls of `cf-app.deploy`: no script exists yet, and every write succeeds. */
const workersApi: CloudflareApi = {
  call: async <T>(method: string) => (method === "GET" ? [] : {}) as T,
  upload: async () => {},
};

export class TestKitshnV3 extends KitshnV3 {
  readonly cf = new FakeCloudflare();
  readonly bucket = new MemoryBucket();

  protected override createPlugins(sql: SqlStorage): readonly Plugin[] {
    const cards = sqlCards(sql);
    return [
      storesPlugin({ masterKey: TEST_MASTER_KEY, cards, rows: sqlValues(sql) }),
      filesPlugin({ bucket: this.bucket, cards }),
      cfAppPlugin({ accountId: "acct", api: workersApi, cards }),
    ];
  }

  protected override createCloudflare(): CloudflareConfig {
    return {
      client: this.cf,
      zoneId: "zone-1",
      edgeScript: "kitshn",
      serviceTokenId: () => null,
      tunnelOf: () => null,
    };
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
