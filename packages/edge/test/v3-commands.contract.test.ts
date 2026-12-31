// One table for every command of `kitshn`. What changes something runs here, by the program itself against the real
// Worker with combined approvals on, for three people. Every other command says why not. A new command without a line
// fails the last test.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { parseArgs } from "@pkgjs/parseargs";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { defineApps, site } from "../../kitshn/src/index.ts";
import { runCli } from "../../kitshn/src/v3/cli.ts";
import { COMMAND_SPECS } from "../../kitshn/src/v3/commands.ts";
import { connectIdentity } from "../../kitshn/src/v3/identity.ts";
import { ACCESS_TOKEN_HEADER, type LoginStore, type LoginTokens } from "../../kitshn/src/v3/login.ts";
import { getCard, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import worker from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import { approval, fixture, origin, owner, settings, verification, type Fixture } from "./identity-login.ts";

// workerd has all of Node that these commands use, except this one function. The package is the one that Node took over.
vi.mock("node:util", async (original) => ({ ...(await original<object>()), parseArgs }));
// A recipe runs in a process of its own, and workerd starts none. Each person deploys a Site of their own.
vi.mock("../../kitshn/src/v3/evaluate.ts", async (original) => ({
  ...(await original<object>()),
  evaluateRecipe: (dir: string, inputs: never) => {
    const recipe = defineApps({ [`site-${dir.split("-").at(-1)}`]: site({ output: "dist" }) });
    return (recipe as never)[Symbol.for("kitshn.recipe")](inputs, { exists: () => true });
  },
}));

/** An owner, an owner whose share needs a passkey, and somebody whose changes the owner approves. */
const PEOPLE = ["owner", "jo", "sam"] as const;
type Me = (typeof PEOPLE)[number];
/** Done at once, after a passkey, after a yes of the owner, or what the program says instead. Then nothing changed. */
type Answer = "done" | "passkey" | "approval" | RegExp;
/** Runs before the command, by the same person or by `by`. What `takes` finds in the output stands for ID after it. */
interface Before {
  readonly run: (me: Me) => string;
  readonly by?: "lee";
  readonly takes?: RegExp;
}
interface Row {
  readonly run: (me: Me) => string;
  readonly before?: readonly Before[];
  /** What is there. It is `leaves` after the command went through, and not before. */
  readonly there?: (sql: SqlStorage, me: Me, id: string) => unknown;
  readonly leaves?: unknown;
  /** Where nothing stays in the database: what the program says. */
  readonly says?: RegExp;
  readonly answers?: Partial<Record<Me, Answer>>;
  /** A fault: the change went through, and the program still ends with 1 and says this. */
  readonly fails?: Partial<Record<Me, RegExp>>;
  readonly who?: readonly Me[];
}
const USUAL: Record<Me, Answer> = { owner: "done", jo: "passkey", sam: "approval" };
const AT_ONCE = { jo: "done", sam: "done" } as const;

const value = (sql: SqlStorage, query: string, ...args: string[]) =>
  Object.values(sql.exec(query, ...args).toArray()[0] ?? { none: null })[0];
const room = (sql: SqlStorage, me: Me) => value(sql, "SELECT name FROM rooms WHERE id=?", "room-" + me);
const level = (id: string) => (sql: SqlStorage, me: Me) =>
  value(sql, "SELECT level FROM wires WHERE target_id=?", id + "-" + me);
const holdsKey = (sql: SqlStorage, me: Me) =>
  value(sql, 'SELECT count(*) FROM "values" WHERE card_id=?', "box-" + me);
const page = (part: (me: Me) => string) => (sql: SqlStorage, me: Me) =>
  JSON.stringify(getCard(sql, "page-" + me)?.capabilities).includes(part(me));
/** How many versions are live on the card of this name. */
const live = (name: string) => (sql: SqlStorage, me: Me) =>
  value(
    sql,
    "SELECT count(*) FROM site_releases JOIN cards ON cards.id=card_id WHERE current=1 AND name=?",
    name + me,
  );
/** How the request ID ended. */
const ended = (sql: SqlStorage, _: Me, id: string) =>
  value(sql, "SELECT closed FROM request_parents WHERE id=?", id);
/** Whom the app behind the Action heard. */
const greeted: string[] = [];
const ASK = /\/ask\/([0-9a-f-]+)/;
/**
 * Lee may change the Room of each person after a yes of that person. Nobody can ask for a yes of sam, whose own changes
 * need one.
 */
const asks = (name: string): Before => ({
  run: (me) => `op room.rename {"roomId":"room-${me}","name":"${name}"}`,
  takes: ASK,
});
const lee = (name: string): Before => ({ ...asks(name), by: "lee" });

/** Where a share asks before a read, it opens a request as every call does. The rows of `jobs` and `vault get` show it. */
const READS = "It only reads.";
const HERE = "It changes only this computer.";
const MACHINE = "It needs a machine that is online.";

const because = (why: string, names: string) =>
  Object.fromEntries(names.split(",").map((name) => [name.trim(), why]));

const COMMANDS: Record<string, readonly Row[] | string> = {
  op: [
    {
      run: (me) => `op room.rename {"roomId":"room-${me}","name":"Orchard"}`,
      there: room,
      leaves: "Orchard",
    },
  ],
  "tool call": [
    {
      run: (me) => `tool call room.rename {"roomId":"room-${me}","name":"Meadow"}`,
      there: room,
      leaves: "Meadow",
    },
    {
      who: ["owner", "jo"],
      run: (me) => `tool call wire.delete {"wireId":"tool-${me}"}`,
      there: level("tool"),
      leaves: null,
    },
  ],
  usage: [
    {
      run: (me) => "usage --plan " + (me === "jo" ? "free" : "paid"),
      there: (sql, me) =>
        String(value(sql, "SELECT value FROM meta WHERE key LIKE '%plan%'")).includes(
          me === "jo" ? "free" : "paid",
        ),
      leaves: true,
    },
  ],
  "access grant": [
    {
      run: (me) => `access grant app-${me} new-${me}@example.com --level view --permanent`,
      there: level("app"),
      leaves: "view",
    },
    {
      run: (me) => `access grant open-${me} everyone --level view --permanent`,
      there: level("open"),
      leaves: "view",
    },
  ],
  "access edit": [
    { run: (me) => `access edit edit-${me} --level view`, there: level("edit"), leaves: "view" },
  ],
  "access revoke": [
    {
      run: (me) => `access revoke revoke-${me}`,
      there: level("revoke"),
      leaves: null,
      fails: { sam: /Committed\. Could not verify the current Wire\./ },
    },
    // Somebody whose changes need a yes does not see the shares of others.
    {
      run: (me) => `access revoke hidden-${me}`,
      there: level("hidden"),
      leaves: null,
      answers: { sam: /Choose an exact visible card Wire ID\./ },
    },
  ],
  "vault set": [{ run: (me) => `vault set box-${me} KEY`, there: holdsKey, leaves: 1 }],
  "vault get": [{ run: (me) => `vault get box-${me} KEY`, says: /^from stdin$/ }],
  "vault delete": [{ run: (me) => `vault delete box-${me} KEY`, there: holdsKey, leaves: 0 }],
  jobs: [{ run: (me) => `jobs act-${me}`, says: /^$/, answers: { sam: "done" } }],
  // To add or remove a domain needs an account at Cloudflare.
  domains: [{ run: () => "domains check free.example.com", says: /is a domain of kitshn/ }],
  limits: [
    { run: (me) => `limits page-${me} --per-minute 3`, there: page(() => '"perMinute":3'), leaves: true },
  ],
  address: [
    {
      run: (me) => `address page-${me} other-${me}.example.com`,
      there: page((me) => `other-${me}.example.com`),
      leaves: true,
    },
  ],
  publish: [
    {
      run: (me) => `publish hello.html --name hello-${me} --room Garden`,
      there: live("hello-"),
      leaves: 1,
    },
    { run: (me) => `publish hello.html --to page-${me}`, there: live("page-"), leaves: 1 },
  ],
  deploy: [
    {
      run: () => "deploy --room Garden",
      there: (sql, me) =>
        value(sql, "SELECT count(*) FROM site_releases WHERE current=1 AND card_id GLOB ?", `app-*-${me}-*`),
      leaves: 1,
    },
  ],
  do: [{ run: (me) => `do act-${me} greet`, there: (_, me) => greeted.includes(me), leaves: true }],
  "asks cancel": [
    {
      who: ["owner", "jo"],
      run: () => "asks cancel ID",
      before: [lee("Barn")],
      there: ended,
      leaves: "cancelled",
    },
    // Their own request.
    {
      who: ["jo", "sam"],
      run: () => "asks cancel ID",
      answers: AT_ONCE,
      before: [asks("Shed")],
      there: ended,
      leaves: "cancelled",
    },
  ],
  "requests answer": [
    {
      who: ["owner", "jo"],
      run: () => "requests answer ID deny",
      answers: { jo: /Verify and answer this request in your browser at https:/ },
      before: [lee("Pond"), { run: () => "requests read ID", takes: /requests answer (\S+ \S+) approve/ }],
      there: ended,
      leaves: "denied",
    },
    {
      who: ["owner", "jo"],
      run: () => "requests answer ID",
      answers: { jo: /Verify and answer this request in your browser at https:/ },
      before: [
        lee("Lake"),
        { run: () => "requests read ID", takes: /requests answer (\S+ \S+ approve --confirm \S+)/ },
      ],
      there: (sql, _, id) => value(sql, "SELECT count(*) FROM request_answers WHERE parent=?", id),
      leaves: 1,
    },
  ],
  login: [{ run: () => "login", says: /signed in to https:\/\/home\.example\.com as/, answers: AT_ONCE }],

  apply: MACHINE,
  redeploy: MACHINE,
  rollback: MACHINE,
  restart: MACHINE,
  share: MACHINE,
  run: MACHINE,
  ssh: MACHINE,
  forward: MACHINE,
  connect: MACHINE,
  cp: MACHINE,
  send: MACHINE,
  "jobs attach": MACHINE,
  "jobs stop": MACHINE,
  "ssh-agent": MACHINE,
  mcp: "It passes on the calls of an agent, as tool call does.",
  "vault run": "It starts a program here with the keys, and changes none.",

  ...because(
    READS,
    `ls, show, ready, ready wire.set, ready wire.delete, whoami, check, logs, connection, stats,
    access, draft, jobs logs, vault list, ssh-agent list, export, tool list, requests, requests inbox, requests sharing-status, requests read, asks,
    asks show, asks wait, skill show, completion, help, __complete, daemon state, daemon inspect,
    daemon plugins, daemon ops, daemon status, daemon mesh, daemon service logs, daemon skill check,
    daemon servers, daemon version`,
  ),
  ...because(
    HERE,
    `types, try, ssh-agent init, completion install, daemon service install, daemon service uninstall,
    daemon service restart, daemon skill install, daemon ssh install`,
  ),
  "daemon join": MACHINE,
  "daemon run": MACHINE,
};

const home = settings.KITSHN.getByName(crypto.randomUUID());
let f: Fixture;
interface Login {
  readonly fetch: (url: URL, init?: RequestInit) => Promise<Response>;
  readonly read: () => LoginTokens;
  readonly write: (next: LoginTokens) => void;
}
const logins = new Map<string, Login>();
const terminals = new Map<
  string,
  (args: string, more?: object) => Promise<{ code: unknown; said: string }>
>();

async function terminal(me: string) {
  const cwd = mkdtempSync("/tmp/k-") + "-" + me;
  mkdirSync(cwd + "/dist", { recursive: true });
  for (const file of ["hello.html", "dist/index.html", "kitshn.recipe.ts"])
    writeFileSync(cwd + "/" + file, "<h1>hello</h1>");
  const kitshn = await accessToken(
    "admin",
    { email: me + "@example.com" },
    { expiresAt: Math.floor(Date.now() / 1000) + 3600 },
  );
  /** Cloudflare Access takes the token of a command line and hands the Worker what it proved. */
  const fetch = async (url: URL, init: RequestInit = {}) => {
    if (new URL(url).origin !== origin) throw new Error("No route to " + url);
    const headers = new Headers(init.headers);
    headers.set("cf-access-jwt-assertion", headers.get(ACCESS_TOKEN_HEADER) ?? "");
    headers.delete(ACCESS_TOKEN_HEADER);
    if (init.body instanceof Blob) headers.set("content-length", String(init.body.size));
    return worker.fetch(
      new Request(url, { method: init.method ?? "GET", body: init.body ?? null, headers }),
      f.bindings,
    );
  };
  let saved: LoginTokens = { kitshn, sessions: null, passkey: null };
  const login: LoginStore = {
    read: async () => saved,
    write: async (_, tokens) => ((saved = tokens), "the test"),
  };
  saved = { ...saved, identity: (await connectIdentity(origin, kitshn, fetch as never, login))! };
  logins.set(me, { fetch, read: () => saved, write: (next) => void (saved = next) });
  return async (args: string, more: object = {}) => {
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    let waits = 0;
    const io = {
      env: { KITSHN_SERVER: origin, HOME: cwd },
      cwd,
      out: say,
      err: say,
      fetch,
      login,
      write: (bytes: Uint8Array) => say(new TextDecoder().decode(bytes)),
      stdin: async () => "from stdin",
      sleep: async () => {
        if (++waits > 20) throw new Error("It waits for something that never comes.");
      },
      openUrl: () => {},
      accessLogin: async () => kitshn,
      ...more,
    };
    const words = args.match(/\{.*\}|\S+/g)!;
    const code = await runCli(words, io as never).catch(
      (error: Error) => (say("THROWN " + error.stack), "thrown"),
    );
    return { code, said: said.join("\n") };
  };
}

async function world(state: DurableObjectState) {
  f = await fixture(state);
  const { sql } = f;
  await f.grant([verification], "jo", "kitshn");
  await f.grant([approval], "sam", "kitshn");
  putWire(sql, { ...owner, id: "reads", who: "sam", level: "view" });
  putMember(sql, { kind: "leaf", id: "kim", verifier: "person", externalId: "kim@example.com", body: {} });
  putMember(sql, { kind: "leaf", id: "lee", verifier: "person", externalId: "lee@example.com", body: {} });
  putCard(
    sql,
    card("laptop", { roomId: "garden", capabilities: { place: { kind: "machine", ingress: "none" } } }),
  );
  const certs = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.example.dev") return certs(input, init);
    greeted.push(url.pathname.slice(1));
    return new Response("hello");
  });
  syncZoneCards(sql, ["example.com", "example.net"]);
  for (const me of PEOPLE) {
    putRoom(sql, { id: "room-" + me, name: "Garden of " + me, parentRoomId: null });
    putWire(sql, { ...owner, id: "lee-" + me, targetId: "room-" + me, who: "lee", asks: me });
    putCard(sql, card("app-" + me, { roomId: "garden" }));
    putCard(sql, card("open-" + me, { roomId: "garden" }));
    putCard(sql, card("box-" + me, { roomId: "garden", capabilities: { values_meta: {} } }));
    putCard(
      sql,
      card("page-" + me, {
        roomId: "garden",
        capabilities: {
          workload: { driver: "site", hostname: `page-${me}.example.com`, name: "page-" + me },
          data: { kv: true },
        },
      }),
    );
    putCard(
      sql,
      card("act-" + me, {
        roomId: "garden",
        capabilities: {
          values_meta: {},
          actions: {
            greet: { kind: "http", title: "Greet", level: "control", url: `https://api.example.dev/${me}` },
          } as never,
        },
      }),
    );
    for (const id of ["edit", "revoke", "hidden", "tool"]) {
      putCard(sql, card(`${id}-${me}`, { roomId: "garden" }));
      putWire(sql, {
        ...owner,
        id: `${id}-${me}`,
        targetKind: "card",
        targetId: `${id}-${me}`,
        who: id === "hidden" ? "kim" : "everyone",
        level: id === "edit" ? "use" : "view",
      });
    }
  }
  for (const me of [...PEOPLE, "lee"]) terminals.set(me, await terminal(me));
}

