// A request shows every input of its call. Each operation says in its contract where each input stands, and this walks
// all of them. The compiler checks the same for each contract that spells its input (`Shows`).
import {
  inputLines,
  placeholdersOf,
  said,
  statsOps,
  type AnyShows,
  type AskNames,
  type AskTemplate,
} from "@kitshn/core";
import { Schema, SchemaAST } from "effect";
import { describe, expect, it } from "vitest";
import { contracts } from "../../../scripts/operations.ts";

interface Contract {
  readonly input: Schema.Top;
  readonly ask?: AskTemplate;
  readonly shows?: AnyShows;
  readonly ownScreen?: string;
  readonly after?: unknown;
  readonly gate?: string;
}
const all = contracts({} as never).all as unknown as Readonly<Record<string, Contract>>;
/** Each operation that can raise a request, as in `op-words.test.ts`. The gate of a stats op says that it only reads. */
const asking = Object.entries(all).filter(
  ([name, op]) => op.after !== undefined || op.gate === "handler" || Object.hasOwn(statsOps, name),
);

/** The names of the inputs, of every form that an input takes. */
function inputsIn(ast: SchemaAST.AST): readonly string[] {
  if (SchemaAST.isSuspend(ast)) return inputsIn(ast.thunk());
  if (SchemaAST.isUnion(ast)) return ast.types.flatMap(inputsIn);
  if (SchemaAST.isObjects(ast)) return ast.propertySignatures.map(({ name }) => String(name));
  return [];
}
const fieldsOf = (op: Contract) => [...new Set(inputsIn(Schema.toType(op.input).ast))].sort();

/** Names that no reader could mistake: the id of each thing in angle brackets. */
const NAMES: AskNames = {
  card: (id) => said`${id}`,
  room: (id) => said`${id}`,
  member: (id) => said`${id}`,
  open: () => true,
  config: () => null,
  previousRelease: () => "20261221100000-abc1234",
  backupTime: () => Date.UTC(2026, 11, 21, 10),
};

/** Text that names the place it stands at, and tries to look like the page itself. */
const hostile = (path: string) => `<<${path}>>\n" Access for 1 hour. {"a":true}`;
const PLAIN: Readonly<Record<string, string>> = { "site.go_back.to": "2026-01-31T10:05:00Z" };
/** An address has rules of its own (`addressText`), so it needs the form of one. The path of a hook is one too. */
const ADDRESS = /\.(url|baseUrl|detailsUrl|hooks\{\}\.value\.target\.path)$/;
const PRIVATE = "part-that-nobody-may-read";
const TURNS = 30;
/** A number that differs by place and by turn, and is the same each time. */
const pick = (path: string, turn: number) => {
  let hash = 2166136261;
  for (const char of `${path} ${turn}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return hash >>> 8;
};
/** A value of every form. `turn` picks the member of each union, each switch, and whether an optional input is there. */
function sample(ast: SchemaAST.AST, path: string, turn: number): unknown {
  if (SchemaAST.isSuspend(ast)) return sample(ast.thunk(), path, turn);
  if (SchemaAST.isUnion(ast)) return sample(ast.types[pick(path, turn) % ast.types.length]!, path, turn);
  if (SchemaAST.isLiteral(ast)) return ast.literal;
  if (SchemaAST.isNull(ast)) return null;
  if (SchemaAST.isUndefined(ast)) return undefined;
  if (SchemaAST.isBoolean(ast)) return pick(path, turn) % 2 === 0;
  if (SchemaAST.isNumber(ast)) return 7;
  if (SchemaAST.isArrays(ast))
    return [...ast.elements, ...ast.rest].map((each) => sample(each, `${path}[]`, turn));
  if (SchemaAST.isObjects(ast))
    return Object.fromEntries([
      ...ast.propertySignatures.flatMap(({ name, type }) =>
        SchemaAST.isOptional(type) && turn > TURNS - 4
          ? []
          : [[name, sample(type, `${path}.${String(name)}`, turn)]],
      ),
      ...ast.indexSignatures.map(({ type }) => [hostile(`${path}{}`), sample(type, `${path}{}.value`, turn)]),
    ]);
  return (
    PLAIN[path] ?? (ADDRESS.test(path) ? `https://n:${PRIVATE}@a.example.com/b?c=${PRIVATE}` : hostile(path))
  );
}

