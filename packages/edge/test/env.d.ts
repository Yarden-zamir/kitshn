import type { V3Env } from "../src/v3/worker.ts";

// `env` of `cloudflare:workers` has the bindings of the Worker.
declare global {
  namespace Cloudflare {
    interface Env extends V3Env {}
  }
}
