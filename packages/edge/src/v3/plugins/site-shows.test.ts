import { said, type AskNames } from "@kitshn/core";
import type { ActiveConfig } from "@kitshn/core/active-site";
import { expect, it } from "vitest";
import { siteFeatures } from "./site-shows.ts";

const names = { card: (id: string) => said`${id}`, config: () => null } as unknown as AskNames;
const lines = (uploads: ActiveConfig["uploads"]) =>
  siteFeatures.lines(uploads === undefined ? {} : { uploads }, { cardId: "site" } as never, names);
const KEEPS = "Uploads · Photos and videos of visitors keep the place where they were taken.";
const REMOVES =
  "Uploads · kitshn removes the place where they were taken from photos and videos of visitors.";

it("says on the first screen that visitors' photos keep their place, and in Details that kitshn removes it", () => {
  expect(lines({ enabled: true, keepLocation: true })).toContainEqual({ text: KEEPS, kind: "decides" });
  for (const uploads of [{ enabled: true }, { enabled: true, keepLocation: false }]) {
    expect(lines(uploads)).toContainEqual({ text: REMOVES, kind: "detail" });
    expect(lines(uploads).map(({ text }) => text)).not.toContain(KEEPS);
  }
  for (const uploads of [undefined, { enabled: false, keepLocation: true }])
    expect(
      lines(uploads)
        .map(({ text }) => text)
        .join(),
    ).not.toMatch(/place/);
});
