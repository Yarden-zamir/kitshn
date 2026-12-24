import { describe, expect, it } from "vitest";
import { withAppEnv } from "./appEnv.ts";

describe("withAppEnv (K-822)", () => {
  it("gives every service each name with no value, and keeps a value that the app sets itself", () => {
    const config = {
      services: {
        web: { image: "web", environment: { DB: "own", OTHER: "x" } },
        worker: { image: "worker" },
      },
    };
    expect(withAppEnv(config, ["DB", "KITSHN_DATA_DIR"])).toEqual({
      services: {
        web: { image: "web", environment: { DB: "own", KITSHN_DATA_DIR: null, OTHER: "x" } },
        worker: { image: "worker", environment: { DB: null, KITSHN_DATA_DIR: null } },
      },
    });
  });

  it("changes nothing without a name, and refuses an environment that is not a map", () => {
    const config = { services: { web: { image: "web" } } };
    expect(withAppEnv(config, [])).toBe(config);
    expect(() => withAppEnv({ services: { web: { environment: ["A=1"] } } }, ["DB"])).toThrow(/not a map/);
  });
});
