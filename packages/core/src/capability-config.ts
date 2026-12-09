// The bounded JSON object that every capability config is. Apart from capabilities.ts, so the OpRegistry (ops.ts)
// takes it without loading the Active Site schemas.
import { Schema } from "effect";

/** The largest config of one capability, as JSON text. */
export const CAPABILITY_CONFIG_MAX_CHARS = 16 * 1024;

const sized = Schema.makeFilter(
  (config: Schema.JsonObject) => JSON.stringify(config).length <= CAPABILITY_CONFIG_MAX_CHARS,
  { expected: `a config of at most ${CAPABILITY_CONFIG_MAX_CHARS} characters of JSON` },
);
/** Any JSON object of a bounded size: the config of a capability whose plugin decodes it. */
export const CapabilityConfig = Schema.JsonObject.check(sized);
