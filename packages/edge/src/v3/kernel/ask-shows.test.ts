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
import { OP_WORDS } from "@kitshn/core/client";
import { Schema, SchemaAST } from "effect";
import { describe, expect, it } from "vitest";
import { pauseHeadline, pauseLines } from "./pause-page.ts";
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
/** Each operation that can raise a request. The gate of a stats op says that it only reads. */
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

const stamped = <A extends object>(actions: Readonly<Record<string, A>>) =>
  Object.fromEntries(
    Object.entries(actions).map(([name, action]) => [name, { ...action, grantedBy: "alice" }]),
  );
/** Names that no reader could mistake: the id of each thing in angle brackets. */
const NAMES: AskNames = {
  card: (id) => said`${id}`,
  room: (id) => said`${id}`,
  member: (id) => said`${id}`,
  author: () => "bob",
  caller: () => "alice",
  features: () => ({}),
  storedActions: (_cardId, actions) => stamped(actions),
  open: () => true,
  uses: () => false,
  spends: () => false,
  machineOf: () => null,
  onMachine: () => false,
  icon: () => null,
  config: () => null,
  hostnames: () => [],
  preview: () => false,
  proxies: () => [],
  builds: () => [],
  repository: () => ({ settings: null, also: [], hidden: 0 }),
  previousRelease: () => "20261221100000-abc1234",
  starts: () => [],
  machine: () => null,
  held: () => undefined,
  versionAt: () => null,
  branch: () => null,
  backedUp: () => false,
  hostnamesElsewhere: () => [],
  setAt: () => null,
  backupTime: () => Date.UTC(2026, 11, 21, 10),
};

