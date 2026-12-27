// Desktop names its version in Rust, which cannot read the constant of the other programs.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { CLIENT_HEADER, CLIENT_VERSION } from "./commands.ts";

it("Desktop says the same version as the command line", () => {
  const source = readFileSync(new URL("../../desktop/src-tauri/src/transport.rs", import.meta.url), "utf8");
  expect(source).toContain(`("${CLIENT_HEADER}", "desktop/${CLIENT_VERSION}")`);
});
