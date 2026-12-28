// Loads each file of the kernel alone. Two files that load each other work or fail by which one comes first, so most
// tests do not notice, and the Worker could fail at its start.
import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { resolve } from "node:path";

const FOLDER = "packages/edge/src/v3/kernel";
const files = globSync(`${FOLDER}/*.ts`).filter((file) => !/\.(?:test|d)\.ts$/.test(file));
/** Cloudflare gives this module only inside of a Worker. */
const WORKERS = `import { plugin } from "bun";
plugin({ name: "workers", setup: (build) => void build.module("cloudflare:workers", () => ({
  exports: { DurableObject: class {}, WorkerEntrypoint: class {}, env: {} }, loader: "object" })) });`;

const load = (file: string) =>
  new Promise<string | null>((done, fail) => {
    const code = `${WORKERS}\nawait import(${JSON.stringify(resolve(file))});`;
    const child = spawn("bun", ["-e", code], { stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    child.stderr.on("data", (part) => (said += String(part)));
    child.on("error", fail);
    child.on("close", (exit) => {
      const why = /^.*Error.*$/m.exec(said)?.[0] ?? said.slice(0, 200);
      done(exit === 0 ? null : `${file}: ${why}`);
    });
  });

if (files.length === 0) throw new Error(`No file in ${FOLDER}.`);
const waiting = [...files];
const problems: string[] = [];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let file = waiting.pop(); file !== undefined; file = waiting.pop()) {
      const problem = await load(file);
      if (problem !== null) problems.push(problem);
    }
  }),
);
if (problems.length > 0) {
  console.error(problems.sort().join("\n"));
  console.error(`${problems.length} files do not load alone. Two files probably load each other.`);
  process.exit(1);
}
console.log(`Loaded ${files.length} files of the kernel, each alone.`);
