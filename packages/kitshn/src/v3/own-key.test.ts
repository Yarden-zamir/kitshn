// A key that lies only on the card of the app (issue 790), from the recipe of the guide to the env of the app: the real
// CLI against the real store ops of the Worker, over rows in memory. The recipe line and the command come from the
// guide, so a guide that shows something else than what works fails here.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { BuiltinOutput } from "@kitshn/core/client";
import { GRANT, machine } from "./machine.testkit.ts";
import { fakeKitshn, refuse, run, type FakeKitshn } from "./testkit.ts";

const bundles = machine();
const GUIDE = readFileSync(new URL("../../../../docs/user/agent-guide.md", import.meta.url), "utf8");
const [, SHOP, KEY] = /kitshn vault set (\S+) (\S+)/.exec(GUIDE)!;
const ENV = /# In the recipe: (env: .+)/.exec(GUIDE)![1]!;
// By its URL, so that this package is not checked with the types of the Worker.
const { storeOps, ensuredCard } = (await import(
  new URL("../../../edge/src/v3/plugins/stores.testkit.ts", import.meta.url).href
)) as {
  storeOps(
    cardId: string,
    env: object,
    params?: readonly string[],
  ): (name: string, input: unknown) => Promise<unknown>;
  ensuredCard(
    repo: { id: string; name: string } | null,
    key: string,
  ): { cardId: string; refusal?: undefined } | { cardId?: undefined; refusal: string };
};
const REPO = { id: "4242", name: "o/shop" };
/** The card that the server makes for the app `shop` of the repo; its name is that of the app. */
const CARD = ensuredCard(REPO, SHOP!).cardId!;
const VALUE = "sk_test_from_the_card";

// Each command runs the recipe in a process of its own, which takes long on a busy runner.
vi.setConfig({ testTimeout: 30_000 });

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

const SNAPSHOT = {
  source: { commit: null, sha256: "a".repeat(64) },
  inputs: {
    zone: "example.com",
    zones: ["example.com"],
    repo: { owner: "o", name: "shop", slug: "shop" },
  },
  apps: {},
  cards: { [SHOP!]: CARD },
  at: 1,
};

/**
 * One kitshn for the whole test, so a key that one command sets is there for the next one. `inActions`: the calls come
 * from a run of the repo, whose token names it. `params`: those of the last deploy, which the server stores.
 */
