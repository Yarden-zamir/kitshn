// Shared Bun compile flags for the release daemon (scripts/build.ts) and the compiled-daemon tests (binary.test.ts),
// so tests exercise the exact runtime mode that releases ship. `--trim` strips the embedded `bun` CLI and skips
// autoloading `bunfig.toml` from untrusted working directories.
export const DAEMON_COMPILE_FLAGS = ["--compile", "--trim"] as const;
