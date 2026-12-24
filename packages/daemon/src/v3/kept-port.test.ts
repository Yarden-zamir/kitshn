import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { keptPort } from "./daemon.ts";
import { tempFolder } from "./testkit.ts";

it("a port stays the same across starts, until another program has it (K-637)", async () => {
  const data = tempFolder();
  const first = await keptPort(data, "gate-port");
  expect(await keptPort(data, "gate-port")).toBe(first);
  expect(await keptPort(data, "session-port")).not.toBe(first);
  const other = createServer();
  onTestFinished(() => void other.close());
  await new Promise<void>((done) => other.listen(first, "127.0.0.1", done));
  const next = await keptPort(data, "gate-port");
  expect(next).not.toBe(first);
  expect(Number(readFileSync(join(data, "gate-port"), "utf8"))).toBe(next);
  expect(await keptPort(data, "gate-port")).toBe(next);
  // A start that broke off can leave an empty file.
  writeFileSync(join(data, "gate-port"), "");
  expect(await keptPort(data, "gate-port")).toBeGreaterThan(0);
});
