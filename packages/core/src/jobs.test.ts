import { describe, expect, it } from "vitest";
import { actionEnvProblem } from "./jobs.ts";

describe("actionEnvProblem", () => {
  it("takes a plain store key", () => {
    for (const name of ["DATABASE_URL", "api_key", "_X1", "PATHNAME", "MY_PATH", "TOKEN_PROXY_URL"])
      expect(actionEnvProblem(name), name).toBeNull();
  });

  it("refuses a name that is no variable name, or that steers the host, in any case", () => {
    for (const name of [
      "",
      "1A",
      "A-B",
      "A B",
      "PATH",
      "path",
      "HOME",
      "IFS",
      "ENV",
      "BASH_ENV",
      "SHELLOPTS",
      "ZDOTDIR",
      "TMPDIR",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "DOCKER_HOST",
      "COMPOSE_FILE",
      "SSL_CERT_FILE",
      "SSH_AUTH_SOCK",
      "NODE_OPTIONS",
      "BUN_INSTALL",
      "XDG_CONFIG_HOME",
      "GIT_SSH_COMMAND",
      "PYTHONPATH",
      "PYTHONSTARTUP",
      "HTTPS_PROXY",
      "http_proxy",
    ])
      expect(actionEnvProblem(name), name).not.toBeNull();
  });
});