/** Everybody whom the request names answers it in a browser. */
async function settle(id: string) {
  const seen: string[] = [];
  for (const who of PEOPLE) {
    const browser = await f.login(who, true);
    const view = (await browser.inbox(id)).find((each) => each.id === id);
    for (const row of view?.rows ?? []) {
      if (row.actions.includes("verify")) {
        const response = { requestId: id, rowId: row.id, nonce: row.nonce!, action: "verify" };
        const asked = await browser.post("challenge", { response, purpose: "access" });
        const { nonce } = await asked.clone().json<{ nonce: string }>();
        const done = await browser.post("/op/passkey/identity/respond", {
          response,
          purpose: "access",
          nonce,
        });
        seen.push(`${who} verify ${done.status}`);
      } else if (row.actions.includes("approve")) {
        const done = await browser.post("respond", {
          response: { requestId: id, rowId: row.id, nonce: row.nonce!, action: "approve" },
        });
        seen.push(`${who} approve ${done.status}`);
      }
    }
  }
  return seen;
}

for (const [name, rows] of Object.entries(COMMANDS))
  if (typeof rows !== "string")
    for (const row of rows)
      it("kitshn " + row.run("owner"), () =>
        runInDurableObject(home, async (_, state) => {
          if (!f) await world(state);
          for (const me of row.who ?? PEOPLE) await check(name, row, me);
        }),
      );

