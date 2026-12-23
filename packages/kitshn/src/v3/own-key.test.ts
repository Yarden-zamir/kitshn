// A key that lies only on the card of the app (issue 790), from the recipe of the guide to the env of the app: the real
// CLI against the real store ops of the Worker, over rows in memory. The recipe line and the command come from the
// guide, so a guide that shows something else than what works fails here.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { fakeKitshn, refuse, run, type FakeKitshn } from "./testkit.ts";

const GUIDE = readFileSync(new URL("../../../../docs/user/agent-guide.md", import.meta.url), "utf8");
const [, SHOP, KEY] = /kitshn vault set (\S+) (\S+)/.exec(GUIDE)!;
const ENV = /# In the recipe: (env: .+)/.exec(GUIDE)![1]!;
// By its URL, so that this package is not checked with the types of the Worker.
const { storeOps } = (await import(
  new URL("../../../edge/src/v3/plugins/stores.testkit.ts", import.meta.url).href
)) as {
  storeOps(cardId: string, env: object): (name: string, input: unknown) => Promise<unknown>;
};
const VALUE = "sk_test_from_the_card";

let dir: string;
let server: FakeKitshn;
let out: string[];
let err: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-own-key-"));
  writeFileSync(join(dir, "compose.yaml"), "services: { web: { image: nginx } }\n");
  [out, err] = [[], []];
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server?.close();
});

/** One kitshn for the whole test, so a key that one command sets is there for the next one. */
async function kitshn() {
  const ops = storeOps(SHOP!, { [KEY!]: { kind: "secret" } });
  let deployed = false;
  server = await fakeKitshn(async ({ path, input }) => {
    const name = path.replace("/op/", "");
    if (/^(stores|secrets|values)\./.test(name)) return run(await ops(name, input));
    if (name === "deploy.context")
      return run({
        zone: "example.com",
        zones: ["example.com"],
        rooms: [],
        members: [],
        stores: {},
        plugins: {},
        trustedOwners: [],
      });
    if (name === "deploy.ensure_card")
      return run({ cardId: SHOP, created: !deployed, placeId: null, roomId: null, skipped: [] });
    if (name === "state.read")
      return run({
        places: [],
        rooms: [],
        cards: [{ id: SHOP, name: SHOP, placeId: null, capabilities: {} }],
        myAsks: [],
        asksToAnswer: [],
      });
    if (name === "subscriptions.list") return run({ subscriptions: [] });
    if (name === "deploy.recipe_read") return refuse("no stored recipe", "not-found");
    if (name === "compose.deploy") deployed = true;
    return run({});
  });
  return (argv: string[], stdin = "") => {
    [out, err] = [[], []];
    return runCli(argv, {
      env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", GITHUB_REPOSITORY: "o/shop" },
      cwd: dir,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      write: () => {},
      stdin: async () => stdin,
    });
  };
}
const inputs = (name: string) =>
  server.calls.filter((call) => call.path === `/op/${name}`).map((call) => call.input);
const recipe = (options = "") =>
  writeFileSync(
    join(dir, "kitshn.recipe.ts"),
    `import { defineApps, compose, secret } from "kitshn";
export default defineApps({ shop: compose({ ${options} file: "compose.yaml", hostname: "shop", ${ENV} }) });
`,
  );

it("the guide shows the short form, and names the card only for a key that is shared", () => {
  expect(ENV).toBe(`env: { ${KEY}: secret.string() }`);
  expect(GUIDE).toMatch(/`secret\.string\(\{ from: "<card>" \}\)` only for a key that several apps share/);
});

it("names the missing key of a new app with the way to give it, and the next deploy gives it to the app", async () => {
  const cli = await kitshn();
  recipe();
  // The first deploy makes the card, whose ID nobody has to know.
  expect(await cli(["deploy"])).toBe(EXIT.failed);
  const refusal = err.join("\n");
  expect(refusal).toContain(`${KEY} is missing.`);
  expect(refusal).toContain(`then deploy again: ${server.url}/#card/${SHOP}`);
  const command = `kitshn vault set ${SHOP} ${KEY}`;
  expect(refusal).toContain(command);
  expect(inputs("compose.deploy")).toEqual([]);

  // The command of the refusal, as it stands there.
  expect(await cli(command.split(" ").slice(1), VALUE), err.join("\n")).toBe(EXIT.ok);
  expect(await cli(["deploy"]), err.join("\n")).toBe(EXIT.ok);
  expect(inputs("compose.deploy")).toMatchObject([{ cardId: SHOP, env: { [KEY!]: VALUE } }]);
  expect([...out, ...err].join("\n")).not.toContain(VALUE);
});

it("check --server names the card of the app as the place of the key, never the value", async () => {
  const cli = await kitshn();
  // Before a first deploy there is no card to check.
  recipe();
  expect(await cli(["check", "--server", server.url])).toBe(EXIT.ok);
  expect(out.join("\n")).toContain(`shop: not checked yet: ${KEY}.`);

  recipe(`card: ${JSON.stringify(SHOP)},`);
  expect(await cli(["check", "--server", server.url])).toBe(EXIT.failed);
  expect(out.join("\n")).toContain(`shop.env.${KEY}: missing`);
  expect(await cli(["vault", "set", SHOP!, KEY!], VALUE), err.join("\n")).toBe(EXIT.ok);
  expect(await cli(["check", "--server", server.url]), [...out, ...err].join("\n")).toBe(EXIT.ok);
  expect(out).toContain(`shop.env.${KEY}: valid (${SHOP}.${KEY}, the card of the app)`);
  expect([...out, ...err].join("\n")).not.toContain(VALUE);
});
