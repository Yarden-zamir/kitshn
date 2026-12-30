// @vitest-environment node
// Guards that hot UI components keep compiling under React Compiler (babel-plugin-react-compiler) with no bailouts.
import { transformAsync } from "@babel/core";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const compilerPlugin = require.resolve("babel-plugin-react-compiler");

const HOT_FILES = [
  "src/app/App.tsx",
  "src/rooms/RoomsMap.tsx",
  "src/rooms/RoomCard.tsx",
  "src/map-views/frame.tsx",
  "src/map-views/given.tsx",
  "src/map-views/member-drag.tsx",
  "src/map-views/page.ts",
  "src/map-views/pages.ts",
  "src/map-views/ListView.tsx",
  "src/rooms/AccessMatrix.tsx",
  "src/rooms/store.ts",
  "src/rooms/GroupPanel.tsx",
  "src/primitives/Button.tsx",
  "src/primitives/Segmented.tsx",
  "src/primitives/Tag.tsx",
  "src/primitives/Field.tsx",
  "src/panels/SettingsPanel.tsx",
  "src/app/ViewNav.tsx",
  "src/views/ActivityView.tsx",
  "src/views/LiveNow.tsx",
  "src/views/HealthView.tsx",
  "src/views/IssueAction.tsx",
  "src/views/Problems.tsx",
  "src/views/UsageSection.tsx",
  "src/rooms/CardUsage.tsx",
] as const;

interface CompilerEvent {
  readonly kind: string;
  readonly fnName?: string | null;
  readonly detail?: { readonly reason?: string; readonly options?: { readonly reason?: string } };
}

describe("React Compiler", () => {
  it.each(HOT_FILES)(
    "compiles %s without bailouts",
    async (rel) => {
      const uiRoot = resolve(import.meta.dirname, "../..");
      const bailouts: string[] = [];
      const file = resolve(uiRoot, rel);
      const events: CompilerEvent[] = [];
      await transformAsync(readFileSync(file, "utf8"), {
        filename: file,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            compilerPlugin,
            {
              panicThreshold: "none",
              logger: {
                logEvent(_filename: string | null, event: CompilerEvent) {
                  events.push(event);
                },
              },
            },
          ],
        ],
      });
      const failed = events.filter((event) => event.kind !== "CompileSuccess");
      for (const event of failed) {
        const reason = event.detail?.reason ?? event.detail?.options?.reason ?? event.kind;
        bailouts.push(`${rel}: ${reason}`);
      }
      expect(
        events.some((event) => event.kind === "CompileSuccess"),
        `${rel} should have at least one compiled function`,
      ).toBe(true);
      expect(bailouts).toEqual([]);
    },
    30_000,
  );
});