async function check(name: string, row: Row, me: Me) {
  // A passkey counts for ten minutes. Here it counts for no other row.
  f.sql.exec("DELETE FROM verification_proofs");
  const run = terminals.get(me)!;
  let id = "";
  const there = () => row.there?.(f.sql, me, id.split(" ")[0]!);
  const fill = (args: string) => args.replace("ID", id);
  for (const { by, run: words, takes } of row.before ?? []) {
    const { said } = await terminals.get(by ?? me)!(fill(words(me)));
    if (takes) id = takes.exec(said)?.[1] ?? expect.fail(`${me}: no ${takes} in: ${said}`);
  }
  // Otherwise it would prove nothing afterwards.
  if (row.there) expect(there(), `${me}: ${row.run(me)}, before`).not.toEqual(row.leaves);
  let args = fill(row.run(me));
  let last = await run(args);
  // Some commands show a review first, and name the value that accepts it.
  const accept = / --confirm \S+/.exec(last.said)?.[0];
  if (last.code === 1 && accept) last = await run((args += accept));

  const answer = row.answers?.[me] ?? USUAL[me];
  const what = `${me}: kitshn ${args}\n${last.said}`;
  if (answer !== "done") {
    if (row.there) expect(there(), what).not.toEqual(row.leaves);
    if (answer instanceof RegExp) {
      expect(last.code, what).toBe(1);
      return expect(last.said).toMatch(answer);
    }
    expect(last.code, what).toBe(3);
    const ask = ASK.exec(last.said)?.[1] ?? expect.fail("No link in: " + what);
    expect(await settle(ask), what).toEqual([
      answer === "passkey" ? me + " verify 200" : "owner approve 200",
    ]);
    // The same command again goes on with the answer.
    last = await run(args);
  }
  const fails = row.fails?.[me];
  expect(last.code, `${name}, ${me}: ${last.said}`).toBe(fails ? 1 : 0);
  if (fails) expect(last.said).toMatch(fails);
  if (row.there) expect(there(), what).toEqual(row.leaves);
  if (row.says) expect(last.said).toMatch(row.says);
}

