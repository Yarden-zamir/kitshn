// Every word that Tab writes works on Enter. This walks each place of the registry that takes the name of a card, a
// machine, a store, a Room or a Member: it takes the word that Tab offers there, runs the line, and wants the id to
// reach kitshn. A new place fails until a line stands for it here.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import { flagsFor, specsOf, type Completes } from "./commands.ts";
import { NAMED_OPS } from "./named-ops.testkit.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn } from "./testkit.ts";

const card = (id: string, name: string, look: string, capabilities: object = {}) => ({
  id,
  name,
  look,
  roomId: "r-1",
  placeId: "p-1",
  wires: [],
  capabilities: { workload: { config: { driver: look, port: 5432, protocol: "tcp" } }, ...capabilities },
});
const wire = {
  id: "w-1",
  targetKind: "card",
  targetId: "x7fk2p",
  who: "m-1",
  level: "use",
  ops: null,
  endsAt: null,
  needsPasskey: false,
  asks: null,
};
const STATE = {
  viewer: { memberId: "m-0", name: "Alex" },
  members: [
    { id: "m-0", name: "Alex" },
    { id: "m-1", name: "Sam Lee" },
  ],
  places: [{ placeId: "p-1", name: "Big Box", connected: true, protocol: "4.6", os: "linux x64" }],
  rooms: [{ id: "r-1", name: "Family Trips", parentRoomId: null, wires: [] }],
  zone: "example.com",
  cards: [
    {
      ...card("x7fk2p", "Climbing Log", "compose", {
        actions: { config: { go: { title: "Go", run: ["x"], level: "use", params: {} } } },
      }),
      wires: [wire],
    },
    card("d-1", "Main DB", "port"),
    card("s-1", "Home Keys", "vault", { values_meta: { config: {} } }),
    card("y-1", "My Page", "site", { data: { config: { state: true } } }),
    { ...card("p-1", "Big Box", "place"), placeId: null },
  ],
  myAsks: [],
  asksToAnswer: [],
};
/** The word that Tab writes for each kind of place, and the id that has to reach kitshn. */
const WORDS = {
  card: ["climbing-log", "x7fk2p"],
  port: ["main-db", "d-1"],
  site: ["my-page", "y-1"],
  store: ["home-keys", "s-1"],
  machine: ["big-box", "p-1"],
  room: ["family-trips", "r-1"],
  member: ["sam-lee", "m-1"],
} as const;
function kindOf(completes: Completes | undefined): keyof typeof WORDS | null {
  if (typeof completes === "object" && "look" in completes)
    return completes.look.includes("port")
      ? "port"
      : completes.look.includes("site")
        ? "site"
        : completes.look.includes("compose")
          ? "card"
          : "machine";
  switch (completes) {
    case "card":
    case "action-card":
    case "target":
      return "card";
    case "machine":
    case "ssh-end":
    case "cp-end":
      return "machine";
    case "store":
    case "stores":
      return "store";
    case "room":
    case "member":
      return completes;
    default:
      return null;
  }
}

