// The names of variables that change how a program starts, whatever program it is: which code a shell, a runtime, Git or
// a build tool loads before its own. The command alone says that, and no key of a store. So a run that
// takes all keys of a store at once takes none with such a name, unless a person names it. Pure and free of `effect`.

const words = (text: string) => text.split(" ");

/** Each of these makes some common program load or run what the value says. */
const NAMES = new Set([
  // The shell, the search path and the folders where programs look for their settings.
  ...words("PATH HOME SHELL ENV BASH_ENV ZDOTDIR IFS FPATH CDPATH SHELLOPTS PS4"),
  ...words("PROMPT_COMMAND GCONV_PATH LOCPATH HOSTALIASES CURL_HOME WGETRC OPENSSL_CONF OPENSSL_MODULES"),
  ...words("DEVELOPER_DIR SDKROOT SUDO_ASKPASS"),
  // Windows.
  ...words("PATHEXT COMSPEC USERPROFILE APPDATA LOCALAPPDATA SYSTEMROOT WINDIR PSMODULEPATH"),
  // Runtimes.
  ...words("NODE_OPTIONS NODE_PATH BUN_OPTIONS BUN_INSPECT_PRELOAD RUBYOPT RUBYLIB LUA_INIT CLASSPATH"),
  ...words("BUNDLE_GEMFILE GEM_HOME GEM_PATH DOTNET_STARTUP_HOOKS"),
  ...words("PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONWARNINGS PYTHONBREAKPOINT PYTHONINSPECT"),
  ...words("PYTHONUSERBASE PYTHONPLATLIBDIR PYTHONPYCACHEPREFIX VIRTUAL_ENV"),
  ...words("PERL5OPT PERL5LIB PERLLIB PERL5DB"),
  ...words("JAVA_TOOL_OPTIONS JDK_JAVA_OPTIONS _JAVA_OPTIONS"),
  // Build tools, and what they start.
  ...words("MAKEFLAGS GNUMAKEFLAGS MAKEFILES CC CXX CPP LD CFLAGS CXXFLAGS CPPFLAGS LDFLAGS GOFLAGS"),
  ...words(
    "RUSTC RUSTDOC RUSTFLAGS RUSTDOCFLAGS RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER MAVEN_OPTS GRADLE_OPTS",
  ),
  ...words(
    "CARGO_HOME PNPM_HOME YARN_YARN_PATH YARN_PLUGINS YARN_RC_FILENAME UV_PYTHON UV_CONFIG_FILE PIP_CONFIG_FILE",
  ),
  // Where a `kitshn` command of a build goes.
  "KITSHN_SERVER",
  ...words("EDITOR VISUAL PAGER BROWSER LESSOPEN LESSCLOSE MANPAGER GH_PAGER GH_EDITOR GH_BROWSER"),
]);
/** Families of them. A name in one of these passes only when it reads like a credential or like plain facts. */
const FAMILIES = words(
  "LD_ DYLD_ XDG_ GIT_ SSH_ DOCKER_ COMPOSE_ BUILDX_ BUILDKIT_ NPM_CONFIG_ PNPM_CONFIG_ CARGO_BUILD_ CARGO_TARGET_ CARGO_ALIAS_",
);
const LOADER = /^(LD|DYLD)_/;
const CREDENTIAL =
  /_(TOKEN|PAT|PASSWORD|PASSWD|PASS|PASSPHRASE|SECRET|KEY|CREDENTIALS|USER|USERNAME|EMAIL|AUTH|REGISTRY)(_B64|_BASE64)?$/;
const FACTS = new Set([
  ...words("GIT_SHA GIT_COMMIT GIT_COMMIT_SHA GIT_BRANCH GIT_TAG GIT_REF GIT_REV GIT_VERSION"),
  ...words(
    "GIT_URL GIT_REPO GIT_REPOSITORY GIT_HOST GIT_ORG GIT_OWNER GIT_APP_ID GIT_CLIENT_ID GIT_USER_NAME",
  ),
  ...words("GIT_AUTHOR_NAME GIT_COMMITTER_NAME SSH_HOST SSH_PORT SSH_KNOWN_HOSTS SSH_KEY_ID SSH_CERTIFICATE"),
  ...words("DOCKER_AUTH_CONFIG DOCKER_ORG DOCKER_IMAGE DOCKER_NAMESPACE DOCKER_REPOSITORY"),
]);

/** Whether a variable of this name steers programs. Case counts for nothing, because Windows ignores it. */
export function steersPrograms(name: string): boolean {
  const upper = name.toUpperCase();
  if (NAMES.has(upper)) return true;
  if (!FAMILIES.some((family) => upper.startsWith(family))) return false;
  return LOADER.test(upper) || !(CREDENTIAL.test(upper) || FACTS.has(upper));
}

/** For whoever sets such a key. Nothing refuses it. */
export const steeringKeyNote = (name: string): string =>
  `${name} changes how programs start. So whatever takes all keys of this store at once will not start with it.`;

/** Why a handler of an event did not start. `store`: the card of the key, when known. */
export const steeringKeyText = (name: string, store?: string): string =>
  `The key ${name}${store === undefined ? "" : ` of ${store}`} changes how programs start, so this run did not start. Give the key another name and set the variable in the command.`;
