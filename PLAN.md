# Daemon v3: native machine CLI and key pickup

Files: packages/daemon/src/v3/{main,daemon,connect,socket,protocol,grants,machine-cli}.ts and tests.

1. Per-challenge key plan in v3 `/connect`: promote machine.key.rekey / machine.key.next when the challenge names it.
2. `status` request on plugins.sock.
3. Native v3 `status`, `state`, `ops`; `op`/`check`/`deploy`/`logs`/`share`/`try` through runCli with machine.json credentials.
4. `KITSHN_PLUGINS_SOCKET` replaces `KITSHN_LOCAL_SOCKET` for the plugin socket.
5. Tests, `pnpm run check`, v3 binary smoke test.
