import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, fakeKitshn, run } from "../../../kitshn/src/v3/testkit.ts";
import { tempFolder } from "./testkit.ts";

// Nested `bun --bun` runs can leave multiple node shims, including links to other Bun installs.
const runtimePath = process.env["PATH"]
  ?.split(delimiter)
  .filter((dir) => {
    const node = join(dir, process.platform === "win32" ? "node.exe" : "node");
    return !existsSync(node) || !/^bun(\.exe)?$/i.test(basename(realpathSync(node)));
  })
  .join(delimiter);
export const isolatedEnv = (home: string) => ({
  PATH: runtimePath,
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: home,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

// Run the npm package's build script without writing to the workspace's dist directory.
export function buildCli(folder: string, cli: string) {
  const root = fileURLToPath(new URL("../../../kitshn/", import.meta.url));
  const cwd = join(folder, "packages", "kitshn");
  mkdirSync(join(cwd, "scripts"), { recursive: true });
  for (const file of [
    "scripts/build.ts",
    "scripts/build.bun.ts",
    "scripts/recipe-defines.ts",
    "package.json",
    "tsconfig.json",
    "tsconfig.build.json",
    "tsconfig.discovery.json",
    "../../tsconfig.base.json",
  ])
    copyFileSync(join(root, file), join(cwd, file));
  for (const dir of ["node_modules", "src", "skill"])
    symlinkSync(join(root, dir), join(cwd, dir), "junction");
  symlinkSync(join(root, "../core"), join(cwd, "../core"), "junction");
  execFileSync("node", ["scripts/build.ts"], { cwd, env: isolatedEnv(folder), timeout: 45_000 });
  copyFileSync(join(cwd, "dist", "kitshn.mjs"), cli);
}

export async function invoke(
  executable: string[],
  command: string | readonly string[],
  identity: "token" | "offline" | "invalid" = "token",
) {
  const cwd = tempFolder();
  mkdirSync(join(cwd, "dist"));
  writeFileSync(join(cwd, "dist", "index.html"), "example");
  writeFileSync(
    join(cwd, "kitshn.recipe.ts"),
    `
    import { writeFileSync } from "node:fs";
    import { defineApps, site } from "kitshn";
    writeFileSync("evaluated", "");
    export default defineApps({
      web: site({ card: "web", output: "dist" }),
      docs: site({ card: "docs", output: "dist" }),
    });
  `,
  );
  const server = await fakeKitshn(({ path, input }) => {
    if (path === "/op/deploy.context")
      return run({
        zone: "example.com",
        zones: ["example.com"],
        rooms: [],
        members: [],
        stores: {},
        plugins: {},
        trustedOwners: ["7"],
      });
    if (
      path === "/mcp" &&
      typeof input === "object" &&
      input &&
      "method" in input &&
      input.method === "tools/list"
    )
      return {
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: { tools: [{ name: "state.read", _meta: { "kitshn.com/passive": 1 } }] },
        },
      };
    if (
      path === "/op/state.read" &&
      typeof input === "object" &&
      input &&
      "_passive" in input &&
      input._passive === true
    )
      return run({
        viewer: { memberId: "alex", name: "Alex" },
        cards: [
          {
            id: "groceries",
            name: "Shopping",
            look: "compose",
            capabilities: {
              actions: {
                config: {
                  search: {
                    title: "Find food",
                    level: "use",
                    params: { area: { type: "enum", values: ["produce", "dairy"] } },
                  },
                },
              },
            },
          },
        ],
      });
    if (path === "/op/state.read") return run({ places: [{ placeId: "place-1", name: "box" }] });
    if (path === "/mcp")
      return { json: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "mock" }] } } };
    // Stop at the first write for each app. No upload, job or session follows the Ask.
    return ask("sample");
  });
  try {
    const args = typeof command === "string" ? command.split(" ") : command;
    // An early identity lookup fails for a missing file on the daemon or an unpaired attestation on Node.
    const invalid =
      executable[0] === "node" ? { KITSHN_ATTEST: "no-token" } : { KITSHN_ATTEST_FILE: join(cwd, "missing") };
    const child = Bun.spawn([...executable, ...args], {
      cwd,
      env: {
        ...isolatedEnv(cwd),
        GITHUB_REPOSITORY: "o/repo",
        GITHUB_REPOSITORY_OWNER_ID: "7",
        ...(identity === "offline" ? {} : { KITSHN_SERVER: server.url }),
        ...(identity === "token" ? { KITSHN_TOKEN: "id:secret" } : invalid),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    const calls = server.calls.map(({ path, input }) => ({ path, input }));
    return { code, stdout, stderr, calls, evaluated: existsSync(join(cwd, "evaluated")) };
  } finally {
    await server.close();
  }
}
