import { describe, expect, it } from "vitest";
import { steersPrograms } from "./env-names.ts";

const words = (text: string) => text.split(" ");

describe("the names of variables that change how a program starts", () => {
  it.each([
    ...words("PATH Path HOME ENV BASH_ENV SHELLOPTS LD_PRELOAD DYLD_INSERT_LIBRARIES"),
    ...words("NODE_OPTIONS node_options BUN_OPTIONS PYTHONPATH PERL5OPT RUBYOPT JAVA_TOOL_OPTIONS"),
    ...words("GIT_SSH_COMMAND GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_ASKPASS SSH_ASKPASS SSH_AUTH_SOCK"),
    ...words("DOCKER_HOST DOCKER_CONFIG COMPOSE_FILE XDG_CONFIG_HOME npm_config_script_shell MAKEFLAGS"),
    ...words("CC RUSTC CARGO_BUILD_RUSTC_WRAPPER BUN_INSPECT_PRELOAD PYTHONUSERBASE CURL_HOME UV_PYTHON"),
    ...words("pnpm_config_script_shell PNPM_CONFIG_SCRIPT_SHELL KITSHN_SERVER"),
    // No loader takes a credential, so nothing of these passes.
    "LD_AUDIT_KEY",
  ])("has %s", (name) => expect(steersPrograms(name)).toBe(true));

  // What people keep in a vault, and what an app reads for itself.
  it.each([
    ...words("GITHUB_TOKEN GIT_TOKEN GIT_PASSWORD GIT_SHA GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL"),
    ...words("SSH_PRIVATE_KEY SSH_KEY SSH_USER SSH_HOST DOCKER_PASSWORD DOCKER_USERNAME DOCKERHUB_TOKEN"),
    ...words("NPM_TOKEN NPM_CONFIG_TOKEN NODE_ENV NODE_AUTH_TOKEN PYTHONUNBUFFERED HTTP_PROXY TMPDIR"),
    ...words("GIT_PAT GIT_CREDENTIALS GIT_APP_ID GIT_HOST SSH_PRIVATE_KEY_BASE64 SSH_KNOWN_HOSTS DOCKER_PAT"),
    ...words(
      "DOCKER_AUTH_CONFIG DOCKER_IMAGE CARGO_REGISTRY_TOKEN UV_PUBLISH_TOKEN PNPM_CONFIG_TOKEN CARGO_TERM_COLOR KITSHN_TOKEN NPM_CONFIG_REGISTRY",
    ),
    ...words("DATABASE_URL STRIPE_KEY SSL_CERT_FILE ENVIRONMENT PATH_PREFIX HOMEPAGE"),
  ])("has not %s", (name) => expect(steersPrograms(name)).toBe(false));
});