it("names every command", () => {
  const names = COMMAND_SPECS.flatMap(({ scope, name, subcommands = [], arity }) => {
    const own = (scope === "daemon" ? "daemon " : "") + name;
    const main = subcommands.length === 0 || arity !== undefined ? [own] : [];
    return [...main, ...subcommands.map((sub) => `${own} ${sub.name}`)];
  });
  expect(Object.keys(COMMANDS).toSorted()).toEqual(names.toSorted());
});

const inWorld = (work: () => Promise<void>) => () =>
  runInDurableObject(home, async (_, state) => {
    if (!f) await world(state);
    f.sql.exec("DELETE FROM verification_proofs");
    await work();
  });

it.each(["op", "tool call"])("kitshn %s stops where somebody else signs in while it waits", (command) =>
  inWorld(async () => {
    const [jo, owner] = [logins.get("jo")!, logins.get("owner")!];
    const mine = jo.read();
    const name = "Not of " + command;
    const fetch = async (url: URL, init?: RequestInit) => {
      const id = /"askId":"([0-9a-f-]+)/.exec(typeof init?.body === "string" ? init.body : "")?.[1];
      if (id && jo.read() === mine) {
        await settle(id);
        jo.write(owner.read());
      }
      return jo.fetch(url, init);
    };
    const args = `${command} room.rename {"roomId":"room-jo","name":"${name}"} --wait-for-approval 15`;
    const { code, said } = await terminals.get("jo")!(args, { fetch });
    jo.write(mine);
    expect(code, said).toBe(1);
    expect(room(f.sql, "jo")).not.toBe(name);
  })(),
);

