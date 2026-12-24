/**
 * K-822: every service of a Compose app gets each kitshn variable in `names`, so the app needs no Compose change. A
 * value that the app sets itself wins. Each name goes in as null, so Compose fills it in from its own environment at
 * `up` and no file holds its value.
 */
export function withAppEnv(config: unknown, names: readonly string[]): unknown {
  const values = Object.fromEntries(names.map((name) => [name, null]));
  if (names.length === 0) return config;
  if (typeof config !== "object" || config === null || Array.isArray(config)) return config;
  const services = (config as { services?: unknown }).services;
  if (typeof services !== "object" || services === null || Array.isArray(services)) return config;
  return {
    ...config,
    services: Object.fromEntries(
      Object.entries(services as Record<string, Record<string, unknown>>).map(([name, service]) => {
        const own = service["environment"];
        // `docker compose config --format json` gives the environment as a map; anything else is unexpected.
        if (own !== undefined && (typeof own !== "object" || own === null || Array.isArray(own)))
          throw new Error(`the environment of the service ${name} is not a map`);
        return [name, { ...service, environment: { ...values, ...(own as Record<string, string | null>) } }];
      }),
    ),
  };
}
