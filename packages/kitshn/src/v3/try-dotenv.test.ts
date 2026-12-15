import { expect, it } from "vitest";
import { dotenvFile, dotenvValues, invalidAssignments } from "../../../core/test/dotenv-fixtures.ts";
import { localValues } from "./try.ts";

it("reads the same .env.local values as map imports and keeps command-line overrides literal", () => {
  expect(localValues(dotenvFile, [])).toEqual(dotenvValues);
  expect(localValues(dotenvFile, ["COLOR=red#orange"]).COLOR).toBe("red#orange");
});

it("rejects unsupported assignments without repeating private text", () => {
  for (const invalid of invalidAssignments) {
    expect(() => localValues("OK=yes\n" + invalid, [])).toThrow(
      /^Check \.env\.local for invalid KEY=VALUE assignments or unclosed quotes \(1 found\)\.$/,
    );
  }
  expect(() => localValues(null, ["private-text"])).toThrow(/^--env takes KEY=VALUE\.$/);
});
