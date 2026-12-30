// One rule for the approvals of every command, against a fake kitshn that asks once for one operation. `publish` and
// `address` go on in their own way after an approval, so their own tests have the same cases.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { COMMAND_SPECS, WAIT_FLAG, flagsOf, withDefaults } from "./commands.ts";
import { ask, fakeKitshn, fakeMachine, refuse, run, type FakeKitshn, type Recorded } from "./testkit.ts";

type Decision = "pending" | "once" | "1h" | "24h" | "denied" | "used" | "changed";

/** Stands for the address of the fake server in a command. */
const SERVER = "<server>";
let server: FakeKitshn;
let dir: string;
let out: string[];
let err: string[];
/** The operation that needs an approval, and what its request says. */
let guarded: string;
let decision: Decision;
/** Several people decide. */
let several: boolean;
/** The body of the call that the open request is about, without the key that is new in each call. */
let asked: string | null;
let requests: number;
/** Reads of the request before somebody decides. */
let reads: number;
/** The approval does not cover the call, so that it asks again. */
let useless: boolean;

const machine = fakeMachine((input) => ({
  ready: (session) => {
    if (input["stdin"] !== true) session.send({ channel: "exit", stream: 0, code: 0, signal: null });
  },
  frame: (session, frame) => {
    if (frame.channel === "stdin")
      session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
    if (frame.channel === "close") session.send({ channel: "exit", stream: 0, code: 0, signal: null });
  },
}));

function request() {
  const approved = !["pending", "denied", "changed"].includes(decision);
  const next = {
    pending: { kind: "wait", onApproval: "returnToClient" },
    once: { kind: "retryExact" },
    // kitshn answers so for each approval that gave a share for a time.
    "1h": { kind: "verify", reason: "grants" },
    "24h": { kind: "verify", reason: "grants" },
    denied: { kind: "stop", reason: "denied" },
    used: { kind: "verify", reason: "consumed" },
    changed: { kind: "resubmit", reason: "changed" },
  };
  const state = approved ? "approved" : decision === "changed" ? "expired" : decision;
  return {
    askId: `ask-${requests}`,
    op: guarded,
    state,
    callerName: "Agent",
    approverName: "Robin",
    text: "do this",
    effects: ["It changes something."],
    job: null,
    used: decision === "used",
    expiresAt: Date.now() + 60_000,
    answer: approved ? { byName: "Robin", duration: decision === "used" ? "once" : decision } : null,
    next: "Read the target.",
    nextAction: next[decision],
  };
}

