// The v3 recipe and CLI. The package root moves here at the cutover (docs/v3/architecture.md section 7).
export {
  defineApp,
  defineApps,
  validateRecipe,
  type App,
  type Apps,
  type Backup,
  type RecipeIssue,
} from "./recipe.ts";
export { askLink, credentials, opClient, type Fetch, type OpAnswer, type OpClient } from "./client.ts";
export { runCli, EXIT, USAGE, type CliIo } from "./cli.ts";
