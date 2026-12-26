// The v3 recipe and CLI. The package root moves here at the cutover (docs/v3/architecture.md section 7).
export {
  buildActionArgv,
  validateRecipe,
  RecipeAction,
  RecipeActions,
  type ActionParam,
  type ActionParamValue,
  type App,
  type Apps,
  type Backup,
  type RecipeIssue,
} from "./recipe.ts";
export {
  askLink,
  credentials,
  opClient,
  stripAmbientCredentials,
  type Credentials,
  type Fetch,
  type OpAnswer,
  type OpClient,
} from "./client.ts";
export {
  AskedError,
  askStaysOpen,
  askedError,
  nameWithId,
  OpFailedError,
  askLine,
  safeText,
  waitsText,
} from "./common.ts";
export { afterApproval, approvalWait } from "./approval.ts";
export { runCli, COMMANDS, EXIT, SERVER_COMMANDS, USAGE, isLocalSshAgent, type CliIo } from "./cli.ts";
export { OPS_REQUEST, opLine, takesFile } from "./tool.ts";
export { operationText } from "./operation.ts";
export { machineFacts, machineText } from "./facts.ts";
export { runSshShim } from "./ssh-shim.ts";
export { WINDOWS_DAEMON_CLOUDFLARED, findCloudflared, machineDataDir } from "./cloudflared.ts";
export { SSH_PROXY_FLAG, byName, noCommand } from "./remote.ts";
export { liveToken, systemStore, type LoginStore, type LoginTokens } from "./login.ts";
export { cacheIdentity, refreshVaultCache, type KeychainStore } from "./vault-cache.ts";
