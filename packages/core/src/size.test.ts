import { expect, it } from "vitest";
import { memoryText, storageText } from "./size.ts";

it.each([
  [0, "0 B"],
  [999, "999 B"],
  [1000, "1 KB"],
  [1449, "1.4 KB"],
  [999_949, "999.9 KB"],
  [999_950, "1 MB"],
  [250e6, "250 MB"],
  [512e9, "512 GB"],
  [5000e12, "5000 TB"],
])("writes %d bytes of storage as %s", (bytes, text) => {
  expect(storageText(bytes)).toBe(text);
});

it.each([
  [1023, "1023 B"],
  [1024, "1 KiB"],
  [256 * 1024 ** 2, "256 MiB"],
  [1024 ** 3 - 1, "1 GiB"],
  [9.5 * 1024 ** 3, "9.5 GiB"],
  [16 * 1024 ** 3, "16 GiB"],
])("writes %d bytes of memory as %s", (bytes, text) => {
  expect(memoryText(bytes)).toBe(text);
});