describe("the page of a request", () => {
  it("has a place for each input of each operation that can ask", () => {
    expect(asking.length).toBeGreaterThan(130);
    const wrong = asking.flatMap(([name, op]) => {
      if (op.ownScreen !== undefined) return [];
      const placed = Object.keys(op.shows ?? {}).sort();
      const fields = fieldsOf(op);
      return JSON.stringify(placed) === JSON.stringify(fields)
        ? []
        : [
            {
              name,
              missing: fields.filter((field) => !placed.includes(field)),
              unknown: placed.filter((field) => !fields.includes(field)),
            },
          ];
    });
    expect(wrong).toEqual([]);
  });

  it("leaves an input out, or a whole operation, only with a reason", () => {
    for (const [name, op] of asking) {
      if (op.gate === "handler") expect(op.ownScreen, name).toMatch(/\.$/);
      else expect(op.ownScreen, name).toBeUndefined();
      for (const [field, place] of Object.entries(op.shows ?? {}))
        if (place.at === "out") expect(place.why, `${name} ${field}`).toMatch(/^(kitshn|[A-Z]).{15,}\.$/);
    }
  });

  it("names what its text calls by another name", () => {
    for (const [name, op] of asking)
      for (const [field, place] of Object.entries(op.shows ?? {}))
        if ("as" in place && place.as !== undefined && place.as !== "")
          expect(placeholdersOf(op.ask!.text), `${name} ${field}`).toContain(place.as);
  });

  // Each text of the caller tries to pose as a line of kitshn, and each switch, number and form gets its turn.
  it.each(asking.filter(([, op]) => op.shows !== undefined))("says each input of %s in words", (name, op) => {
    for (let turn = 0; turn < TURNS; turn++) {
      const value = sample(Schema.toType(op.input).ast, name, turn);
      for (const titled of [true, false]) {
        const lines = inputLines({ shows: op.shows!, ask: op.ask }, value, NAMES, titled);
        // The same call gives the same request.
        expect(inputLines({ shows: op.shows!, ask: op.ask }, value, NAMES, titled)).toEqual(lines);
        for (const { text } of lines) {
          expect(text).toMatch(/^(kitshn|[A-Z])/);
          expect(text).not.toContain(PRIVATE);
          const words = text.replace(/"(?:[^"\\]|\\.)*"/g, "TEXT");
          // No text of the caller, no JSON, no switch, no gap.
          expect(words).not.toMatch(/Access for|\n|[{}]|undefined|\[object|: (true|false)|NaN|Infinity/);
          expect(words).not.toMatch(/: *$/);
        }
      }
    }
  });

  it("shows each text, and each name that the caller made up, or says why not", () => {
    const silent = asking.flatMap(([name, op]) => {
      if (op.shows === undefined) return [];
      const seen = new Set<string>();
      const sent = new Set<string>();
      for (let turn = 0; turn < TURNS; turn++) {
        const value = sample(Schema.toType(op.input).ast, name, turn);
        for (const [, path] of JSON.stringify(value).matchAll(/<<(.*?)>>/g)) sent.add(path!);
        for (const { text } of inputLines({ shows: op.shows, ask: op.ask }, value, NAMES, true))
          for (const [, path] of text.matchAll(/<<(.*?)>>/g)) seen.add(path!);
      }
      // A whole input that is left out has its reason in the contract.
      const spoken = Object.keys(op.shows).filter((key) => "lines" in op.shows![key]!);
      return [...sent].filter(
        (path) =>
          !seen.has(path) &&
          spoken.some(
            (key) =>
              path.startsWith(`${name}.${key}`) && !/^\w/.test(path.slice(name.length + 1 + key.length)),
          ),
      );
    });
    expect(silent.sort()).toMatchInlineSnapshot(`
      [
        "actions.configure.actions{}.value.body",
        "actions.configure.actions{}.value.grantedBy",
        "actions.configure.actions{}.value.headers{}.value",
        "actions.configure.actions{}.value.webhookNonce",
        "actions.configure.append{}.value.body",
        "actions.configure.append{}.value.grantedBy",
        "actions.configure.append{}.value.headers{}.value",
        "actions.configure.append{}.value.webhookNonce",
        "card.create.capabilities{}.value{}.value",
        "card.set_capability.config{}.value",
        "card.stage_icon.base64",
        "cf-app.assets_session.manifest",
        "cf-app.assets_upload.jwt",
        "cf-app.deploy.assets.headers",
        "cf-app.deploy.assets.jwt",
        "cf-app.deploy.assets.redirects",
        "cf-app.deploy.module",
        "cf-app.deploy.secrets{}.value",
        "cf-app.deploy.vars{}.value",
        "clipboard.clear.cardId",
        "clipboard.read.cardId",
        "clipboard.write.cardId",
        "clipboard.write.text",
        "compose.deploy.actions{}.value.body",
        "compose.deploy.actions{}.value.grantedBy",
        "compose.deploy.actions{}.value.headers{}.value",
        "compose.deploy.actions{}.value.webhookNonce",
        "compose.deploy.compose",
        "compose.deploy.env{}.value",
        "compose.rollback.env{}.value",
        "deploy.recipe_save.apps{}.value",
        "deploy.recipe_save.cards{}",
        "deploy.recipe_save.inputs.repo.name",
        "deploy.recipe_save.inputs.repo.owner",
        "deploy.start.actions{}.value.body",
        "deploy.start.actions{}.value.grantedBy",
        "deploy.start.actions{}.value.headers{}.value",
        "deploy.start.actions{}.value.webhookNonce",
        "deploy.start.bundle{}.value",
        "exec.run.env{}.value",
        "files.publish.replacement.binding",
        "github.set_check_run.text",
        "proxy.configure.proxy.headers{}.value",
        "secrets.set.value",
        "service.apply.env{}.value",
        "site.configure.active.crons{}.value.payload",
        "site.configure.active.hooks{}.value.grantedBy",
        "site.configure.active.inbound{}.value.grantedBy",
        "site.configure.active.ops{}.value.fixedInput{}.value",
        "site.configure.active.ops{}.value.grantedBy",
        "site.import.snapshot.kv[].key",
        "site.import.snapshot.kv[].scope",
        "site.import.snapshot.kv[].updatedBy",
        "site.import.snapshot.kv[].value",
        "site.import.snapshot.rows[].collection",
        "site.import.snapshot.rows[].createdBy",
        "site.import.snapshot.rows[].data{}",
        "site.import.snapshot.rows[].data{}.value",
        "site.import.snapshot.rows[].id",
        "site.rows_list.where{}.value",
        "site.rows_mutate.data{}.value",
        "site.rows_mutate.patch",
        "site.sql.params{}.value",
        "stores.check.candidate.value",
        "stores.check.env{}.value.default",
        "stores.check.env{}.value.description",
        "stores.check.env{}.value.pattern",
        "stores.check.env{}.value.preview.value",
        "stores.check.env{}.value.value",
        "stores.check.env{}.value.values[]",
        "stores.consumers.candidate.value",
        "stores.env.env{}.value.default",
        "stores.env.env{}.value.description",
        "stores.env.env{}.value.pattern",
        "stores.env.env{}.value.preview.value",
        "stores.env.env{}.value.value",
        "stores.env.env{}.value.values[]",
        "values.set.value",
      ]
    `);
  });
});