async function kitshn({ inActions = true, params = [] as readonly string[] } = {}) {
  const env = { [KEY!]: { kind: "secret" } };
  const ops = storeOps(CARD, env, params);
  let made = !inActions;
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
    if (name === "deploy.ensure_card") {
      const found = ensuredCard(inActions ? REPO : null, (input as { key: string }).key);
      if (found.refusal !== undefined) return refuse(found.refusal, "invalid");
      const created = !made;
      made = true;
      const answer: BuiltinOutput<"deploy.ensure_card"> = {
        cardId: found.cardId,
        created,
        placeId: "box",
        roomId: created ? "apps" : null,
        skipped: [],
      };
      return run(answer);
    }
    if (name === "state.read")
      return run({
        places: [],
        rooms: [],
        cards: [{ id: CARD, name: SHOP, placeId: "box", capabilities: {} }],
        myAsks: [],
        asksToAnswer: [],
      });
    if (name === "deploy.start") return GRANT;
    if (name === "subscriptions.list") return run({ subscriptions: [] });
    if (name === "deploy.recipe_read")
      return params.length === 0
        ? refuse("no stored recipe", "not-found")
        : run({ repoId: REPO.id, repo: REPO.name, current: { ...SNAPSHOT, params }, previous: null });
    return run({});
  });
  return (argv: string[], stdin = "", more: Record<string, string> = {}) => {
    [out, err] = [[], []];
    return runCli(argv, {
      env: {
        KITSHN_SERVER: server.url,
        KITSHN_TOKEN: "id:secret",
        GITHUB_REPOSITORY: REPO.name,
        ...(inActions ? { GITHUB_ACTIONS: "true" } : {}),
        ...more,
      },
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
/** What a person reads: the runner of GitHub takes the lines that mask a value out of the log. */
const shown = () => [...out, ...err].filter((line) => !line.startsWith("::add-mask::")).join("\n");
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
  // The first deploy in GitHub Actions makes the card, whose ID nobody has to know.
  expect(await cli(["deploy"])).toBe(EXIT.failed);
  const refusal = err.join("\n");
  expect(refusal).toContain(`${KEY} is missing.`);
  expect(refusal).toContain(`then deploy again: ${server.url}/#card/${CARD}`);
  const command = `kitshn vault set ${CARD} ${KEY}`;
  expect(refusal).toContain(command);
  expect(inputs("deploy.start")).toEqual([]);

  // The command of the refusal, as it stands there.
  expect(await cli(command.split(" ").slice(1), VALUE), err.join("\n")).toBe(EXIT.ok);
  expect(await cli(["deploy"]), err.join("\n")).toBe(EXIT.ok);
  expect(inputs("deploy.start")).toMatchObject([{ cardId: CARD, bundle: { envNames: [KEY] } }]);
  expect(bundles).toMatchObject([{ env: { [KEY!]: VALUE } }]);
  expect(shown()).not.toContain(VALUE);
});

it("check --server names the card of the app as the place of the key, never the value", async () => {
  const cli = await kitshn();
  // Before a first deploy there is no card to check.
  recipe();
  expect(await cli(["check", "--server", server.url])).toBe(EXIT.ok);
  expect(out.join("\n")).toContain(`shop: not checked yet: ${KEY}.`);

  recipe(`card: ${JSON.stringify(CARD)},`);
  expect(await cli(["check", "--server", server.url])).toBe(EXIT.failed);
  expect(out.join("\n")).toContain(`shop.env.${KEY}: missing`);
  expect(await cli(["vault", "set", SHOP!, KEY!], VALUE), err.join("\n")).toBe(EXIT.ok);
  expect(await cli(["check", "--server", server.url]), [...out, ...err].join("\n")).toBe(EXIT.ok);
  expect(out).toContain(`shop.env.${KEY}: valid (${CARD}.${KEY}, the card of the app)`);
  expect(shown()).not.toContain(VALUE);
});

it("the guide says that a deploy from a laptop needs card, which the server and the CLI say too", async () => {
  const cli = await kitshn({ inActions: false });
  recipe();
  expect(await cli(["deploy"])).toBe(EXIT.failed);
  const refusal = err.join("\n");
  expect(refusal).toContain("This deploy runs outside GitHub Actions");
  expect(refusal).toContain("set card in kitshn.recipe.ts");
  expect(GUIDE).toContain("From a laptop, `kitshn deploy` needs a Card that exists: name it with `card`");
  // With it, the first missing key gets the same help, and the command of the guide works with the name of the card.
  recipe(`card: ${JSON.stringify(CARD)},`);
  expect(await cli(["deploy"])).toBe(EXIT.failed);
  expect(err.join("\n")).toContain(`kitshn vault set ${CARD} ${KEY}`);
  expect(await cli(["vault", "set", SHOP!, KEY!], VALUE), err.join("\n")).toBe(EXIT.ok);
  expect(await cli(["deploy"]), err.join("\n")).toBe(EXIT.ok);
  expect(inputs("deploy.start")).toMatchObject([{ cardId: CARD, bundle: { envNames: [KEY] } }]);
  expect(bundles).toMatchObject([{ env: { [KEY!]: VALUE } }]);
});

it("check --server says that a param of the workflow wins over the card, also from a laptop", async () => {
  const cli = await kitshn({ params: [KEY!] });
  recipe();
  expect(await cli(["vault", "set", SHOP!, KEY!], VALUE), err.join("\n")).toBe(EXIT.ok);
  const line = `shop.env.${KEY}: given – KITSHN_${KEY} of the workflow gives it, so ${KEY} of ${CARD} is not used: remove the parameter to take it from the card`;
  // It sees no params, so the names of the last deploy stand in.
  expect(await cli(["check", "--server", server.url]), [...out, ...err].join("\n")).toBe(EXIT.ok);
  expect(out).toContain(line);
  // A run that sees the params says what this deploy will do. It sends their names only and keeps the file.
  const params = join(dir, "params.json");
  const checked = (secrets: object) => {
    writeFileSync(params, JSON.stringify({ vars: {}, secrets }));
    return cli(["check", "--server", server.url], "", { KITSHN_PARAMS_JSON: params });
  };
  expect(await checked({ [`KITSHN_${KEY}`]: "param-value" })).toBe(EXIT.ok);
  expect(out).toContain(line);
  expect(existsSync(params)).toBe(true);
  expect(await checked({})).toBe(EXIT.ok);
  expect(out).toContain(`shop.env.${KEY}: valid (${CARD}.${KEY}, the card of the app)`);
  expect(JSON.stringify(inputs("stores.check"))).not.toContain("param-value");
  expect(shown()).not.toContain("param-value");
});

it("check --server fails on a param whose value breaks the rules, which only this run can see", async () => {
  const cli = await kitshn();
  writeFileSync(
    join(dir, "kitshn.recipe.ts"),
    `import { defineApps, compose, secret } from "kitshn";
export default defineApps({ shop: compose({ card: "${CARD}", file: "compose.yaml", hostname: "shop", env: { ${KEY}: secret.string({ minLength: 20 }) } }) });
`,
  );
  const params = join(dir, "params.json");
  writeFileSync(params, JSON.stringify({ vars: {}, secrets: { [`KITSHN_${KEY}`]: "short-value" } }));
  expect(await cli(["check", "--server", server.url], "", { KITSHN_PARAMS_JSON: params })).toBe(EXIT.failed);
  expect(err.join("\n")).toContain(`KITSHN_${KEY} needs at least 20 characters, has 11`);
  expect(shown()).not.toContain("short-value");
});