it("kitshn ready knows what this kitshn offers", () =>
  inWorld(async () => {
    const { said } = await terminals.get("jo")!("ready room.rename app-jo");
    expect(said).not.toContain("does not advertise");
  })());

it("kitshn mcp takes a renewed login of the same person, and stops for another one", () =>
  inWorld(async () => {
    const [jo, owner] = [logins.get("jo")!, logins.get("owner")!];
    const mine = jo.read();
    const before = room(f.sql, "jo");
    const call = (id: number) =>
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "room.rename", arguments: { roomId: "room-jo", name: "By mcp " + id } },
        }) + "\n",
      );
    const answered: string[] = [];
    const until = (count: number) => vi.waitFor(() => expect(answered).toHaveLength(count));
    async function* input() {
      yield call(1);
      await until(1);
      const kitshn = await accessToken("admin", { email: "jo@example.com" });
      const renewed = { ...mine, kitshn };
      const store = { read: async () => renewed, write: async () => "" };
      jo.write({ ...renewed, identity: (await connectIdentity(origin, kitshn, jo.fetch as never, store))! });
      yield call(2);
      await until(2);
      jo.write(owner.read());
      yield call(3);
      // An agent leaves the input open.
      await new Promise(() => {});
    }
    const { code, said } = await terminals.get("jo")!("mcp", {
      input,
      out: (line: string) => void answered.push(line),
    });
    jo.write(mine);
    expect(code, said).toBe(1);
    expect(answered).toHaveLength(3);
    for (const line of answered.slice(0, 2))
      expect(line).toContain("Only the person of this login can open https://home.example.com/ask/");
    const read = await terminals.get("jo")!(`op ask.read {"askId":"${ASK.exec(answered[0]!)![1]}"}`);
    expect(read.said).toContain("Waiting for the passkey of jo. Only they can open askUrl");
    expect(answered[2]).toContain("Another person signed in on this computer");
    expect(room(f.sql, "jo")).toBe(before);
  })());

