# Plan: daemon v3 binary entry, self-update, build flag

Files owned: `packages/daemon/**` only.

1. `src/boot.ts`: move the exit log and the K-629 start gate out of `src/entry.ts`, so the v2 and v3 entries share them.
2. `src/v3/main.ts`: argument and env parsing (`run`, `version`), start gate, dynamic import of the daemon, signals.
3. `src/v3/update.ts`: the `update` job (download, SHA-256 check, `installUpdate`, restart) and the watch that confirms or rolls back a new daemon.
4. `src/v3/daemon.ts`, `src/v3/connect.ts`: accepted and dropped events, plugin socket override.
5. `scripts/build.ts`: `--v3` builds `src/v3/main.ts` into `dist/v3/`.
6. Tests: `src/v3/update.test.ts`, `src/v3/main.test.ts`.
