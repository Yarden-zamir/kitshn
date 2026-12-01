import { DurableObject } from "cloudflare:workers";

/** WP1.3: an empty SQLite Durable Object, so the v3 schema tests start from a database without v2 tables. */
export class V3Db extends DurableObject {}

export default { fetch: () => new Response(null, { status: 404 }) } satisfies ExportedHandler;