/** Text that names the place it stands at, and tries to look like the page itself. */
const hostile = (path: string) => `<<${path}>>\n" Access for 1 hour. {"a":true}`;
const PLAIN: Readonly<Record<string, string>> = { "site.go_back.to": "2026-01-31T10:05:00Z" };
/** An address has rules of its own (`addressText`), so it needs the form of one. A path that kitshn calls is one too. */
const ADDRESS = /\.(url|baseUrl|detailsUrl|hooks\{\}\.value\.target\.path|healthcheck\.path)$/;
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

  it("says what each operation that can ask wants", () => {
    expect(asking.map(([name]) => name).filter((op) => !Object.hasOwn(OP_WORDS, op))).toEqual([]);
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
  // A call that sends a whole set also meets the set of another turn, so each part of an entry differs once.
  it.each(asking.filter(([, op]) => op.shows !== undefined))("says each input of %s in words", (name, op) => {
    for (let turn = 0; turn < TURNS; turn++) {
      const value = sample(Schema.toType(op.input).ast, name, turn);
      const old = sample(Schema.toType(op.input).ast, name, turn + 1) as Readonly<Record<string, never>>;
      const had = {
        ...NAMES,
        features: () => old["active"] ?? {},
        config: (_id: string, what: string) => old[what] ?? null,
      };
      for (const [titled, names] of [
        [true, NAMES],
        [false, NAMES],
        [true, had],
      ] as const) {
        const lines = inputLines({ shows: op.shows!, ask: op.ask }, value, names, titled);
        // The same call gives the same request.
        const again = inputLines({ shows: op.shows!, ask: op.ask }, value, names, titled);
        expect(JSON.stringify(again)).toBe(JSON.stringify(lines));
        for (const { text } of lines) {
          // A name in quotes can start a line, because it cannot end them.
          expect(text).toMatch(/^(kitshn|[A-Z]|"(?:[^"\\]|\\.)*" )/);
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
        "actions.configure.actions{}.value.approval",
        "actions.configure.actions{}.value.body",
        "actions.configure.actions{}.value.grantedBy",
        "actions.configure.actions{}.value.headers{}.value",
        "actions.configure.actions{}.value.webhookNonce",
        "actions.configure.append{}.value.approval",
        "actions.configure.append{}.value.body",
        "actions.configure.append{}.value.grantedBy",
        "actions.configure.append{}.value.headers{}.value",
        "actions.configure.append{}.value.webhookNonce",
        "card.create.capabilities{}.value{}.value",
        "card.set_capability.config{}.value",
        "card.stage_icon.base64",
        "cf-app.deploy.assets.files[].path",
        "cf-app.deploy.assets.files[].sha256",
        "cf-app.deploy.assets.headers",
        "cf-app.deploy.assets.redirects",
        "cf-app.deploy.module",
        "cf-app.deploy.secrets{}.value",
        "cf-app.deploy.vars{}.value",
        "cf-app.teardown.cardId",
        "clipboard.clear.cardId",
        "clipboard.read.cardId",
        "clipboard.write.cardId",
        "clipboard.write.text",
        "compose.remove.cardId",
        "compose.rollback.env{}.value",
        "deploy.recipe_save.apps{}.value",
        "deploy.recipe_save.cards{}",
        "deploy.recipe_save.inputs.repo.name",
        "deploy.recipe_save.inputs.repo.owner",
        "deploy.start.actions{}.value.approval",
        "deploy.start.actions{}.value.body",
        "deploy.start.actions{}.value.grantedBy",
        "deploy.start.actions{}.value.headers{}.value",
        "deploy.start.actions{}.value.webhookNonce",
        "deploy.start.bundle{}.value",
        "exec.run.env{}.value",
        "github.set_check_run.text",
        "place.update.jobIds[]",
        "proxy.configure.proxy.headers{}.value",
        "screen.open.open.askId",
        "screen.open_any.open.askId",
        "secrets.delete.cardId",
        "secrets.read.cardId",
        "secrets.set.cardId",
        "secrets.set.value",
        "service.apply.env{}.value",
        "service.publish.files.digest",
        "service.remove.cardId",
        "service.stop.cardId",
        "site.configure.active.crons{}.value.payload",
        "site.configure.active.hooks{}.value.approval",
        "site.configure.active.hooks{}.value.grantedBy",
        "site.configure.active.inbound{}.value.approval",
        "site.configure.active.inbound{}.value.grantedBy",
        "site.configure.active.ops{}.value.approval",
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
        "site.remove.cardId",
        "site.rows_list.where{}.value",
        "site.rows_mutate.data{}.value",
        "site.rows_mutate.patch",
        "site.upload_add.contentType",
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
        "values.delete.cardId",
        "values.read.cardId",
        "values.set.cardId",
        "values.set.value",
        "wire.set.who",
        "wire.share.who[].create.externalId",
        "wire.share.who[].machine",
        "wire.share.who[].memberId",
      ]
    `);
  });
});

/** The optional inputs of every form of an op, with the value that the call gets when they are left out. */
function leftOutInputs(schema: Schema.Top): readonly (readonly [name: string, value: unknown])[] {
  const forms = (schema as unknown as { readonly members?: readonly Schema.Top[] }).members ?? [schema];
  return forms.flatMap((form) => {
    const { fields } = form as unknown as { readonly fields?: Schema.Struct.Fields };
    return Object.entries(fields ?? {}).flatMap(([name, field]) => {
      const alone = Schema.decodeUnknownOption(Schema.Struct({ [name]: field }) as never)({});
      return alone._tag === "None" ? [] : [[name, (alone.value as Record<string, unknown>)[name]] as const];
    });
  });
}
/** An app that has everything that a call can keep. */
const KEEPS: AskNames = {
  ...NAMES,
  hostnames: () => ["a.example.com"],
  proxies: () => ["prices-api"],
  config: (_id, capability) =>
    capability === "actions" ? { sync: { run: ["bin/sync"] } } : { hostAccess: ["devices"] },
};
/** Every optional input whose place says nothing when it is left out, and why the page needs no line for it. */
const SILENT: Readonly<Record<string, readonly string[]>> = {
  "The call names only what it changes, and at least one.": [
    "diagnostics.set_history.days",
    "diagnostics.set_history.jobDays",
    "diagnostics.set_history.changes",
  ],
  "A call holds a command or a script, and the page shows the one that it holds.": [
    "exec.run.argv",
    "exec.run.script",
  ],
  "The switch is off, so the call does no more than its other lines say.": [
    "action.run.detach",
    "action.run.notify",
    "action.run.stdin",
    "action.run.wait",
    "actions.webhook_token.rotate",
    "clipboard.read.clear",
    "clipboard.write.once",
    "exec.run.detach",
    "exec.run.notify",
    "exec.run.stdin",
    "exec.run.wait",
    "secrets.inject.skipBlocked",
    "site.rows_list.includeTotal",
  ],
  "The app then has none, or the call sends none, and nothing goes.": [
    "action.run.params",
    "action.run.secrets",
    "card.create.notes",
    "card.look_end.action",
    "cf-app.deploy.compatibilityFlags",
    "exec.run.allowKeys",
    "exec.run.env",
    "exec.run.secrets",
    "github.dispatch.inputs",
    "github.link_repo.blockedActors",
    "github.link_repo.trustedActors",
    "github.set_check_run.annotations",
    "github.set_check_run.summary",
    "github.set_check_run.text",
    "site.sql.params",
    "ssh-agent.sign.flags",
  ],
  "The call changes only what it names, and what stays was there before.": [
    "actions.configure.again",
    "actions.configure.append",
    "card.set_data.icon",
    "card.set_data.name",
    "card.set_data.notes",
    "github.set_check_run.checkRunId",
    "github.set_check_run.headSha",
    "member.set.name",
    "member.set.serviceTokenId",
    "site.configure.active",
    "site.configure.again",
  ],
  "The other of the two inputs says it, and the call refuses without either.": [
    "domains.check.hostname",
    "domains.check.name",
  ],
  "It only checks the call or labels its result.": [
    "beam.send.sha256",
    "deploy.recipe_save.params",
    "github.link_repo.expectedRepoId",
    "service.apply.environment",
    "service.apply.recipeKey",
    "service.publish.environment",
    "service.publish.recipeKey",
  ],
  "Another line says it: the name of the check, the text of the request, or a line that the Worker adds.": [
    "exec.ssh.user",
    "github.set_check_run.title",
    "routes.configure.serveOffline",
  ],
  "It counts only together with another input, which brings the line: wait, stdin, a switch between two copies.":
    ["action.run.input", "action.run.timeoutMs", "exec.run.input", "exec.run.timeoutMs"],
  "Only a preview has these limits, and the machine sets them for each preview alike.": [
    "deploy.start.previewLimits",
  ],
  "Nobody is asked for a deploy that names no files and no variables (`requireFiles`).": [
    "service.publish.envNames",
    "service.publish.files",
  ],
  "The new thing gets a name or an ID that kitshn makes.": ["machine.join.name", "site.rows_mutate.id"],
  "Only what a call names goes, so without it nothing does.": ["stores.set_bindings.remove"],
  "The call only reads, and it reads no more than its access allows.": [
    "service.logs.lines",
    "site.deliveries.hook",
    "site.deliveries.limit",
    "site.deliveries.status",
    "site.export.beforeMove",
    "site.rows_list.dir",
    "site.rows_list.limit",
    "site.rows_list.sort",
    "site.rows_list.where",
    "site.upload_read.beforeMove",
    "stores.check.bindings",
    "stores.check.candidate",
    "stores.check.env",
    "stores.check.given",
    "stores.check.previewStores",
    "stores.check.remove",
    "stores.consumers.candidate",
    "stores.env.given",
    "stores.env.previewStores",
  ],
};
it("says what the call does for an input that is left out, or this list says why not", () => {
  const silent = asking.flatMap(([name, op]) =>
    leftOutInputs(op.input).flatMap(([field, value]) => {
      const place = op.shows?.[field];
      if (place === undefined || !("lines" in place)) return [];
      const lines = place.lines(value as never, { cardId: "app", repo: "example/shop" } as never, KEEPS);
      return lines.length > 0 ? [] : [`${name}.${field}`];
    }),
  );
  expect([...new Set(silent)].sort()).toEqual(Object.values(SILENT).flat().sort());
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
  [
    "exec.run",
    { argv: ["ls"], env: {}, secrets: [], cwd: "/srv" },
    ["Runs on the machine itself, in the folder /srv"],
  ],
  [
    "exec.run",
    { argv: ["ls"], env: {}, secrets: [], cwd: null },
    ["Runs on the machine itself, in the home folder"],
  ],
  [
    "exec.run",
    { script: { text: "ls\n", name: "a.sh", args: ["x"] }, env: {}, secrets: [], cwd: null },
    ["Runs on the machine itself, in the home folder"],
  ],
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
      "May start previews of pull requests, and their builds on your machines: the owner of the repository",
      "May also start previews and builds: dana",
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
  ["compose.restart", {}, ["Restarts: every service of the app"]],
  ["compose.restart", { service: "web" }, []],
  ["compose.rollback", {}, ["The app gets the values that its keys have now."]],
  ["compose.rollback", { env: { MODE: "s3cret" } }, ["Variables (values hidden): MODE"]],
  [
    "service.apply",
    { command: ["node"] },
    ["Folder: the folder of the app", "Variables (values hidden): (none)"],
  ],
  [
    "service.apply",
    { command: ["node"], hostnames: ["a.example.com"] },
    ["Port of the machine: none, so no address reaches the app"],
  ],
  [
    "cf-app.deploy",
    { module: "export {}" },
    [
      "Address: (none)",
      "Variables (values hidden): (none)",
      "Secrets (values hidden): (none)",
      "The times when it starts by itself stay the same.",
    ],
  ],
  ["machine.join", {}, ["Room: private"]],
  ["deploy.preview_ensure", { pr: 7, hostname: "pr.example.com" }, ["Room of a new preview: private"]],
  [
    "site.configure",
    { active: { kv: true, state: true, live: true, visitorChoices: true } },
    [
      "Named values: Whoever may open the app can read the shared ones. Whoever may use the app can change them and keep some of their own.",
      "Shared document: Whoever may open the app can read it. Whoever may use the app can change it.",
      "Live pages: Whoever may open the app sees changes at once, and who else has the page open.",
      "Choices: Whoever may open the app can share a choice with the others on a page.",
    ],
  ],
  ["compose.remove", { volumes: true }, ["Deletes the volumes."]],
  ["compose.remove", { volumes: false }, ["Keeps the volumes."]],
  ["site.rollback", {}, ["Starts the release of: 21 Dec 2026, 10:00:00 UTC (20261221100000-abc1234)"]],
  [
    "backup.restore",
    { runId: "run-1", paths: ["data"] },
    ["Backup of: 21 Dec 2026, 10:00:00 UTC (run-1)", "Replaces what is there now at: data"],
  ],
  [
    "site.upload_add",
    { filename: "old/a b.txt", contentType: "text/plain", sizeBytes: 7, sha256: "0" },
    ['Name of the file: "old/a b.txt", which the app stores as "a b.txt"', "Size: 7 B", "Author: bob"],
  ],
  [
    "site.upload_add",
    { filename: "a.txt", contentType: "text/plain", sizeBytes: 7, sha256: "0", createdBy: "nobody" },
    ["Name of the file: a.txt", "Author: nobody"],
  ],
  [
    "site.upload_add",
    { filename: "a.txt", contentType: "text/plain", sizeBytes: 7, sha256: "0", createdBy: null },
    ["The file has no author."],
  ],
  ["files.delete", { path: "a/b.txt" }, ["Deletes the file: a/b.txt"]],
  [
    "files.delete",
    { path: null },
    ["Deletes every file of the app. The files that its visitors uploaded stay."],
  ],
  [
    "github.mint_token",
    { permission: "write" },
    [
      "Whoever asks can read and change the code and the pull requests, and read the description of the repository for an hour.",
    ],
  ],
  [
    "github.mint_token",
    { permission: "read" },
    ["Whoever asks can read the code and the description of the repository for an hour."],
  ],
  [
    "deploy.start",
    {
      hostnames: ["a.example.com"],
      bundle: {
        file: "compose.yaml",
        port: null,
        environment: "prod",
        recipeKey: "app",
        dump: null,
        envNames: ["LOG", "TOKEN"],
        // The machine never gets these two from a caller, so a wrong value cannot hide the rest.
        previewGroup: 7,
        previewLimits: "none",
      },
    },
    ["Compose file: compose.yaml", "Variables: LOG, TOKEN"],
  ],
  [
    "github.dispatch",
    { workflow: "release.yml", inputs: { version: "2" } },
    ["Workflow: release.yml", "Branch or tag: the default branch", "Input version: 2"],
  ],
];
it.each(ROWS)("says on the first screen what %s does (%j)", (name, input, says) => {
  const { shows, ask } = all[name]!;
  const lines = inputLines(
    { shows: shows!, ask },
    { ...("cardId" in shows! ? { cardId: "app" } : {}), ...input },
    NAMES,
    false,
  );
  const first = lines.filter(({ kind }) => kind === "decides").map(({ text }) => text);
  expect(first).toEqual(expect.arrayContaining([...says]));
  expect(JSON.stringify(lines)).not.toContain("s3cret");
});

// Its lines do not come from `shows`, because they say what a Pause does, and not what the call sends.
it.each([
  [{ paused: true }, "Pause kitshn", "Public sites stay up."],
  [{ paused: true, lockdown: true }, "Put kitshn in lockdown", "Public sites need a login too."],
])("says on the first screen what a Pause does (%j)", (input, title, sites) => {
  const { shows } = all["pause.set"]!;
  expect(Object.keys(shows!).sort()).toEqual(["lockdown", "paused", "restartPages"]);
  expect(pauseHeadline(input)).toBe(title);
  const first = pauseLines(input).filter(({ kind }) => kind !== "detail");
  expect(first.map(({ text }) => text)).toEqual([
    "Open requests and unused approvals end.",
    expect.stringMatching(/^What rests on approvals ends: /),
    "kitshn refuses changes and new requests until somebody resumes.",
    sites,
    expect.stringContaining("Nobody can ask to resume."),
  ]);
  expect(first[0]!.kind).toBe("final");
});

it.each([
  ["service.apply", { command: ["node"] }],
  ["service.publish", { command: ["node"] }],
  ["cf-app.deploy", { module: "export {}" }],
])("says which addresses %s keeps when it names none", (name, input) => {
  const says = (more: object) =>
    inputLines(
      { shows: all[name]!.shows! },
      { cardId: "app", ...input, ...more },
      { ...NAMES, hostnames: () => ["old.example.com"] },
      false,
    ).map(({ text }) => text);
  const noPort = "Port of the machine: none, so no address reaches the app";
  const service = name !== "cf-app.deploy";
  expect(says({})).toEqual(
    expect.arrayContaining(["Address: old.example.com", ...(service ? [noPort] : [])]),
  );
  expect(says({ hostnames: [] })).toContain("Address: (none)");
  expect(says({ hostnames: [] })).not.toContain(noPort);
});

it("says what a preview does not get, whatever the call sends", () => {
  const says = (name: string, input: object) =>
    inputLines(
      { shows: all[name]!.shows! },
      { cardId: "app", ...input },
      { ...NAMES, preview: () => true },
      true,
    ).map(({ text }) => text);
  const cron = says("cf-app.deploy", { module: "export {}", crons: ["*/5 * * * *"] });
  expect(cron).toContain("It is a preview, so it never starts by itself.");
  expect(cron.join("\n")).not.toContain("*/5");
  const deploy = { hostnames: ["a.example.com"], bundle: {} };
  const linked = says("deploy.start", { ...deploy, proxies: ["prices-api"] });
  expect(linked).toContain("It is a preview, so it gets none of the proxies of the app.");
  expect(linked.join("\n")).not.toContain("prices-api");
  expect(says("deploy.start", deploy).join("\n")).not.toContain("prox");
});
