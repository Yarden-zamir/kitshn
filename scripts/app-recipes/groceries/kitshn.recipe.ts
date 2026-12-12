import { compose, defineApp } from "kitshn";

export default defineApp(
  compose({
    runsOn: { allOf: ["place:arch-arm64", "label:server"] },
    strategy: "blue-green",
    port: 8080,
    healthcheck: { path: "/ready" },
  }),
);