/** Each row of the table in https://github.com/Yarden-zamir/kitshn/issues/782, with what its page must say first. */
const ROWS: readonly (readonly [name: string, input: object, says: readonly string[]])[] = [
  [
    "actions.configure",
    { actions: { sync: { title: "Sync", level: "use", run: ["bin/sync", "--all"], service: "web" } } },
    [
      "Action sync runs in the service web, in its own folder. Whoever may use the app can start it. Command: bin/sync --all",
    ],
  ],
  [
    "actions.configure",
    { actions: { sync: { title: "Sync", level: "use", run: ["bin/sync"], cwd: "/srv/shop" } } },
    [
      "Action sync runs on the machine itself, in the folder /srv/shop. Whoever may use the app can start it. Command: bin/sync",
    ],
  ],
  [
    "actions.configure",
    { append: { sync: { title: "Sync", level: "use", run: ["bin/sync"] } } },
    [
      "Action sync runs on the machine itself, in the home folder. Whoever may use the app can start it. Command: bin/sync",
    ],
  ],
  [
    "actions.configure",
    {
      append: {
        ping: {
          title: "Ping",
          level: "use",
          kind: "http",
          url: "https://me:s3cret@a.example.com/b?key=s3cret&s3cret",
        },
      },
    },
    [
      "Action ping calls an address from kitshn. Whoever may use the app can start it. Call: GET https://(hidden)@a.example.com/b?key=(hidden)&(hidden)",
    ],
  ],
  [
    "site.configure",
    {
      active: {
        hooks: { pay: { target: { kind: "card", cardId: "bank", path: "/in?key=s3cret", method: "PUT" } } },
      },
    },
    ["Hook pay: Whoever may use the app can make it send a PUT to bank at the path /in?key=(hidden)"],
  ],
  ["exec.run", { argv: ["ls"], cwd: "/srv" }, ["Runs on the machine itself, in the folder /srv"]],
  ["exec.run", { argv: ["ls"], cwd: null }, ["Runs on the machine itself, in the home folder"]],
  [
    "service.apply",
    { command: ["node", "a b.js"], hostnames: ["a.example.com"], env: { TOKEN: "s3cret" } },
    ['Command: node "a b.js"', "Address: a.example.com", "Variables (values hidden): TOKEN"],
  ],
  [
    "service.publish",
    { command: ["node", "server.js"], hostnames: ["a.example.com"], key: "k" },
    ["Command: node server.js", "Address: a.example.com"],
  ],
  [
    "github.link_repo",
    { repo: "example/shop", previewTrust: "strict", trustedActors: ["dana"] },
    [
      "Workflows of this repository can deploy the app: example/shop",
      "Previews deploy without a question for: the owner of the repository",
      "Previews also deploy without a question for: dana",
    ],
  ],
  ["secrets.read", { key: "API_TOKEN" }, ["Reads the secret: API_TOKEN"]],
  ["values.read", { key: "REGION" }, ["Reads the value: REGION"]],
  ["secrets.inject", { keys: null }, ["Reads every secret and every value of the app."]],
  ["secrets.inject", { keys: ["A", "B"] }, ["Reads the secrets and values: A, B"]],
  [
    "ports.set",
    { hostname: "mc.example.com", port: 25565, protocol: "udp", srv: null, backup: null },
    ["Port: 25565 over UDP", "Address: mc.example.com"],
  ],
  ["ports.open_door", { ip: "203.0.113.24" }, ["Opens the port for the IP address: 203.0.113.24"]],
  [
    "localhost.share",
    { port: 5173, hostname: "try.example.com" },
    ["Port of the machine: 5173", "Address: try.example.com"],
  ],
  [
    "proxy.configure",
    {
      proxy: {
        baseUrl: "https://api.example.com",
        rules: [{ methods: ["GET"], path: "/v1/*" }],
        auth: { header: "Authorization", key: "API_TOKEN", prefix: "Bearer " },
      },
    },
    [
      "Calls: https://api.example.com",
      'Allows: GET "/v1/*"',
      'Each call sends the key API_TOKEN of app in the header Authorization after "Bearer "',
    ],
  ],
  [
    "proxy.issue_token",
    { name: "checker", rules: [{ methods: ["GET"], path: "/v1/*" }] },
    ['Whoever holds the token can call: GET "/v1/*"', "The token works for: 30 days"],
  ],
  ["compose.remove", { volumes: true }, ["Deletes the volumes."]],
  ["compose.remove", { volumes: false }, ["Keeps the volumes."]],
  ["site.rollback", {}, ["Starts the release of: 21 Dec 2026, 10:00:00 UTC (20261221100000-abc1234)"]],
  [
    "backup.restore",
    { runId: "run-1", paths: ["data"] },
    ["Backup of: 21 Dec 2026, 10:00:00 UTC (run-1)", "Replaces what is there now at: data"],
  ],
  ["files.delete", { path: "a/b.txt" }, ["Deletes the file: a/b.txt"]],
  ["files.delete", { path: null }, ["Deletes every file of the app."]],
  [
    "github.mint_token",
    { permission: "write" },
    ["Whoever asks can read and change the code of the repository for an hour."],
  ],
  [
    "github.dispatch",
    { workflow: "release.yml", inputs: { version: "2" } },
    ["Workflow: release.yml", "Branch or tag: the default branch", "Input version: 2"],
  ],
];
it.each(ROWS)("says on the first screen what %s does (%j)", (name, input, says) => {
  const { shows, ask } = all[name]!;
  const lines = inputLines({ shows: shows!, ask }, { cardId: "app", ...input }, NAMES, false);
  const first = lines.filter(({ kind }) => kind === "decides").map(({ text }) => text);
  expect(first).toEqual(expect.arrayContaining([...says]));
  expect(JSON.stringify(lines)).not.toContain("s3cret");
});