const GRANT = "--level use --permanent";
/** A line for each place. `@` is the word that Tab writes there. */
const LINES: Readonly<Record<string, string>> = {
  "ls 0": "ls @",
  "show 0": "show @",
  "ready 1": "ready exec.run @",
  "ready wire.set 0": `ready wire.set @ m-1 ${GRANT}`,
  "ready wire.set 1": `ready wire.set x7fk2p @ ${GRANT}`,
  "ready wire.set --approver": `ready wire.set x7fk2p m-0 ${GRANT} --approver @`,
  "apply --machine": "apply --machine @",
  "deploy --room": "deploy --room @",
  "deploy --to": "deploy --to @",
  "redeploy 0": "redeploy @",
  "rollback 0": "rollback @",
  "restart 0": "restart @",
  "logs 0": "logs @ --plugin compose",
  "connection 0": "connection @",
  "stats 0": "stats @",
  "access 0": "access @",
  "access grant 0": `access grant @ m-1 ${GRANT}`,
  "access grant 1": `access grant x7fk2p @ ${GRANT}`,
  "access grant --approver": `access grant x7fk2p m-0 ${GRANT} --approver @`,
  "access edit --approver": "access edit w-1 --approver @",
  "address 0": "address @ new.example.com",
  "limits 0": "limits @ --per-day 5",
  "publish --to": "publish page.html --to @",
  "publish --room": "publish page.html --room @",
  "share --machine": "share 3000 --machine @",
  "share --room": "share 3000 --machine p-1 --room @",
  "share --card": "share localhost:3000 --hostname h.example.com --card @",
  "run 0": "run @ --json -- ls",
  "run --secrets": "run p-1 --json --secrets @ -- ls",
  "draft 0": "draft @ go --detach",
  "do 0": "do @ go --json",
  "do --secrets": "do x7fk2p go --json --secrets @",
  "ssh 0": "ssh @",
  "forward 0": "forward @ 8080",
  "connect 0": "connect @",
  "cp 0": "cp @/x .",
  "cp 1": "cp page.html @/x",
  "send 1": "send page.html @",
  "jobs 0": "jobs @",
  "jobs logs 0": "jobs logs @ j-1",
  "jobs attach 0": "jobs attach @ j-1",
  "jobs stop 0": "jobs stop @ j-1",
  "vault list 0": "vault list @",
  "vault run 0": "vault run @ -- true",
  "vault get 0": "vault get @ KEY",
  "vault set 0": "vault set @ KEY",
  "vault delete 0": "vault delete @ KEY",
  "clip --to": "clip --to @",
  "clip --card": "clip --card @",
  "paste --from": "paste --from @",
  "paste --card": "paste --card @",
  "ssh-agent --target": "ssh-agent --target @ -- ssh-add -l",
  "ssh-agent list --target": "ssh-agent list --target @",
};
/** Lines for a word that two kinds of flags treat differently. */
const MORE = [
  "stats @ --kind compose",
  "run p-1 --json --secrets y-1,@ -- ls",
  "logs @ --plugin compose --live",
  "logs @ --plugin service",
  "logs @ --plugin service --live",
  "logs @",
  "stats @ --kind place",
  "jobs @ j-1",
  "clip --clear --card @",
];

const places = specsOf("app")
  .filter((spec) => !spec.hidden)
  .flatMap((spec) =>
    [undefined, ...(spec.subcommands ?? [])].flatMap((sub) => {
      const words = [spec.name, ...(sub === undefined ? [] : [sub.name])].join(" ");
      const flags = flagsFor(spec, "app", sub?.name ?? "").filter(
        (flag) => sub === undefined || spec.arity === undefined || flag.only?.includes(sub.name),
      );
      return [
        ...((sub ?? spec).args ?? []).map(
          (completes, index) => [`${words} ${index}`, kindOf(completes)] as const,
        ),
        ...flags.map((flag) => [`${words} --${flag.name}`, kindOf(flag.completes)] as const),
      ];
    }),
  )
  .flatMap(([place, kind]) => (kind === null ? [] : [{ place, kind }]));

