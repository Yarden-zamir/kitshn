// The names of variables that change how a program starts, whatever program it is: which code a shell, a runtime, Git or
// a build tool loads before its own. The command alone says that, and no key of a store. So a run that
// takes all keys of a store at once takes none with such a name, unless a person names it. Pure and free of `effect`.

const words = (text: string) => text.split(" ");

/** Each of these makes some common program load or run what the value says. */
const NAMES = new Set([
  // The shell, the search path and the folders where programs look for their settings.
  ...words("PATH HOME SHELL ENV BASH_ENV ZDOTDIR IFS FPATH CDPATH SHELLOPTS PS4"),
  ...words("PROMPT_COMMAND GCONV_PATH LOCPATH HOSTALIASES"),
  // Windows.
  ...words("PATHEXT COMSPEC USERPROFILE APPDATA LOCALAPPDATA SYSTEMROOT WINDIR"),
  // Runtimes.
  ...words("NODE_OPTIONS NODE_PATH BUN_OPTIONS RUBYOPT RUBYLIB LUA_INIT CLASSPATH"),
  ...words("PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONWARNINGS PYTHONBREAKPOINT PYTHONINSPECT"),
  ...words("PERL5OPT PERL5LIB PERLLIB PERL5DB"),
  ...words("JAVA_TOOL_OPTIONS JDK_JAVA_OPTIONS _JAVA_OPTIONS"),
  // Build tools, and what they start.
  ...words("MAKEFLAGS GNUMAKEFLAGS MAKEFILES RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER"),
  ...words("EDITOR VISUAL PAGER BROWSER LESSOPEN LESSCLOSE MANPAGER"),
]);
/** Families of them. A name in one of these passes only when it reads like a credential or like plain facts. */
const FAMILIES = words("LD_ DYLD_ XDG_ GIT_ SSH_ DOCKER_ COMPOSE_ BUILDX_ BUILDKIT_ NPM_CONFIG_");
const LOADER = /^(LD|DYLD)_/;
const CREDENTIAL = /_(TOKEN|PASSWORD|PASSWD|PASS|PASSPHRASE|SECRET|KEY|USER|USERNAME|EMAIL|AUTH|REGISTRY)$/;
const FACTS = new Set([
  ...words("GIT_SHA GIT_COMMIT GIT_COMMIT_SHA GIT_BRANCH GIT_TAG GIT_REF GIT_REV GIT_VERSION"),
  ...words("GIT_URL GIT_REPO GIT_AUTHOR_NAME GIT_COMMITTER_NAME SSH_HOST SSH_PORT"),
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