it.each(["op", "tool call"])(
  "kitshn %s with a login from before combined approvals gives the link too",
  (command) =>
    inWorld(async () => {
      const jo = logins.get("jo")!;
      const { identity: _, ...old } = jo.read();
      jo.write(old);
      const args = command + ' room.rename {"roomId":"room-jo","name":"Renewed ' + command + '"}';
      const { code, said } = await terminals.get("jo")!(args);
      expect(code, said).toBe(3);
      expect(jo.read().identity).toBeDefined();
      expect(await settle(ASK.exec(said)![1]!)).toEqual(["jo verify 200"]);
      expect((await terminals.get("jo")!(args)).code).toBe(0);
      expect(room(f.sql, "jo")).toBe("Renewed " + command);
    })(),
);
it("kitshn mcp with a login from before combined approvals gives the link too", () =>
  inWorld(async () => {
    const jo = logins.get("jo")!;
    const { identity: _, ...old } = jo.read();
    jo.write(old);
    const params = { name: "room.rename", arguments: { roomId: "room-jo", name: "By an agent" } };
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) + "\n";
    async function* input() {
      yield new TextEncoder().encode(line);
    }
    const { said } = await terminals.get("jo")!("mcp", { input });
    expect(said).toMatch(ASK);
    expect(jo.read().identity).toBeDefined();
  })());
