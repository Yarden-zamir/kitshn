// Whether a `site` card is an Active Site. Apart from the contract in active-site.ts, so that the pure compiler, which
// the browser loads, asks the same question. The type import is erased.
import type { ActiveConfig, UploadsConfig } from "./active-site.ts";

export const ACTIVE_FEATURES = [
  "state",
  "kv",
  "live",
  "visitorChoices",
] as const satisfies readonly (keyof ActiveConfig)[];

/** The upload rules of a config with their defaults filled in. */
export const uploadRulesOf = (uploads: UploadsConfig) => ({
  read: uploads.read ?? "view",
  create: uploads.create ?? "use",
  delete: uploads.delete ?? "author | control",
});

/** Whether a config turns on any runtime feature. Only then does the site get a backend and the split login app. */
export const hasActiveFeatures = (config: ActiveConfig | null | undefined): config is ActiveConfig =>
  config != null &&
  (ACTIVE_FEATURES.some((feature) => config[feature] === true) ||
    Object.keys(config.hooks ?? {}).length > 0 ||
    Object.keys(config.collections ?? {}).length > 0 ||
    Object.keys(config.queries ?? {}).length > 0 ||
    config.uploads?.enabled === true ||
    Object.keys(config.ops ?? {}).length > 0 ||
    Object.keys(config.inbound ?? {}).length > 0 ||
    config.notify?.enabled === true ||
    Object.keys(config.crons ?? {}).length > 0 ||
    Object.keys(config.leftOut ?? {}).length > 0);
