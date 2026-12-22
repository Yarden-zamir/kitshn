import { expect, it } from "vitest";
import { bytesText } from "./bytes.ts";

it.each([
  [0, "0 B"],
  [999, "999 B"],
  [1000, "1 KB"],
  [1449, "1.4 KB"],
  [100 * 1024, "102.4 KB"],
  [999_949, "999.9 KB"],
  [999_950, "1 MB"],
  [250e6, "250 MB"],
  [16 * 1024 ** 3, "17.2 GB"],
  [5000e12, "5000 TB"],
])("writes %d bytes as %s", (bytes, text) => {
  expect(bytesText(bytes)).toBe(text);
});