function answer(call: Recorded) {
  const name = call.path.replace("/op/", "");
  const input = (call.input ?? {}) as Record<string, unknown>;
  if (name === "ask.read") {
    if (reads-- > 0)
      return run({ ...request(), state: "pending", answer: null, nextAction: { kind: "wait" } });
    return run(request());
  }
  if (name === "state.read")
    return run({
      viewer: { memberId: "agent", name: "Agent" },
      places: [{ placeId: "box", name: "box", os: "linux x64", connected: true }],
      cards: [
        { id: "web", name: "web", look: "service", roomId: "team", placeId: "box", capabilities: {} },
        {
          id: "board",
          name: "board",
          look: "site",
          roomId: "team",
          placeId: null,
          capabilities: { data: { config: { state: true } } },
        },
      ],
      rooms: [{ id: "team", name: "team" }],
      members: [],
      myAsks: [],
      asksToAnswer: [],
    });
  if (name === guarded) {
    const body = JSON.stringify({ ...input, key: undefined });
    const approved = asked === body && ["once", "1h", "24h"].includes(decision) && !useless;
    if (!approved) {
      if (asked !== body || useless || decision === "changed") requests += 1;
      // The new request is about what is there now.
      if (decision === "changed" && asked !== null) decision = "once";
      asked = body;
      const reply = ask(`ask-${requests}`);
      return several ? { ...reply, json: { ...(reply.json as object), identityRequest: true } } : reply;
    }
    if (decision === "once") decision = "used";
  }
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
  if (name === "stores.check")
    return run({
      cardId: "web",
      appKey: "web",
      bindings: {},
      keys: [],
      blocksDeploy: [],
      breaksPreviews: [],
    });
  if (name === "subscriptions.list") return run({ subscriptions: [] });
  if (name === "ssh-agent.identities") return run({ identities: [] });
  if (input["wait"] === true) return run({ kind: "done", exitCode: 0, signal: null, stdout: "", stderr: "" });
  if (input["detach"] === true) return run({ kind: "started", jobId: "j1" });
  if (name === "exec.run") return machine.grant(call);
  if (name === "compose.rollback")
    return run({ releaseTag: "r2", commit: null, previousReleaseTag: "r1", retainedReleases: [] });
  if (name === "compose.restart") return run({ releaseTag: null });
  return run({});
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-approval-"));
  [out, err, asked, requests, reads] = [[], [], null, 0, 0];
  [decision, several, useless] = ["pending", false, false];
  mkdirSync(join(dir, "site"));
  writeFileSync(join(dir, "site/index.html"), "hi");
  writeFileSync(
    join(dir, "kitshn.recipe.ts"),
    'import { action, cardActions, defineApps } from "kitshn";\nexport default defineApps({ web: cardActions({ card: "web", actions: { go: action({ title: "Go", level: "use", run: () => ["go"] }) } }) });\n',
  );
  mkdirSync(join(dir, "app"));
  writeFileSync(
    join(dir, "app/kitshn.recipe.ts"),
    'import { compose, defineApps, secret } from "kitshn";\nexport default defineApps({ web: compose({ card: "web", file: "compose.yaml", env: { TOKEN: secret.string() } }) });\n',
  );
  server = await fakeKitshn(answer);
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

const cli = (argv: readonly string[], env: Record<string, string> = {}, io: object = {}) =>
  runCli(
    argv.map((word) => (word === SERVER ? server.url : word)),
    {
      env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", ...env },
      cwd: dir,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      write: () => {},
      writeErr: () => {},
      stdin: async () => "value",
      vaultKeychain: null,
      openSocket: machine.open,
      sleep: async () => {},
      ...io,
    },
  );
const sent = () => server.calls.filter(({ path }) => path === "/op/" + guarded);
const bodies = () => sent().map(({ input }) => ({ ...(input as object), key: undefined }));

const COMMANDS: readonly (readonly [name: string, op: string, argv: readonly string[]])[] = [
  ["op", "card.move", ["op", "card.move", '{"cardId":"web","toRoomId":"r"}']],
  ["vault set", "secrets.set", ["vault", "set", "web", "TOKEN"]],
  ["cp", "exec.run", ["cp", "site", "box:/srv"]],
  ["run", "exec.run", ["run", "box", "--no-stdin", "--", "df"]],
  ["run --json", "exec.run", ["run", "box", "--json", "--", "df"]],
  ["do", "action.backup", ["do", "web", "backup", "target=s3", "--json"]],
  ["deploy", "actions.configure", ["deploy"]],
  ["clip", "clipboard.write", ["clip"]],
  ["rollback", "compose.rollback", ["rollback", "web", "--dir", "site"]],
  ["restart", "compose.restart", ["restart", "web"]],
  ["limits", "site.configure", ["limits", "board", "--per-day", "5"]],
  ["domains", "domains.add", ["domains", "add", "app.garden.example"]],
  ["ssh-agent list", "ssh-agent.identities", ["ssh-agent", "list", "--target", "box", "--json"]],
  ["check", "stores.check", ["check", "--dir", "app", "--server", SERVER]],
  ["check, for its first read", "deploy.context", ["check", "--dir", "app", "--server", SERVER]],
  ["types", "deploy.context", ["types", "--dir", "app", "--server", SERVER]],
];
const waits = (argv: readonly string[], ...flag: string[]) => {
  const at = argv.indexOf("--");
  return at < 0 ? [...argv, ...flag] : [...argv.slice(0, at), ...flag, ...argv.slice(at)];
};

describe.each(COMMANDS)("%s, when it needs an approval", (_, op, argv) => {
  beforeEach(() => void (guarded = op));

  it.each([false, true])(
    "prints the link at once and ends with exit 3, and the same command finishes (several people: %s)",
    async (severalPeople) => {
      several = severalPeople;
      expect(await cli(argv)).toBe(EXIT.asked);
      const link = `${server.url}/ask/ask-1${several ? "?request=1" : ""}`;
      expect(err.find((line) => line.includes("/ask/"))!.split("\n")[0]).toContain(link);
      // A pipe loses the exit code.
      expect(err.at(-1)).toBe("Waits for approval. Nothing ran yet.");
      expect(server.calls.map(({ path }) => path)).not.toContain("/op/ask.read");
      expect(sent()).toHaveLength(1);
      decision = "once";
      expect(await cli(argv), err.join("\n")).toBe(EXIT.ok);
      expect(bodies()).toEqual([bodies()[0], bodies()[0]]);
    },
  );

  it.each([
    [["--wait-for-approval"], {}],
    [["--wait-for-approval", "60"], {}],
    [[], { KITSHN_WAIT_FOR_APPROVAL: "60" }],
  ])("waits with %j and %j, and sends exactly the same call again", async (flag, env) => {
    [decision, reads] = ["once", 2];
    expect(await cli(waits(argv, ...flag), env), err.join("\n")).toBe(EXIT.ok);
    expect(bodies()).toEqual([bodies()[0], bodies()[0]]);
    expect(err.find((line) => line.includes("/ask/"))).toContain(
      `${op} waits for approval: ${server.url}/ask/ask-1`,
    );
    expect(err.join("\n")).toContain("Waiting for Robin to approve: do this");
    expect(err.join("\n")).not.toContain("Nothing ran yet");
  });

  it.each(["1h", "24h"] as const)("goes on after an approval for %s", async (time) => {
    decision = time;
    expect(await cli(waits(argv, "--wait-for-approval")), err.join("\n")).toBe(EXIT.ok);
    expect(sent()).toHaveLength(2);
  });

  it.each(["once", "1h"] as const)("starts no loop when an approval (%s) does not run it", async (time) => {
    [decision, useless] = [time, true];
    expect(await cli(waits(argv, "--wait-for-approval"))).toBe(EXIT.asked);
    expect(sent()).toHaveLength(2);
    expect(err.join("\n")).toContain("/ask/ask-2");
  });

  it.each(["denied", "used"] as const)("sends nothing again after %s", async (end) => {
    decision = end;
    expect([EXIT.failed, EXIT.remote]).toContain(await cli(waits(argv, "--wait-for-approval")));
    expect(sent()).toHaveLength(1);
  });

  it("makes one new request after a change, and waits for that one", async () => {
    decision = "changed";
    expect(await cli(waits(argv, "--wait-for-approval")), err.join("\n")).toBe(EXIT.ok);
    expect(bodies()).toEqual([bodies()[0], bodies()[0], bodies()[0]]);
    expect(err.join("\n")).toContain("/ask/ask-2");
  });

  it("ends with exit 3 when nobody answers in time", async () => {
    expect(await cli(waits(argv, "--wait-for-approval", "0.02"))).toBe(EXIT.asked);
    expect(sent()).toHaveLength(1);
    expect(err.at(-1)).toBe("Waits for approval. Nothing ran yet.");
  });
});

describe("the state in JSON", () => {
  it.each(COMMANDS.filter(([, , argv]) => argv[0] === "op" || argv.includes("--json")))(
    "is one document on stdout, with the link: %s",
    async (_, op, argv) => {
      guarded = op;
      const waiting = { state: "waiting", askId: "ask-1", askUrl: `${server.url}/ask/ask-1` };
      expect(await cli(argv)).toBe(EXIT.asked);
      expect(out.map((line) => JSON.parse(line))).toEqual([waiting]);
      out = [];
      expect(await cli(waits(argv, "--wait-for-approval", "0.02"))).toBe(EXIT.asked);
      expect(out.map((line) => JSON.parse(line))).toEqual([waiting]);
      [out, decision] = [[], "once"];
      expect(await cli(waits(argv, "--wait-for-approval"))).toBe(EXIT.ok);
      expect(out).toHaveLength(1);
    },
  );
});

it("says that a step before the request ran already, and how the command goes on by itself", async () => {
  guarded = "localhost.share";
  await server.close();
  server = await fakeKitshn((call) =>
    call.path === "/op/card.create" ? run({ cardId: "port" }) : answer(call),
  );
  expect(
    await cli(["share", "5173", "--room", "team", "--machine", "box", "--hostname", "a.example.com"]),
  ).toBe(EXIT.asked);
  expect(err.join("\n")).toContain("This command asks more than once. Add --wait-for-approval");
  expect(err.at(-1)).toBe("Waits for approval. This step did not run yet.");
});

it("never sends a detached command again, and names the Job that the approval started", async () => {
  await server.close();
  server = await fakeKitshn((call) =>
    call.path === "/op/exec.run"
      ? ask("ask-1")
      : call.path === "/op/ask.read"
        ? run({
            ...request(),
            state: "approved",
            job: "Job j7 started.",
            nextAction: { kind: "followJob", cardId: "box", jobId: "j7" },
          })
        : answer(call),
  );
  [guarded, requests] = ["exec.run", 1];
  const argv = ["run", "box", "--detach", "--", "sleep", "9"];
  expect(await cli(argv)).toBe(EXIT.asked);
  expect(err.join("\n")).toContain("Do not send it again. To see how it goes: kitshn asks show");
  expect(err.join("\n")).not.toContain("Run the same command again");
  server.calls.length = 0;
  expect(await cli(waits(argv, "--wait-for-approval")), err.join("\n")).toBe(EXIT.ok);
  expect(out).toEqual(["j7"]);
  expect(sent()).toHaveLength(1);
});

describe("--wait-for-approval [seconds]", () => {
  const flag = "--" + WAIT_FLAG;

  it.each([
    [
      ["op", flag, "card.move", "{}"],
      ["op", `${flag}=300`, "card.move", "{}"],
    ],
    [
      ["op", "card.move", "{}", flag],
      ["op", "card.move", "{}", `${flag}=300`],
    ],
    [
      ["op", "card.move", "{}", `${flag}=300`],
      ["op", "card.move", "{}", `${flag}=300`],
    ],
    [
      ["publish", flag, "2026-report"],
      ["publish", `${flag}=300`, "2026-report"],
    ],
    [
      ["publish", flag, "60", "2026-report"],
      ["publish", `${flag}=60`, "2026-report"],
    ],
    [
      ["publish", flag, "5min-read"],
      ["publish", `${flag}=300`, "5min-read"],
    ],
    [
      ["deploy", flag, "--app", "web"],
      ["deploy", `${flag}=300`, "--app", "web"],
    ],
    [
      ["run", "box", flag, "--", "tool", flag, "5"],
      ["run", "box", `${flag}=300`, "--", "tool", flag, "5"],
    ],
  ])("reads %j", (typed, words) => {
    expect(withDefaults(typed)).toEqual(words);
  });

  it("works before another argument, before the command and at the end", async () => {
    guarded = "card.move";
    const input = '{"cardId":"web","toRoomId":"r"}';
    for (const argv of [
      ["op", flag, "card.move", input],
      [flag, "op", "card.move", input],
      [flag, "60", "op", "card.move", input],
      ["op", "card.move", input, flag],
      ["op", "card.move", input, flag + "=300"],
    ]) {
      [decision, asked] = ["once", null];
      server.calls.length = 0;
      expect(await cli(argv), argv.join(" ") + err.join("\n")).toBe(EXIT.ok);
      expect(sent()).toHaveLength(2);
    }
  });

  it.each(["5m", "1h", "1h30m", "90s", "10MIN"])(
    "refuses %s, and never gives it to a remote command",
    async (time) => {
      for (const argv of [
        ["run", "box", "--detach", flag, time, "cmd"],
        ["run", "box", "--detach", flag, time, "--", "cmd"],
        ["do", "web", "backup", "--detach", flag, time],
        ["ssh-agent", "list", "--target", "box", flag, time],
      ]) {
        err = [];
        expect(await cli(argv)).toBe(EXIT.usage);
        expect(err[0]).toContain("takes positive seconds up to 86400.");
      }
      expect(server.calls).toHaveLength(0);
    },
  );

  it.each(["", "0"])("does not wait with KITSHN_WAIT_FOR_APPROVAL=%j", async (value) => {
    guarded = "card.move";
    expect(await cli(["op", "card.move", "{}"], { KITSHN_WAIT_FOR_APPROVAL: value })).toBe(EXIT.asked);
    expect(server.calls).toHaveLength(1);
  });

  it("refuses a variable that is no time, before anything is sent", async () => {
    for (const value of ["soon", "-1", "86401"])
      expect(await cli(["op", "card.move", "{}"], { KITSHN_WAIT_FOR_APPROVAL: value })).toBe(EXIT.usage);
    expect(err[0]).toContain("KITSHN_WAIT_FOR_APPROVAL takes positive seconds up to 86400.");
    expect(server.calls).toHaveLength(0);
  });

  const having = (flag: string) =>
    COMMAND_SPECS.filter((spec) => flagsOf(spec).some(({ name }) => name === flag));

  it("is a flag of every command that can call a server, except those that never ask", () => {
    const waiting = new Set(having(WAIT_FLAG));
    const without = having("server").filter((spec) => !waiting.has(spec));
    expect(without.map(({ name }) => name)).toEqual([
      "ls",
      "show",
      "ready",
      "usage",
      "whoami",
      "connection",
      "draft",
      "login",
      "export",
      "mcp",
      "requests",
      "asks",
      // The daemon binary: a list from this machine, the invite code, and the daemon itself.
      "ops",
      "join",
      "run",
    ]);
  });

  it("names each command with the flag that has its cases somewhere else", () => {
    const here = new Set(COMMANDS.map(([, , argv]) => argv[0]));
    const elsewhere = [...new Set(having(WAIT_FLAG).map(({ name }) => name))].filter(
      (name) => !here.has(name),
    );
    // A new command belongs into COMMANDS. These call kitshn through the same client (`withApprovals`), or have a test
    // file of their own.
    expect(elsewhere).toEqual([
      "try",
      "redeploy",
      "logs",
      "stats",
      "access",
      "publish",
      "address",
      "share",
      "ssh",
      "forward",
      "connect",
      "send",
      "jobs",
      "paste",
      "git-cred",
      "tool",
      "state",
      "inspect",
      "plugins",
    ]);
  });
});

describe("kitshn asks show and cancel", () => {
  beforeEach(() => {
    guarded = "card.move";
    requests = 1;
  });

  it("shows what a request is about, its state and the next step", async () => {
    expect(await cli(["asks", "show", `${server.url}/ask/ask-1?request=1`])).toBe(EXIT.ok);
    expect(out).toEqual([
      "Agent asks to do this",
      "  · It changes something.",
      "State: pending",
      "Approver: Robin",
      expect.stringMatching(/^Open until: 20/),
      `Link: ${server.url}/ask/ask-1`,
      "Next: Share the link with an approver. Run the same command again after the approval.",
    ]);
    for (const [state, next] of [
      ["once", "Run the same command again now. It runs once."],
      ["1h", "The approval counts for a time. Run the same command again."],
      ["changed", "ended and nothing ran. Run the same command again."],
      ["denied", "Read the target."],
    ] as const) {
      [out, decision] = [[], state];
      expect(await cli(["asks", "show", "ask-1"])).toBe(EXIT.ok);
      expect(out.at(-1)).toContain(next);
    }
    out = [];
    expect(await cli(["asks", "show", "ask-1", "--json"])).toBe(EXIT.ok);
    expect(JSON.parse(out[0]!)).toMatchObject({ askId: "ask-1", state: "denied" });
  });

  it("says that there is no such request", async () => {
    await server.close();
    server = await fakeKitshn(() => refuse("No Ask nope.", "not-found"));
    for (const verb of ["show", "cancel"]) expect(await cli(["asks", verb, "nope"])).toBe(EXIT.usage);
    expect(err.join("\n")).toContain("No Ask nope.");
  });

  it("takes back a request, and says why it cannot", async () => {
    expect(await cli(["asks", "cancel", `${server.url}/ask/ask-1?request=1`, "--json"])).toBe(EXIT.ok);
    expect(server.calls.map(({ path, input }) => [path, input])).toEqual([
      ["/op/ask.cancel", { askId: "ask-1" }],
    ]);
    expect(JSON.parse(out[0]!)).toEqual({ askId: "ask-1", state: "cancelled" });
    await server.close();
    server = await fakeKitshn(() => refuse("This request already ran.", "invalid"));
    expect(await cli(["asks", "cancel", "ask-1"])).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("This request already ran.");
    expect(server.calls).toHaveLength(1);
  });
});

describe("a detached command", () => {
  it("goes out again when it has input, because its approval does not start it", async () => {
    [guarded, decision] = ["exec.run", "once"];
    const input = '{"cardId":"box","argv":["x"],"detach":true,"stdin":true}';
    expect(await cli(["op", "exec.run", input, "--wait-for-approval"]), err.join("\n")).toBe(EXIT.ok);
    expect(sent()).toHaveLength(2);
    [decision, asked] = ["pending", null];
    expect(await cli(["op", "exec.run", input])).toBe(EXIT.asked);
    expect(err.join("\n")).toContain("Run the same command again");
    expect(err.join("\n")).not.toContain("starts by itself");
  });
});

it.each([
  ["denied", "The caller cancelled this Ask."],
  ["expired", "Expired without an answer. Make the call again to make a new Ask."],
])("says what kitshn says about a request that got no approval (%s)", async (state, next) => {
  guarded = "card.move";
  await server.close();
  server = await fakeKitshn((call) =>
    call.path === "/op/ask.read"
      ? run({ ...request(), state, answer: null, next, nextAction: { kind: "stop", reason: "cancelled" } })
      : answer(call),
  );
  expect(await cli(["op", "card.move", "{}", "--wait-for-approval"])).toBe(EXIT.failed);
  expect(err.join("\n")).toContain(`card.move: ${next}`);
  expect(err.join("\n")).not.toContain("denied");
});

it("copies no file from a machine that went away while the other machine waits for its approval", async () => {
  const source = fakeMachine(() => ({
    ready(session) {
      const about = JSON.stringify({ size: 5, mode: 0o600, sha256: "x" });
      session.send({ channel: "stdout", stream: 0, bytes: Buffer.from(about) });
      setTimeout(() => session.close(1011, "gone"), 20);
    },
  }));
  await server.close();
  server = await fakeKitshn((call) => {
    const { argv } = (call.input ?? {}) as { argv?: readonly string[] };
    if (call.path === "/op/exec.run") return argv?.[1] === "write-to" ? ask("ask-1") : source.grant(call);
    if (call.path !== "/op/state.read") return answer(call);
    const place = { os: "linux x64", connected: true };
    return run({
      viewer: { memberId: "agent", name: "Agent" },
      places: [
        { placeId: "box", name: "box", ...place },
        { placeId: "nas", name: "nas", ...place },
      ],
      cards: [],
      rooms: [],
      members: [],
      myAsks: [],
      asksToAnswer: [],
    });
  });
  guarded = "exec.run";
  const argv = ["cp", "box:/a.bin", "nas:/srv", "--wait-for-approval", "60"];
  const io = { openSocket: source.open, sleep: () => new Promise<void>((done) => setTimeout(done, 2)) };
  expect(await cli(argv, {}, io)).not.toBe(EXIT.asked);
  expect(err.join("\n")).toContain("Stopped waiting for the approval of exec.run.");
  expect(sent()).toHaveLength(2);
});