let dir: string;
let server: FakeKitshn;
/** The ops that got a name. */
const named = new Set<string>();
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-names-"));
  writeFileSync(join(dir, "page.html"), "<p>hello</p>");
  const names = Object.values(WORDS).map(([word]) => word);
  const passive = (name: string) => ({ name, _meta: { "kitshn.com/passive": 1 } });
  server = await fakeKitshn(({ path, input }) => {
    if (path === "/op/state.read") return run(STATE);
    if (path === "/mcp")
      return {
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: { tools: ["state.read", "state.access", "state.readiness"].map(passive) },
        },
      };
    if (path === "/op/deploy.context")
      return run({
        zone: "example.com",
        zones: ["example.com"],
        rooms: [],
        members: [],
        stores: {},
        plugins: {},
        trustedOwners: [],
      });
    const name = names.find((word) => JSON.stringify(input).includes(`"${word}"`));
    if (path === "/op/state.readiness")
      return run({
        decision: name ? "unavailable" : "approval",
        reason: name ? "unavailable" : "approval",
        message: "",
        action: "stop",
        requirements: [],
        checkedAt: 1,
        observedAt: null,
        unconfirmed: [],
      });
    // The first call with an id waits for an approval, so nothing goes on after it.
    if (name === undefined) return ask("a1");
    const op = path.replace(/^\/op\//, "");
    named.add(op);
    const message = NAMED_OPS[op]?.[1] ?? (() => `${op} is missing in NAMED_OPS`);
    // A store of a run is looked up after its machine, so only that text is another one.
    return refuse(
      (input as { cardId?: string }).cardId === name ? message(op, name) : `No card ${name}.`,
      "not-found",
    );
  });
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});
const cli = async (words: readonly string[]) => {
  const out: string[] = [];
  await runCli(words, {
    env: {
      KITSHN_SERVER: server.url,
      KITSHN_TOKEN: "id:secret",
      XDG_CACHE_HOME: join(dir, "cache"),
      XDG_CONFIG_HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      PATH: process.env["PATH"],
    },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    write: () => {},
    stdin: async () => "text",
    input: async function* () {
      yield new TextEncoder().encode("text");
    },
    login: { read: async () => null, write: async () => "none" },
    vaultKeychain: null,
  });
  return out;
};

it("has a line for each place that takes a name", () => {
  expect(places.map(({ place }) => place).sort()).toEqual(Object.keys(LINES).sort());
});

it.each([
  ...places.map(({ place, kind }) => ({ line: LINES[place] ?? "", kind })),
  ...MORE.map((line) => ({
    line,
    kind: line.includes("--secrets")
      ? ("store" as const)
      : /^clip|place$/.test(line)
        ? ("machine" as const)
        : ("card" as const),
  })),
])("takes the word that Tab writes: $line", async ({ line, kind }) => {
  const [word, id] = WORDS[kind];
  const words = line.split(" ");
  const at = words.findIndex((each) => each.includes("@"));
  if (line.startsWith("apply"))
    writeFileSync(
      join(dir, "kitshn.recipe.ts"),
      'import { defineApps, service } from "kitshn";\nexport default defineApps({ sync: service({ command: ["x"] }) });\n',
    );
  if (line.startsWith("deploy")) {
    writeFileSync(
      join(dir, "kitshn.recipe.ts"),
      'import { defineApps, site } from "kitshn";\nexport default defineApps({ page: site({ output: "dist" }) });\n',
    );
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.html"), "<p>hello</p>");
  }
  const tab = await cli([
    "__complete",
    "--shell",
    "zsh",
    "--",
    ...words.slice(0, at),
    words[at]!.split("@")[0]!,
  ]);
  const typed = words[at]!.split("@")[0]! + word + (line.startsWith("cp") ? ":" : "");
  expect(tab.map((each) => each.split("\t")[0])).toContain(typed);
  server.calls.length = 0;
  const said = await cli(words.map((each) => each.replace("@", word + (line.startsWith("cp") ? ":" : ""))));
  // These answer from the map alone.
  const local = ["ls", "show", "draft", "connection"].includes(words[0]!);
  const sent = server.calls.filter(({ path }) => path !== "/op/state.read" && path !== "/mcp");
  expect(local ? said.join("\n") : JSON.stringify(sent.map(({ input }) => input)), said.join("\n")).toContain(
    local ? id : `"${id}"`,
  );
});

it("sends a name only to ops whose answer the edge proves", () => {
  // `diagnostics.read` belongs to `inspect` of the daemon.
  expect([...named, "diagnostics.read"].sort()).toEqual(Object.keys(NAMED_OPS).sort());
});
