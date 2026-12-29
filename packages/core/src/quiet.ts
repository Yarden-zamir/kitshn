// After how long the same thing may ring a phone again (Settings → Notifications). The Worker and the map share it.

/** Hours. 0: each time. */
export const QUIET_HOURS = [0, 1, 6, 24] as const;
export type QuietHours = (typeof QUIET_HOURS)[number];
/** What holds until a person sets another time. */
export const QUIET_DEFAULT_HOURS: QuietHours = 6;
export const isQuietHours = (value: unknown): value is QuietHours =>
  QUIET_HOURS.some((hours) => hours === value);
