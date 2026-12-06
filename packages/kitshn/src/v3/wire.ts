// The Session wire (`@kitshn/edge/session`): frames, Pass, handshake. Known limit: a relative import, because
// `@kitshn/edge` depends on this package (`kitshn/recipe`, `kitshn/icon`), and pnpm refuses a cycle of workspace tasks.
// Revisit when the wire moves to `@kitshn/core`, or when the edge stops importing this package.
export * from "../../../edge/src/v3/shared/session.ts";
