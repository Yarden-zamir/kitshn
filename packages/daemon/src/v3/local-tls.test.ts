import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const run = async (fixture: string) => {
  const file = fileURLToPath(new URL(fixture, import.meta.url));
  const child = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
  const [code, problem] = await Promise.all([child.exited, child.stderr.text()]);
  expect(code, problem).toBe(0);
};

it("sends no byte to a machine with another certificate, whatever a variable says", async () => {
  await run("./local-tls.fixture.ts");
}, 60_000);
