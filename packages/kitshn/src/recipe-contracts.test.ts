import { expectTypeOf, it } from "vitest";
import type { ActiveSite, CommandActionOptions, HttpActionOptions, RecipeField } from "./index.ts";
import type { PLUGIN_FIELDS } from "./v3/recipe.ts";

it("derives recipe fields while reserving authority stamps for the Worker", () => {
  expectTypeOf<RecipeField>().toEqualTypeOf<(typeof PLUGIN_FIELDS)[number]>();
  type Authored =
    | keyof NonNullable<ActiveSite["hooks"]>[string]
    | keyof NonNullable<ActiveSite["ops"]>[string]
    | keyof NonNullable<ActiveSite["inbound"]>[string]
    | keyof HttpActionOptions
    | keyof CommandActionOptions<{}>;
  expectTypeOf<Extract<Authored, "grantedBy" | "webhookNonce">>().toBeNever();
});
