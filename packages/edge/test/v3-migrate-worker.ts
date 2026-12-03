import { DurableObject } from "cloudflare:workers";

/** WP1.4: an empty SQLite Durable Object, so each importer test builds its own v2 database from the v2 migrations. */
export class V3Migrate extends DurableObject {}

export default { fetch: () => new Response(null, { status: 404 }) } satisfies ExportedHandler;
