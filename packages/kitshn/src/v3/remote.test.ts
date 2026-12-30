import {
  INITIAL_CREDIT_BYTES,
  KEEPALIVE_MS,
  SESSION_CLOSE,
  STREAM_WINDOW_BYTES,
  STREAM_WINDOW_EXTRA,
  STREAM_WINDOW_MAX_BYTES,
  type SessionGrant,
  type SessionFrame,
} from "@kitshn/core/client";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { credentials, type OpClient } from "./client.ts";
import type { CliIo, LocalSignal } from "./common.ts";
import { KeychainUnavailable, type LoginStore, type LoginTokens } from "./login.ts";
import {
  SSH_PROXY_FLAG,
  askIdOf,
  cpEnd,
  exitCodeOf,
  githubMasked,
  sshArgs,
  tarCreate,
  tarExtract,
} from "./remote.ts";
import type { Fetch } from "./client.ts";
import { Session, bridgeDial, dialOf, StreamWindows, pumpJob, relayProblem, sessionKey } from "./session.ts";
import { runSshShim, sshShimArgs } from "./ssh-shim.ts";
import { NAMED_OPS } from "./named-ops.testkit.ts";
import {
  ask,
  echoJob,
  fakeKitshn,
  fakeMachine,
  refuse,
  run,
  type FakeKitshn,
  type FakeMachine,
  type FakeJob,
  type FakeSession,
  type Recorded,
  type Reply,
} from "./testkit.ts";

const STATE = {
  places: [
    { placeId: "place-1", name: "box", os: "linux x64" },
    { placeId: "place-2", name: "Pi" },
  ],
  cards: [
    { id: "place-1", look: "place", placeId: null, capabilities: { place: { config: {} } } },
    {
      id: "web",
      name: "Photo library",
      look: "compose",
      placeId: "place-1",
      capabilities: { workload: { config: { driver: "compose" } } },
    },
    {
      id: "db",
      look: "port",
      placeId: "place-1",
      capabilities: { workload: { config: { driver: "port", port: 5432, protocol: "tcp" } } },
    },
  ],
  myAsks: [],
  asksToAnswer: [],
  zone: "example.com",
};

let server: FakeKitshn | undefined;
/** What `state.read` answers. */
let state: object;
let stdout: Buffer[];
let stderr: Buffer[];
let lines: string[];
let dir: string;
beforeEach(() => {
  state = STATE;
  stdout = [];
  stderr = [];
  lines = [];
  dir = mkdtempSync(join(tmpdir(), "kitshn-remote-"));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** The last call of an op: a name goes out once before its id does. */
const op = (name: string) => server?.calls.findLast((call) => call.path === `/op/${name}`);

async function* chunks(...parts: Uint8Array[]) {
  for (const part of parts) yield part;
}

/** Resolves with what `read` gives once it gives something. */
async function until<T>(read: () => T | null | undefined, what: string): Promise<T> {
  for (let tries = 0; tries < 1000; tries++) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error(`no ${what}`);
}

/** A local signal for `onSignal`: `signal.send` calls the handler that the command installed last. */
function localSignal() {
  let handler: ((name: LocalSignal) => void) | null = null;
  return {
    send: (name: LocalSignal = "INT") => handler?.(name),
    io: {
      onSignal: (next: (name: LocalSignal) => void) => {
        handler = next;
        return () => {};
      },
    },
  };
}

/** What kitshn answers when the input names a card that is not on the map: a name is no id. */
function unknownCard({ path, input }: Recorded): Reply | null {
  const { cardId, secrets = [] } = (input ?? {}) as { cardId?: string; secrets?: string[] };
  const { cards = [], places = [] } = state as { cards?: { id: string }[]; places?: { placeId: string }[] };
  const ids = new Set([...cards.map(({ id }) => id), ...places.map(({ placeId }) => placeId), "a", "b"]);
  const wrong = [...(cardId === undefined ? [] : [cardId]), ...secrets].find((id) => !ids.has(id));
  if (wrong === undefined) return null;
  const name = path.replace(/^\/op\//, "");
  return /^[\w-]+$/.test(wrong)
    ? refuse(NAMED_OPS[name]?.[1](name, wrong) ?? `No card ${wrong}.`, "not-found")
    : refuse("Invalid input.", "invalid");
}

/** Runs the CLI against a fake kitshn whose `state.read` holds two machines, and a fake machine. */
async function cli(
  argv: readonly string[],
  answer: (call: Recorded) => Reply,
  machine: FakeMachine | null,
  extra: Partial<CliIo> = {},
) {
  server = await fakeKitshn((call) =>
    call.path === "/op/state.read" ? run(state) : (unknownCard(call) ?? answer(call)),
  );
  const { env, ...rest } = extra;
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", ...env },
    cwd: dir,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    write: (bytes) => void stdout.push(Buffer.from(bytes)),
    writeErr: (bytes) => void stderr.push(Buffer.from(bytes)),
    ...(machine === null ? {} : { openSocket: machine.open }),
    ...rest,
  });
}

it.each([
  ["a machine", STATE, "to sign in to the machine Session as yourself."],
  [
    "no machine",
    { ...STATE, places: [], cards: [] },
    "This needs a machine, and you reach none that can take it.",
  ],
])("sends somebody who reaches %s to the step that helps", async (_, reached, said) => {
  state = reached;
  const claims = Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url");
  const login: LoginStore = {
    read: async () => ({ kitshn: `e30.${claims}.sig`, sessions: null, passkey: null }),
    write: async () => "memory",
  };
  writeFileSync(join(dir, "report.pdf"), "pdf");
  for (const words of ["do nas backup", "send report.pdf box"]) {
    expect(await cli(words.split(" "), () => run({}), null, { env: { KITSHN_TOKEN: "" }, login })).toBe(
      EXIT.failed,
    );
    expect(lines.at(-1)).toContain(said);
    await server?.close();
  }
});

describe("kitshn run", () => {
  it("streams stdin, stdout and stderr byte-exact over a Session with credit, and exits with the remote code", async () => {
    const machine = fakeMachine(echoJob(7));
    // More than the first credit window, and bytes that are no UTF-8.
    const input = Buffer.concat([randomBytes(150_000), Buffer.from([0xff, 0xfe, 0x00])]);
    const code = await cli(["run", "box", "--", "cat", "-"], (call) => machine.grant(call), machine, {
      input: () => chunks(input.subarray(0, 70_000), input.subarray(70_000)),
    });
    expect(code).toBe(7);
    expect(Buffer.concat(stdout).equals(input)).toBe(true);
    expect(Buffer.concat(stderr).toString()).toBe("bye\n");
    const sent = op("exec.run")?.input as Record<string, unknown>;
    expect(sent).toMatchObject({ cardId: "place-1", argv: ["cat", "-"], stdin: true });
    expect(sent["key"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [session] = machine.sessions;
    expect(session?.url).toMatch(/^wss:\/\/kitshn-s-place-1\.example\.com\/session\?pass=[\w-]{43}$/);
    expect(session?.headers).toEqual({ "cf-access-client-id": "id", "cf-access-client-secret": "secret" });
    // The client gave back the credit of every stdout byte, and ended stdin with `close` on stream 0.
    const credit = session!.frames.flatMap((frame) => (frame.channel === "credit" ? [frame.bytes] : []));
    expect(credit.reduce((sum, bytes) => sum + bytes, 0)).toBe(
      STREAM_WINDOW_EXTRA + input.byteLength + "bye\n".length,
    );
    const frames = session!.frames.map((frame) => frame.channel);
    expect(frames.indexOf("close")).toBeGreaterThan(frames.lastIndexOf("stdin"));
  });

  it("prints the /ask link and exits 3 when exec.run waits for approval, and opens no Session", async () => {
    const machine = fakeMachine(echoJob(0));
    const code = await cli(["run", "box", "--intent", "fix the disk", "--", "df"], () => ask("a1"), machine);
    expect(code).toBe(EXIT.asked);
    expect(lines.join("\n")).toContain("/ask/a1");
    expect(op("exec.run")?.headers["x-kitshn-intent"]).toBe(encodeURIComponent("fix the disk"));
    expect(machine.sessions).toEqual([]);
  });

  it("waits on kitshn with --json and needs no Session; --detach prints the Job", async () => {
    const done = {
      kind: "done",
      jobId: "j1",
      exitCode: 2,
      signal: null,
      stdout: "out",
      stderr: "",
      truncated: false,
    };
    expect(await cli(["run", "box", "--json", "--timeout", "30", "--", "false"], () => run(done), null)).toBe(
      2,
    );
    expect(op("exec.run")?.input).toEqual({
      cardId: "place-1",
      argv: ["false"],
      stdin: false,
      wait: true,
      timeoutMs: 30_000,
    });
    expect(JSON.parse(lines[0]!)).toEqual(done);
    await server?.close();
    lines = [];
    const started = { kind: "started", jobId: "j2" };
    expect(
      await cli(
        ["run", "Pi", "--detach", "--notify", "--secrets", "a,b", "--allow", "MAKEFLAGS", "--", "make"],
        () => run(started),
        null,
      ),
    ).toBe(EXIT.ok);
    expect(op("exec.run")?.input).toEqual({
      cardId: "place-2",
      argv: ["make"],
      secrets: ["a", "b"],
      allowKeys: ["MAKEFLAGS"],
      stdin: false,
      detach: true,
      notify: true,
    });
    expect(lines[0]).toBe("j2");
  });

  it("exits 255 with the reason when the machine refuses the Session or kitshn refuses the op", async () => {
    const machine = fakeMachine(echoJob(0));
    const refusing: FakeMachine = {
      ...machine,
      open: (url, headers, events) => machine.open(url.replace(/pass=[^&]+/, "pass=forged"), headers, events),
    };
    expect(await cli(["run", "box", "--", "ls"], (call) => machine.grant(call), refusing)).toBe(EXIT.remote);
    expect(lines.at(-1)).toContain("refused the Pass or its key proof");
    await server?.close();
    expect(
      await cli(["run", "box", "--", "ls"], () => refuse("Refused: needs control on card:place-1."), machine),
    ).toBe(EXIT.remote);
  });

  it("names the machines that you reach, and what a card that is no machine is", async () => {
    expect(await cli(["run", "nas", "--", "ls"], () => run(null), null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("box (place-1), Pi (place-2)");
    expect(await cli(["run", "web", "--", "ls"], () => run(null), null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("Photo library (web) is a compose card, not a machine. It runs on box.");
    expect(server?.calls.some((call) => call.path === "/op/exec.run")).toBe(false);
  });

  it("sends the first Ctrl-C to the command, and closes the Session at the second (exit 130)", async () => {
    const signal = localSignal();
    const machine = fakeMachine(() => ({
      ready: (session) => session.send({ channel: "stdout", stream: 0, bytes: Buffer.from("ready\n") }),
      frame: (session, frame) => {
        if (frame.channel === "signal")
          session.send({ channel: "stdout", stream: 0, bytes: Buffer.from(`ignored ${frame.name}\n`) });
      },
    }));
    const code = await cli(
      ["run", "box", "-n", "--", "sleep", "100"],
      (call) => machine.grant(call),
      machine,
      {
        ...signal.io,
        // Ctrl-C after each line: the command ignores the first one.
        write: (bytes) => {
          stdout.push(Buffer.from(bytes));
          signal.send("INT");
        },
      },
    );
    expect(code).toBe(130);
    expect(Buffer.concat(stdout).toString()).toBe("ready\nignored INT\n");
    const signals = machine.sessions[0]!.frames.filter((frame) => frame.channel === "signal");
    expect(signals).toEqual([{ channel: "signal", stream: 0, name: "INT" }]);
  });

  it("exits 127 with the reason when the command cannot start", async () => {
    const machine = fakeMachine(() => ({
      ready: (session) => {
        session.send({ channel: "exit", stream: 0, code: null, signal: null, error: "spawn nope ENOENT" });
        session.close(1000);
      },
    }));
    expect(await cli(["run", "box", "-n", "--", "nope"], (call) => machine.grant(call), machine)).toBe(127);
    expect(lines).toContain("kitshn: the command failed: spawn nope ENOENT");
  });

  it.each([
    ["run", "box"],
    ["do", "web", "restart"],
  ])("streams %s with a timeout", async (...words) => {
    const machine = fakeMachine(echoJob(7));
    const argv = [...words, "--timeout", "60", ...(words[0] === "do" ? ["--stdin"] : ["--", "cat"])];
    expect(
      await cli(argv, (call) => machine.grant(call), machine, {
        input: () => chunks(Buffer.from("input")),
      }),
    ).toBe(7);
    expect(Buffer.concat(stdout).toString()).toBe("input");
    const input = machine.sessions[0]!.input;
    expect(input).not.toHaveProperty("timeoutMs");
    expect(input).not.toHaveProperty("wait");
  });

  it("closes a stalled Session at the timeout without resubmitting", async () => {
    const machine = fakeMachine(() => ({}));
    const argv = ["run", "box", "--timeout", "0.01", "--", "sleep", "60"];
    expect(await cli(argv, (call) => machine.grant(call), machine)).toBe(EXIT.remote);
    expect(lines.at(-1)).toContain("timed out after 0.01 s. This told the machine to stop Job job-1.");
    expect(lines.at(-1)).toContain("kitshn jobs place-1 job-1\n");
    expect(lines.at(-1)).toContain("--detach");
    expect(machine.sessions).toHaveLength(1);
  });

  it("says what a lost Session means for the Job", async () => {
    const machine = fakeMachine(() => ({ ready: (session) => session.close(1006) }));
    const argv = ["run", "box", "--", "sleep", "60"];
    expect(await cli(argv, (call) => machine.grant(call), machine)).toBe(EXIT.remote);
    expect(lines.at(-1)).toContain(
      "The machine stops Job job-1 once it notices, but nobody confirmed that here.",
    );
    expect(lines.at(-1)).toContain("kitshn jobs place-1 job-1\n");
  });

  it.each(
    [
      ["run", "box", "--detach", "--timeout", "5", "--", "ls"],
      ["run", "box", "--json", "--detach", "--timeout", "5", "--", "ls"],
      ["do", "web", "restart", "--detach", "--timeout", "5"],
    ].map((argv) => ({ argv })),
  )("refuses --timeout with --detach $argv", async ({ argv }) => {
    expect(await cli(argv, () => run(null), null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("Omit --detach to use --timeout");
    expect(server!.calls).toEqual([]);
  });

  it("suggests --sh only after the literal program cannot start, without retrying", async () => {
    const machine = fakeMachine(() => ({
      ready: (s) => s.send({ channel: "exit", stream: 0, code: null, signal: null, error: "spawn ENOENT" }),
    }));
    expect(await cli(["run", "box", "--", "a; b"], (c) => machine.grant(c), machine)).toBe(127);
    expect(op("exec.run")?.input).toMatchObject({ argv: ["a; b"] });
    expect(lines[0]).toContain("kitshn run box --sh 'a; b'");
    expect(machine.sessions).toHaveLength(1);
  });

  it("keeps all arguments after -- literal even when one is --sh", async () => {
    const argv = ["echo", "--sh", "a; b", "", "$HOME"];
    expect(await cli(["run", "box", "--", ...argv], () => ask("a1"), null)).toBe(EXIT.asked);
    expect(op("exec.run")?.input).toMatchObject({ argv });
  });

  it("quotes the failed program in the shell hint and keeps JSON stdout clear", async () => {
    const argv = ["run", "box", "--json", "--env", "TOKEN=private", "--", "echo 'hi'; pwd"];
    expect(await cli(argv, () => refuse("spawn ENOENT"), null)).toBe(EXIT.remote);
    expect(lines).toEqual(["kitshn: For a shell command, use kitshn run box --sh 'echo '\\''hi'\\''; pwd'"]);
    expect(stdout).toEqual([]);
  });

  it.each(["linux x64", "darwin arm64"])("binds the whole --sh line on %s", async (os) => {
    state = { ...STATE, places: [{ ...STATE.places[0], os }] };
    expect(await cli(["run", "box", "--sh", "a; b"], () => ask("a1"), null)).toBe(EXIT.asked);
    expect(lines[0]).toContain("/ask/a1");
    expect(op("exec.run")?.input).toMatchObject({ argv: ["/bin/sh", "-c", "--", "a; b"] });
  });

  it.each(["win32 x64", null])("refuses --sh before dispatch on %s", async (os) => {
    state = { ...STATE, places: [{ ...STATE.places[0], os }] };
    expect(await cli(["run", "box", "--sh", "a; b"], () => run(null), null)).toBe(EXIT.remote);
    expect(lines[0]).toContain("--sh needs /bin/sh");
    expect(op("exec.run")).toBeUndefined();
  });

  it("maps a signal to 128 and its number, as a shell does", () => {
    expect(exitCodeOf({ code: 3, signal: null })).toBe(3);
    expect(exitCodeOf({ code: null, signal: "KILL" })).toBe(137);
    expect(exitCodeOf({ code: null, signal: null })).toBe(EXIT.remote);
  });
});

describe("names on a command line", () => {
  const twin = (id: string, name: string, roomId: string) => ({ id, name, look: "compose", roomId });
  beforeEach(() => {
    state = {
      ...STATE,
      rooms: [
        { id: "r-home", name: "Home" },
        { id: "r-team", name: "Team" },
      ],
      cards: [
        twin("x7fk2p", "Climbing Log", "r-home"),
        twin("q1w2e3", "Web", "r-home"),
        twin("z9y8x7", "web", "r-team"),
        // Its name is the id of another card.
        twin("other", "q1w2e3", "r-team"),
      ],
    };
  });
  it.each([
    [["restart"], "compose.restart"],
    [["rollback"], "compose.rollback"],
    [["redeploy"], "deploy.redeploy"],
    [["jobs"], "jobs.list"],
    [["logs", "--plugin", "compose"], "compose.logs"],
    [["clip", "--clear", "--card"], "clipboard.clear"],
    [["share", "localhost:3000", "--hostname", "h.example.com", "--card"], "localhost.share"],
  ])("%s takes the name of a card, and an id makes no other call", async ([command, ...flags], name) => {
    const line = (word: string) =>
      flags.at(-1) === "--card" ? [command!, ...flags, word] : [command!, word, ...flags];
    const done = () =>
      run({ mode: "machine", jobs: [], retainedReleases: [], releaseTag: "r", commit: null });
    const paths = () => server!.calls.map((call) => call.path);
    for (const word of ["climbing-log", "CLIMBING LOG"]) {
      expect(await cli(line(word), done, null), word).toBe(EXIT.ok);
      expect(op(name)?.input, word).toMatchObject({ cardId: "x7fk2p" });
      expect(paths()).toEqual([`/op/${name}`, "/op/state.read", `/op/${name}`]);
      // The map is asked without a request for approval.
      expect(op("state.read")?.headers["x-kitshn-no-ask"]).toBe("1");
      await server!.close();
    }
    // The name of another card is this id, and the id wins.
    expect(await cli(line("q1w2e3"), done, null)).toBe(EXIT.ok);
    expect(paths()).toEqual([`/op/${name}`]);
    await server!.close();
    expect(await cli(line("web"), done, null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("2 cards are named web: name one by id (q1w2e3 in Home, z9y8x7 in Team).");
    expect(paths()).toEqual([`/op/${name}`, "/op/state.read"]);
    await server!.close();
    expect(await cli(line("climbng"), done, null)).toBe(EXIT.failed);
    expect(lines.at(-1)).toBe("kitshn: No card that you see has the ID or the name climbng.");
    expect(paths()).toEqual([`/op/${name}`, "/op/state.read"]);
    // The first answer stands when the map cannot be read for any reason.
    for (const map of [
      refuse("no"),
      ask("a1"),
      { json: null, drop: true as const },
      { json: "?", status: 500 },
    ]) {
      await server!.close();
      server = await fakeKitshn((call) =>
        call.path === "/op/state.read" ? map : (unknownCard(call) ?? done()),
      );
      const env = { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" };
      const io = { env, cwd: dir, out: () => {}, err: (text: string) => lines.push(text), write: () => {} };
      expect(await runCli(line("climbing-log"), io)).toBe(EXIT.failed);
      expect(lines.at(-1)).toContain(`${NAMED_OPS[name]![1](name, "climbing-log")} (not-found)`);
    }
  });

  it("keeps the first answer for an id, after one read of the map", async () => {
    for (const [argv, message] of [
      [["jobs", "x7fk2p", "j-9"], "Card x7fk2p has no Job j-9."],
      [["do", "x7fk2p", "nope", "--json"], "Card x7fk2p has no Action nope."],
      [["restart", "x7fk2p"], "No op compose.restart."],
    ] as const) {
      expect(await cli(argv, () => refuse(message, "not-found"), null)).toBe(EXIT.failed);
      expect(lines.at(-1)).toContain(message);
      expect(server!.calls.filter(({ path }) => path === "/op/state.read")).toHaveLength(1);
      expect(server!.calls).toHaveLength(2);
      await server!.close();
    }
    // Two calls that miss something still read it once.
    await cli(
      ["logs", "x7fk2p", "--plugin", "compose"],
      () => refuse("No stored recipe.", "not-found"),
      null,
    );
    await server!.close();
    await cli(["jobs", "logs", "x7fk2p", "j-9", "--follow"], () => refuse("No Job.", "not-found"), null);
    expect(server!.calls.filter(({ path }) => path === "/op/state.read")).toHaveLength(1);
    await server!.close();
    // Another refusal says nothing about the word.
    await cli(["restart", "climbing-log"], () => refuse("Refused."), null);
  });

  it("tells a card from a store of the same name", async () => {
    const vault = { ...twin("v1", "Climbing Log", "r-home"), capabilities: { values_meta: { config: {} } } };
    state = { ...state, cards: [twin("c1", "Web Shop", "r-home"), { ...vault, name: "web-shop" }] };
    const line = ["do", "c1", "go", "--json", "--secrets", "web-shop"];
    expect(await cli(line, () => run({ kind: "started", jobId: "j" }), null), lines.join("\n")).toBe(EXIT.ok);
    expect(op("action.go")?.input).toMatchObject({ cardId: "c1", secrets: ["v1"] });
  });

  it("changes nothing of the input of kitshn op", async () => {
    const input = { cardId: "climbing-log", secrets: [{ id: "one" }], argv: ["ls"] };
    await cli(["op", "exec.run", JSON.stringify(input)], () => run({}), null);
    expect(server!.calls.map(({ path, input: sent }) => [path, sent])).toEqual([["/op/exec.run", input]]);
  });

  it("finds the env of an app by the name of its card, from one read of the recipe", async () => {
    writeFileSync(
      join(dir, "kitshn.recipe.ts"),
      `import { appendFileSync } from "node:fs";
import { compose, defineApps } from "kitshn";
appendFileSync(${JSON.stringify(join(dir, "read"))}, "x");
export default defineApps({ web: compose({ card: "x7fk2p", file: "compose.yml", env: { MODE: "live" } }) });\n`,
    );
    writeFileSync(join(dir, "compose.yml"), "services: { web: { image: a } }\n");
    const answer = (call: Recorded) =>
      call.path === "/op/deploy.context"
        ? run({
            zone: "example.com",
            zones: ["example.com"],
            rooms: [],
            members: [],
            stores: {},
            plugins: {},
            trustedOwners: [],
          })
        : call.path === "/op/stores.env"
          ? run({ values: { MODE: "live" }, missing: [] })
          : run({ releaseTag: "r", retainedReleases: [], commit: null });
    expect(await cli(["rollback", "climbing-log"], answer, null), lines.join("\n")).toBe(EXIT.ok);
    expect(op("compose.rollback")?.input).toMatchObject({ cardId: "x7fk2p", env: { MODE: "live" } });
    expect(readFileSync(join(dir, "read"), "utf8")).toBe("x");
    await server!.close();
    expect(await cli(["rollback", "x7fk2p"], answer, null)).toBe(EXIT.ok);
    expect(server!.calls.map((call) => call.path)).not.toContain("/op/state.read");
    expect(op("compose.rollback")?.input).toMatchObject({ cardId: "x7fk2p", env: { MODE: "live" } });
  });

  it("says what a run with no command lacks to who cannot read the map", async () => {
    server = await fakeKitshn(() => refuse("no"));
    const env = { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" };
    const io = { env, cwd: dir, out: () => {}, err: (line: string) => lines.push(line), write: () => {} };
    expect(await runCli(["run", "ls"], io)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("such as:\n  kitshn run <machine> -- ls");
  });

  it("restarts no card by the Latin rest of its name", async () => {
    state = { ...state, cards: [twin("h1", "רשימת קניות app", "r-home"), twin("c1", "Café", "r-home")] };
    for (const [word, id] of [
      ["app", undefined],
      ["caf", undefined],
      ["רשימת קניות app", "h1"],
      ["CAFÉ", "c1"],
    ]) {
      await cli(["restart", word!], () => run({ releaseTag: null }), null);
      if (id === undefined) expect(lines.at(-1)).toContain(`has the ID or the name ${word}.`);
      else expect(op("compose.restart")?.input, word).toEqual({ cardId: id });
      await server!.close();
    }
  });

  it("picks neither of a machine and a card with one name", async () => {
    state = { ...state, cards: [twin("b1", "Box", "r-home")] };
    for (const argv of [
      ["jobs", "box"],
      ["restart", "box"],
      ["stats", "box"],
    ]) {
      expect(await cli(argv, () => run({ jobs: [] }), null), argv[0]).toBe(EXIT.usage);
      expect(lines.at(-1)).toContain("2 cards are named box: name one by id (place-1, b1 in Home).");
      await server!.close();
    }
    // Only a machine can run a command, so there the name is clear.
    expect(
      await cli(["run", "box", "--detach", "--", "ls"], () => run({ kind: "started", jobId: "j" }), null),
    ).toBe(EXIT.ok);
    expect(op("exec.run")?.input).toMatchObject({ cardId: "place-1" });
  });

  it("runs an Action by the name of its card, and reads no map for an id", async () => {
    const done = { kind: "done", exitCode: 0, signal: null, stdout: "", stderr: "" };
    expect(await cli(["do", "climbing-log", "go", "--json"], () => run(done), null)).toBe(EXIT.ok);
    expect(op("action.go")?.input).toMatchObject({ cardId: "x7fk2p" });
    await server!.close();
    expect(await cli(["do", "x7fk2p", "go", "--json"], () => run(done), null)).toBe(EXIT.ok);
    expect(op("state.read")).toBeUndefined();
    await server!.close();
    expect(await cli(["do", "web", "go", "--json"], () => run(done), null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("2 cards are named web");
  });

  it("says that ls is no machine, names the machines and shows a line that works", async () => {
    for (const [argv, line] of [
      [["run", "ls"], "kitshn run box -- ls"],
      [["run", "ls", "--", "-la"], "kitshn run box -- ls -la"],
    ] as const) {
      lines = [];
      expect(await cli(argv, () => run({}), null)).toBe(EXIT.usage);
      const said = lines.join("\n");
      expect(said).toContain("No machine is named ls. The machines that you reach: box (place-1), ");
      expect(said).toContain(`To run ls on box:\n  ${line}`);
      expect(op("exec.run")).toBeUndefined();
      await server!.close();
    }
    lines = [];
    expect(await cli(["run", "box"], () => run({}), null)).toBe(EXIT.usage);
    expect(lines.join("\n")).toContain("run needs a command after --, such as:\n  kitshn run box -- df -h");
    // A line that runs nothing asks for no approval.
    expect(op("state.read")?.headers["x-kitshn-no-ask"]).toBe("1");
  });
});

describe("kitshn do", () => {
  it("keeps explicit stdin on the direct Action session without a structured edit", async () => {
    const machine = fakeMachine(echoJob(0));
    const bytes = Buffer.from([0x61, 0x00, 0xff]);
    const code = await cli(["do", "web", "adjust", "--stdin"], (call) => machine.grant(call), machine, {
      input: () => chunks(bytes),
    });
    expect(code, lines.join("\n")).toBe(EXIT.ok);
    expect(op("action.adjust")?.input).toMatchObject({ cardId: "web", stdin: true });
    expect(op("actions.edit_v1")).toBeUndefined();
    expect(Buffer.concat(stdout)).toEqual(bytes);
  });
  it("calls action.<name> with typed params, and refuses a name that could change the op path", async () => {
    const done = {
      kind: "done",
      jobId: "j1",
      exitCode: 0,
      signal: null,
      stdout: "ok\n",
      stderr: "",
      truncated: false,
    };
    expect(await cli(["do", "web", "restart", "service=api", "n=3", "--json"], () => run(done), null)).toBe(
      EXIT.ok,
    );
    expect(op("action.restart")?.input).toEqual({
      cardId: "web",
      params: { service: "api", n: "3" },
      stdin: false,
      wait: true,
    });
    for (const name of ["Restart", "a/b", "run#x"])
      expect(await cli(["do", "web", name], () => run(done), null)).toBe(EXIT.usage);
  });

  it("refuses --env: an Action gets its environment from its --secrets stores only", async () => {
    expect(await cli(["do", "web", "restart", "--env", "A=1", "--json"], () => run(null), null)).toBe(
      EXIT.usage,
    );
    expect(lines.at(-1)).toContain("An Action takes no --env");
    expect(server!.calls.some((call) => call.path.startsWith("/op/action."))).toBe(false);
  });
});

describe("kitshn-ssh", () => {
  it("reads the host and command of git and rsync calls", () => {
    expect(
      sshShimArgs(["-o", "SendEnv=GIT_PROTOCOL", "-p22", "git@box", "git-upload-pack", "'repo.git'"]),
    ).toEqual({
      kind: "run",
      host: "box",
      command: "git-upload-pack 'repo.git'",
      stdin: true,
    });
    expect(sshShimArgs(["-l", "me", "-n", "box", "rsync", "--server", "."])).toEqual({
      kind: "run",
      host: "box",
      command: "rsync --server .",
      stdin: false,
    });
    expect(sshShimArgs([SSH_PROXY_FLAG, "box"])).toEqual({ kind: "proxy", machine: "box" });
    // A machine named proxy is a host like any other.
    expect(sshShimArgs(["proxy", "git-upload-pack", "'r.git'"])).toEqual({
      kind: "run",
      host: "proxy",
      command: "git-upload-pack 'r.git'",
      stdin: true,
    });
    // git runs `-G` to test for OpenSSH; a failure makes it use the plain variant.
    expect(() => sshShimArgs(["-G", "box"])).toThrow("-G");
    expect(() => sshShimArgs(["box"])).toThrow("kitshn ssh");
  });

  it("runs the command through sh -c with stdin, and exits with its code", async () => {
    const machine = fakeMachine(echoJob(5));
    server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(STATE) : machine.grant(call)));
    const code = await runSshShim(["git@box", "git-receive-pack", "'r.git'"], {
      env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
      cwd: dir,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      write: (bytes) => void stdout.push(Buffer.from(bytes)),
      writeErr: (bytes) => void stderr.push(Buffer.from(bytes)),
      input: () => chunks(Buffer.from("pack")),
      openSocket: machine.open,
    });
    expect(code).toBe(5);
    expect(op("exec.run")?.input).toMatchObject({
      argv: ["sh", "-c", "git-receive-pack 'r.git'"],
      stdin: true,
    });
    expect(Buffer.concat(stdout).toString()).toBe("pack");
  });
});

describe("kitshn ssh", () => {
  const options = { placeId: "place-1", user: "me", command: ["uptime"] } as const;

  it("passes the key, the certificate and a ProxyCommand that a POSIX shell reads back word for word", () => {
    const words = ["/usr/bin/node", '/opt/it\'s "kitshn" 100%/kitshn-ssh.mjs', "$HOME `id`"];
    const args = sshArgs({
      ...options,
      dir: "/tmp/k 5%",
      knownHosts: '/home/me/.config/my "kitshn" 5%/known_hosts',
      sshCommand: words,
      platform: "linux",
    });
    expect(args).toEqual([
      "-i",
      "/tmp/k 5%%/id",
      "-o",
      'CertificateFile="/tmp/k 5%%/id-cert.pub"',
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      `ProxyCommand='/usr/bin/node' '/opt/it'\\''s "kitshn" 100%%/kitshn-ssh.mjs' '$HOME \`id\`' '${SSH_PROXY_FLAG}' 'place-1'`,
      "-o",
      "HostKeyAlias=kitshn-place-1",
      // Trust on first use, in a file of kitshn: ssh has no host key for the alias anywhere else.
      "-o",
      'UserKnownHostsFile="/home/me/.config/my \\"kitshn\\" 5%%/known_hosts"',
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-l",
      "me",
      "place-1",
      "uptime",
    ]);
    // OpenSSH turns %% into %, then runs the line with $SHELL -c "exec <line>".
    const line = args[7]!.slice("ProxyCommand=".length).replaceAll("%%", "%");
    const printed = execFileSync("sh", ["-c", `printf '%s\\n' ${line}`], { encoding: "utf8" });
    expect(printed.split("\n").slice(0, -1)).toEqual([...words, SSH_PROXY_FLAG, "place-1"]);
  });

  it("quotes the ProxyCommand for the C runtime on Windows, and gives OpenSSH the paths with /", () => {
    const args = sshArgs({
      ...options,
      dir: "C:\\Temp\\k",
      knownHosts: "C:\\Users\\me\\AppData\\Roaming\\kitshn\\known_hosts",
      sshCommand: ["C:\\Program Files\\nodejs\\node.exe", 'C:\\a "b"\\', "100%"],
      platform: "win32",
    });
    expect(args[3]).toBe('CertificateFile="C:/Temp/k/id-cert.pub"');
    expect(args[11]).toBe('UserKnownHostsFile="C:/Users/me/AppData/Roaming/kitshn/known_hosts"');
    expect(args[7]).toBe(
      `ProxyCommand="C:\\Program Files\\nodejs\\node.exe" "C:\\a \\"b\\"\\\\" "100%%" "${SSH_PROXY_FLAG}" "place-1"`,
    );
  });

  it("stops at a local signal before ssh starts, with no Session and no key left", async () => {
    const signal = localSignal();
    const machine = fakeMachine(() => ({}));
    const code = await cli(
      ["ssh", "me@box"],
      (call) => {
        signal.send("INT");
        const grant = (machine.grant(call).json as { data: object }).data;
        return run({ ...grant, cert: "ssh-ed25519-cert-v01@openssh.com AAAA" });
      },
      machine,
      signal.io,
    );
    expect(code).toBe(130);
    expect(op("exec.ssh")?.input).toMatchObject({ cardId: "place-1", user: "me" });
    expect(machine.sessions).toEqual([]);
  });

  it("names the install command of this machine when OpenSSH is missing", async () => {
    // A PATH with a package manager and no OpenSSH.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "apt-get"), "#!/bin/sh\n", { mode: 0o755 });
    const path = process.env["PATH"];
    process.env["PATH"] = bin;
    try {
      const machine = fakeMachine(() => ({}));
      const code = await cli(["ssh", "box"], () => run({}), machine);
      expect(code).not.toBe(EXIT.ok);
      expect(lines.join("\n")).toContain(
        process.platform === "linux"
          ? "\n  sudo apt-get update && sudo apt-get install -y openssh-client\n"
          : "ssh-keygen is not on PATH",
      );
      expect(op("exec.ssh")).toBeUndefined();
    } finally {
      process.env["PATH"] = path;
    }
  });

  it("with no user, logs in as the user that exec.ssh answers, with the host key in the known hosts of kitshn", async () => {
    // An OpenSSH on the PATH that writes down its arguments.
    const bin = join(dir, "bin");
    const written = join(dir, "ssh-args");
    mkdirSync(bin);
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${written}'\n`, { mode: 0o755 });
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path}`;
    try {
      const machine = fakeMachine(() => ({}));
      const code = await cli(
        ["ssh", "box", "--", "whoami"],
        (call) => {
          const grant = (machine.grant(call).json as { data: object }).data;
          return run({ ...grant, cert: "ssh-ed25519-cert-v01@openssh.com AAAA", user: "kitshn" });
        },
        machine,
        { env: { XDG_CONFIG_HOME: join(dir, "config") } },
      );
      expect(code).toBe(EXIT.ok);
      expect(op("exec.ssh")?.input).not.toHaveProperty("user");
      const args = readFileSync(written, "utf8").split("\n").slice(0, -1);
      expect(args.slice(args.indexOf("-l"))).toEqual(["-l", "kitshn", "place-1", "whoami"]);
      const knownHosts = join(dir, "config", "kitshn", "known_hosts");
      expect(args).toContain(`UserKnownHostsFile="${knownHosts}"`);
      expect(args).toContain("StrictHostKeyChecking=accept-new");
      // ssh writes the file on first use, but not its folder.
      expect(statSync(join(dir, "config", "kitshn")).isDirectory()).toBe(true);
    } finally {
      process.env["PATH"] = path;
    }
  });

  it.skipIf(process.platform === "win32")(
    "answers as a shell does when a signal ended the local ssh",
    async () => {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "ssh"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
      vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
      try {
        const machine = fakeMachine(() => ({}));
        const answer = (call: Recorded) => {
          const grant = (machine.grant(call).json as { data: object }).data;
          return run({ ...grant, cert: "ssh-ed25519-cert-v01@openssh.com AAAA", user: "kitshn" });
        };
        const env = { XDG_CONFIG_HOME: join(dir, "config") };
        // 128 and 15, the number of TERM.
        expect(await cli(["ssh", "box"], answer, machine, { env })).toBe(143);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

describe("kitshn forward and connect", () => {
  /** A machine whose `dial` streams echo their upload once the client half-closes, then close their side. */
  const echoAtClose = () => {
    const uploads = new Map<number, Buffer[]>();
    return fakeMachine(() => ({
      frame: (session, frame) => {
        if (frame.channel === "dial") uploads.set(frame.stream, []);
        if (frame.channel === "stdin") {
          uploads.get(frame.stream)!.push(Buffer.from(frame.bytes));
          session.send({ channel: "credit", stream: frame.stream, bytes: frame.bytes.byteLength });
        }
        if (frame.channel === "close") {
          const upload = Buffer.concat(uploads.get(frame.stream)!);
          session.send({ channel: "stdout", stream: frame.stream, bytes: upload });
          session.send({ channel: "close", stream: frame.stream });
        }
      },
    }));
  };

  /** A local client that writes `payload`, half-closes, and resolves with what it read until the other side ended. */
  const halfClose = (port: number, payload: Buffer) =>
    new Promise<Buffer>((resolve, reject) => {
      const got: Buffer[] = [];
      const socket = netConnect({ port, host: "127.0.0.1", allowHalfOpen: true }, () => socket.end(payload));
      socket.on("data", (chunk: Buffer) => got.push(chunk));
      socket.on("end", () => resolve(Buffer.concat(got)));
      socket.on("error", reject);
    });

  /**
   * A local client socket once it connected. A refused attempt tries again for a while, and any other error fails the
   * test with its message instead of an unhandled socket error (CI saw ECONNREFUSED here).
   */
  const dial = async (port: number): Promise<Socket> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const socket = netConnect({ port, host: "127.0.0.1", allowHalfOpen: true });
      const error = await new Promise<NodeJS.ErrnoException | null>((done) => {
        socket.once("connect", () => done(null));
        socket.once("error", done);
      });
      if (error === null) return socket;
      socket.destroy();
      if (error.code !== "ECONNREFUSED" || Date.now() > deadline) throw error;
      await new Promise((done) => setTimeout(done, 20));
    }
  };

  /** The port of the command. Two test files can want the same one, so the command chooses. */
  const listening = (forwarding: Promise<number>) => {
    const found = until(
      () =>
        lines.find((line) => line.startsWith("connect to localhost:"))?.slice("connect to localhost:".length),
      "local port",
    ).then(Number);
    return Promise.race([
      found,
      forwarding.then((code) => {
        throw new Error(`forward exited ${code} before listening: ${lines.join(" | ")}`);
      }),
    ]);
  };

  it("carries a client that half-closes: its whole upload first, then the whole answer", async () => {
    const machine = echoAtClose();
    const signal = localSignal();
    const forwarding = cli(["forward", "box", "8080"], (call) => machine.grant(call), machine, signal.io);
    const local = await listening(forwarding);
    // More than the first credit of a stream, both ways.
    const payload = randomBytes(INITIAL_CREDIT_BYTES * 2 + 1);
    const [a, b] = await Promise.all([halfClose(local, payload), halfClose(local, payload.subarray(0, 10))]);
    expect(a.equals(payload)).toBe(true);
    expect(b.equals(payload.subarray(0, 10))).toBe(true);
    signal.send();
    expect(await forwarding).toBe(EXIT.ok);
    expect(op("exec.forward")?.input).toMatchObject({ cardId: "place-1", port: 8080 });
  });

  it.each([
    ["forward", "box", "8080"],
    ["connect", "db"],
  ])("%s takes a free port when its own is taken, and stops when the caller named it", async (...command) => {
    const machine = echoAtClose();
    const start = (argv: string[], io = {}) => cli(argv, (call) => machine.grant(call), machine, io);
    const signal = localSignal();
    const first = start(command, signal.io);
    const taken = await listening(first);
    lines.length = 0;
    const named =
      command[0] === "forward" ? ["forward", "box", `8080:${taken}`] : [...command, "--port", `${taken}`];
    expect(await start(named)).toBe(EXIT.failed);
    expect(lines.at(-1)).toContain(`cannot listen on localhost:${taken}`);
    lines.length = 0;
    const other = localSignal();
    const second = start(command, other.io);
    expect(await listening(second)).not.toBe(taken);
    for (const { send } of [signal, other]) send();
    expect(await Promise.all([first, second])).toEqual([EXIT.ok, EXIT.ok]);
  });

  it("keeps the upload open after the machine closed its side, and closes it once the client ends", async () => {
    const seen: string[] = [];
    const machine = fakeMachine(() => ({
      frame: (session, frame) => {
        if (frame.channel === "dial") {
          session.send({ channel: "stdout", stream: frame.stream, bytes: Buffer.from("hello") });
          session.send({ channel: "close", stream: frame.stream });
        }
        if (frame.channel === "stdin") seen.push(Buffer.from(frame.bytes).toString());
        if (frame.channel === "close") seen.push("close");
      },
    }));
    const signal = localSignal();
    const forwarding = cli(["forward", "box", "8080"], (call) => machine.grant(call), machine, signal.io);
    const socket = await dial(await listening(forwarding));
    const got: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => got.push(chunk));
    socket.on("end", () => socket.end("late"));
    await until(() => (seen.includes("close") ? true : null), "close from the client");
    expect(Buffer.concat(got).toString()).toBe("hello");
    expect(seen).toEqual(["late", "close"]);
    signal.send();
    expect(await forwarding).toBe(EXIT.ok);
  });

  it("closes each local connection when the Session ends, and exits 1 with why", async () => {
    const machine = fakeMachine(() => ({
      frame: (session, frame) => {
        if (frame.channel === "dial") session.close(4403, "revoked");
      },
    }));
    const forwarding = cli(["forward", "box", "8080"], (call) => machine.grant(call), machine);
    const socket = netConnect({ port: await listening(forwarding), host: "127.0.0.1" });
    socket.on("error", () => {});
    await new Promise((done) => socket.on("close", done));
    expect(await forwarding).toBe(EXIT.failed);
    expect(lines.at(-1)).toContain("a Wire that this Session needs went away");
  });

  it.each([
    ["warns before the end, and says afterwards how to ask again", 60_000, true],
    ["says nothing about time when it closes long before", 3_000_000, false],
  ])("a connection for a time %s", async (_, left, said) => {
    let time = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
    const machine = fakeMachine(() => ({
      frame: (session, frame) => {
        if (frame.channel !== "dial") return;
        if (said) time += left;
        session.close(4403, "revoked");
      },
    }));
    const grant = (call: Parameters<typeof machine.grant>[0]) => {
      const { data } = machine.grant(call).json as { data: object };
      return run({ ...data, endsAt: time + left });
    };
    try {
      const forwarding = cli(["forward", "box", "8080"], grant, machine);
      const socket = netConnect({ port: await listening(forwarding), host: "127.0.0.1" });
      socket.on("error", () => {});
      expect(await forwarding).toBe(EXIT.failed);
      const text = lines.join("\n");
      expect(text.includes("closes this connection at")).toBe(said);
      expect(text.includes("Ask again with: kitshn forward box 8080")).toBe(said);
      expect(text.includes("went away")).toBe(!said);
    } finally {
      clock.mockRestore();
    }
  });

  it("connects a port card on localhost, and closes the open connections at Ctrl-C", async () => {
    const machine = fakeMachine(() => ({
      frame: (session, frame) => {
        if (frame.channel === "stdin")
          session.send({ channel: "stdout", stream: frame.stream, bytes: frame.bytes.slice() });
      },
    }));
    const signal = localSignal();
    const connecting = cli(["connect", "db"], (call) => machine.grant(call), machine, signal.io);
    const local = await listening(connecting);
    const socket: Socket = netConnect({ port: local, host: "127.0.0.1" }, () => socket.write("hi"));
    const closed = new Promise((done) => socket.on("close", done));
    await new Promise((done) => socket.once("data", done));
    signal.send();
    await closed;
    expect(await connecting).toBe(EXIT.ok);
    expect(op("ports.connect")?.input).toEqual({ cardId: "db", key: expect.any(String) });
    expect(machine.sessions[0]!.frames[0]).toEqual({ channel: "dial", stream: 1, port: 5432 });
    expect(await cli(["connect", "web"], () => run(null), null)).toBe(EXIT.usage);
    expect(lines.at(-1)).toContain("Photo library (web) is no port card that you reach.");
  });
});

function folderMachine(job: (input: Record<string, unknown>) => FakeJob) {
  return fakeMachine((input) =>
    (input["argv"] as string[])[0] === "kitshn-cp-v1"
      ? {
          ready(session) {
            session.send({ channel: "stdout", stream: 0, bytes: Buffer.from("null") });
            session.send({ channel: "exit", stream: 0, code: 0, signal: null });
          },
        }
      : job(input),
  );
}

describe("kitshn cp", () => {
  /**
   * A machine with one file. `cuts` holds, for each Session, how many bytes it sends before it closes with `code`; after
   * the last one, a Session sends the rest.
   */
  function fileMachine(cuts: { readonly after: number; readonly code: number }[]) {
    const source = randomBytes(98_005);
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const offsets: number[] = [];
    const machine = fakeMachine(() => {
      const cut = cuts.shift();
      return {
        ready(session) {
          const about = { size: source.length, mode: 0o600, sha256: hash(source) };
          session.send({ channel: "stdout", stream: 0, bytes: Buffer.from(JSON.stringify(about)) });
        },
        frame(session, frame) {
          if (frame.channel !== "stdin") return;
          const { offset, prefix } = JSON.parse(Buffer.from(frame.bytes).toString());
          offsets.push(offset);
          expect(prefix).toBe(hash(source.subarray(0, offset)));
          session.send({
            channel: "stdout",
            stream: 0,
            bytes: Buffer.from(JSON.stringify({ start: offset })),
          });
          const bytes = source.subarray(offset, cut ? offset + cut.after : source.length);
          if (bytes.length > 0) session.send({ channel: "stdout", stream: 0, bytes });
          if (cut) session.close(cut.code);
          else session.send({ channel: "exit", stream: 0, code: 0, signal: null });
        },
      };
    });
    return { machine, source, offsets };
  }
  const ownAddress = (address: string) => ({
    address,
    netmask: "255.255.255.0",
    family: "IPv4" as const,
    internal: false,
    mac: "",
    cidr: null,
  });
  const waits: number[] = [];
  const copyFile = (machine: FakeMachine, answer = (call: Recorded): Reply => machine.grant(call)) => {
    waits.length = 0;
    const interfaces = () => ({ en0: [ownAddress("192.168.1.20")] });
    return cli(["cp", "box:/result.bin", "."], answer, machine, {
      sleep: async (ms) => void waits.push(ms),
      interfaces,
    });
  };
  const runs = () => server!.calls.filter((call) => call.path === "/op/exec.run");

  it.each([true, false])(
    "goes on through the tunnel after the direct route broke, offered again: %s",
    async (again) => {
      const { machine, source, offsets } = fileMachine([{ after: 43007, code: 1006 }]);
      let attempts = 0;
      const tried: string[] = [];
      const routed: FakeMachine = {
        ...machine,
        open(url, headers, events, local) {
          tried.push(local ? "local" : "tunnel");
          if (local && attempts > 1) {
            setImmediate(() => events.closed(1006, ""));
            return { send() {}, close() {} };
          }
          return machine.open(url, headers, events, local);
        },
      };
      expect(
        await copyFile(routed, (call) => {
          const reply = machine.grant(call);
          expect(call.headers["x-kitshn-local-route"]).toBeUndefined();
          const data = (reply.json as { data: SessionGrant }).data;
          if (++attempts === 1 || again)
            return run({
              ...data,
              local: {
                addresses: ["192.168.1.77"],
                name: "demo.local.invalid",
                certificate: "fixture",
                port: 32101,
              },
            });
          return reply;
        }),
      ).toBe(EXIT.ok);
      expect(offsets).toEqual([0, 43007]);
      expect(tried).toEqual(["local", "tunnel"]);
      expect(readFileSync(join(dir, "result.bin")).equals(source)).toBe(true);
      expect(lines.at(-1)).toContain("directly on your local network and through the tunnel");
    },
  );

  it.each([
    ["one of two in its own network", ["10.62.63.9", "192.168.1.77"], ["192.168.1.77"]],
    ["none in its own network, only in the one of its VPN", ["10.62.63.9"], []],
  ])("dials an offered address only in a network of its own: %s", async (_what, offered, dialed) => {
    const { machine, source } = fileMachine([]);
    const tried: string[] = [];
    const watched: FakeMachine = {
      ...machine,
      open(url, headers, events, local) {
        tried.push(local ? new URL(url).hostname : "tunnel");
        return machine.open(url, headers, events, local);
      },
    };
    const status = await cli(
      ["cp", "box:/result.bin", "."],
      (call) => {
        const data = (machine.grant(call).json as { data: SessionGrant }).data;
        const local = { addresses: offered, name: "demo.local.invalid", certificate: "fixture", port: 32101 };
        return run({ ...data, local });
      },
      watched,
      {
        interfaces: () => ({
          en0: [ownAddress("192.168.1.20")],
          utun4: [{ ...ownAddress("10.62.0.2"), netmask: "255.255.0.0" }],
        }),
      },
    );
    expect(status).toBe(EXIT.ok);
    expect(readFileSync(join(dir, "result.bin")).equals(source)).toBe(true);
    // Without an address of its own network, the tunnel is the first and only dial.
    expect(tried).toEqual(dialed.length > 0 ? dialed : ["tunnel"]);
  });

  it("uses up no tries on a direct route that opens each time and drops the file", async () => {
    const cuts: { after: number; code: number }[] = [];
    const { machine, source, offsets } = fileMachine(cuts);
    const tried: string[] = [];
    const routed: FakeMachine = {
      ...machine,
      open(url, headers, events, local) {
        tried.push(local ? "local" : "tunnel");
        if (local) cuts.push({ after: tried.length === 1 ? 43007 : 0, code: 1006 });
        return machine.open(url, headers, events, local);
      },
    };
    const status = await copyFile(routed, (call) => {
      const data = (machine.grant(call).json as { data: SessionGrant }).data;
      return run({
        ...data,
        local: {
          addresses: ["192.168.1.77"],
          name: "demo.local.invalid",
          certificate: "fixture",
          port: 32101,
        },
      });
    });
    expect(status, JSON.stringify({ tried, offsets, last: lines.at(-1) })).toBe(EXIT.ok);
    expect(tried).toEqual(["local", "tunnel"]);
    expect(readFileSync(join(dir, "result.bin")).equals(source)).toBe(true);
  });

  it("goes on by itself after each break, from the last verified byte and with a fresh Pass", async () => {
    const { machine, source, offsets } = fileMachine([
      { after: 43_007, code: 1006 },
      { after: 20_000, code: SESSION_CLOSE.update },
    ]);
    expect(await copyFile(machine)).toBe(EXIT.ok);
    expect(readFileSync(join(dir, "result.bin")).equals(source)).toBe(true);
    expect(offsets).toEqual([0, 43_007, 63_007]);
    expect(waits).toEqual([1000, 1000]);
    expect(lines).toContain("kitshn: the Session closed (1006). Trying again in 1 s.");
    expect(lines.at(-1)).toMatch(
      /^Copied box:\/result\.bin -> \. \(98 KB in \d+\.\d s, \S+ [KMG]B\/s, through the tunnel\)$/,
    );
    // Each try gets its own Pass, and only the first one may ask somebody for approval.
    expect(runs().map((call) => call.headers["x-kitshn-no-ask"])).toEqual([undefined, "1", "1"]);
    // The machine is known already, so a new try does not read the map again.
    expect(server!.calls.filter((call) => call.path === "/op/state.read")).toHaveLength(1);
  });

  it("stops after six tries that brought nothing new, and says how to go on", async () => {
    writeFileSync(join(dir, "result.bin"), "old");
    const { machine, offsets } = fileMachine([
      { after: 43_007, code: 1006 },
      ...Array.from({ length: 20 }, () => ({ after: 0, code: 1006 })),
    ]);
    expect(await copyFile(machine)).toBe(EXIT.remote);
    expect(waits).toEqual([1000, 1000, 2000, 4000, 8000, 15_000, 30_000]);
    expect(offsets).toHaveLength(8);
    expect(lines.at(-1)).toContain("after 6 tries that brought nothing new. Run the same command again");
    expect(readFileSync(join(dir, "result.bin"), "utf8")).toBe("old");
  });

  it("waits for a machine that is offline after a break, but never for a refusal", async () => {
    const away = fileMachine([{ after: 43_007, code: SESSION_CLOSE.lease }]);
    let calls = 0;
    const offline: Reply = { json: { ok: false, error: { code: "offline", message: "box is offline" } } };
    expect(await copyFile(away.machine, (call) => (++calls === 2 ? offline : away.machine.grant(call)))).toBe(
      EXIT.ok,
    );
    expect(waits).toEqual([1000, 2000]);
    await server?.close();

    writeFileSync(join(dir, "result.bin"), "old");
    const refused = fileMachine([{ after: 43_007, code: 1006 }]);
    calls = 0;
    expect(
      await copyFile(refused.machine, (call) =>
        ++calls > 1 ? refuse("no longer allowed") : refused.machine.grant(call),
      ),
    ).not.toBe(EXIT.ok);
    expect(waits).toEqual([1000]);
    expect(lines.at(-1)).toContain("no longer allowed");
    expect(readFileSync(join(dir, "result.bin"), "utf8")).toBe("old");
    // The same command later still goes on where the copy stopped.
    calls = 0;
    expect(
      await runCli(["cp", "box:/result.bin", "."], {
        env: { KITSHN_SERVER: server!.url, KITSHN_TOKEN: "id:secret" },
        cwd: dir,
        out: (line) => lines.push(line),
        err: () => {},
        write: () => {},
        openSocket: refused.machine.open,
      }),
    ).toBe(EXIT.ok);
    expect(refused.offsets).toEqual([0, 43_007]);
    expect(lines.at(-1)).toContain("43 KB of it was there already");
    expect(readFileSync(join(dir, "result.bin")).equals(refused.source)).toBe(true);
  });

  it.each([SESSION_CLOSE.revoked, SESSION_CLOSE.pass, SESSION_CLOSE.protocol])(
    "never tries again after the machine closed with %i",
    async (code) => {
      const { machine } = fileMachine([{ after: 10, code }]);
      expect(await copyFile(machine)).toBe(EXIT.remote);
      expect(waits).toEqual([]);
      expect(machine.sessions).toHaveLength(1);
    },
  );

  it("reads machine and local ends", () => {
    expect(cpEnd("box:/srv/data", "/home")).toEqual({ kind: "remote", target: "box", path: "/srv/data" });
    expect(cpEnd("box:", "/home")).toEqual({ kind: "remote", target: "box", path: "." });
    expect(cpEnd("C:\\data", "/home").kind).toBe("local");
    expect(cpEnd("./a:b", "/home").kind).toBe("local");
    expect(tarCreate("/srv/data")).toEqual(["tar", "-cf", "-", "-C", "/srv", "data"]);
    expect(tarCreate("/srv/-C")).toEqual(["tar", "-cf", "-", "-C", "/srv", "./-C"]);
    expect(tarCreate("/")).toEqual(["tar", "-cf", "-", "-C", "/", "."]);
    expect(tarExtract("/tmp/x y")).toEqual({
      argv: ["sh", "-c", 'mkdir -p -- "$1" && exec tar -xf - -C "$1"', "kitshn-cp", "/tmp/x y"],
    });
  });

  it("packs and unpacks Windows paths with Windows rules: spaces, backslashes and drive roots", () => {
    const dll = "C:\\Program Files (x86)\\Halfling\\Bin\\HalflingCore.dll";
    const bin = "C:\\Program Files (x86)\\Halfling\\Bin";
    expect(tarCreate(dll)).toEqual(["tar", "-cf", "-", "-C", bin, "HalflingCore.dll"]);
    expect(tarCreate("C:\\")).toEqual(["tar", "-cf", "-", "-C", "C:\\", "."]);
    expect(tarCreate("\\\\server\\share")).toEqual(["tar", "-cf", "-", "-C", "\\\\server\\share", "."]);
    expect(tarCreate("\\\\server\\share\\file")).toEqual([
      "tar",
      "-cf",
      "-",
      "-C",
      "\\\\server\\share\\",
      "file",
    ]);
    expect(tarCreate("D:/games/save")).toEqual(["tar", "-cf", "-", "-C", "D:/games", "save"]);
    // A relative path holds no sign of Windows: the os of the machine says it.
    expect(tarCreate("logs\\today.txt", false)).toEqual(["tar", "-cf", "-", "-C", ".", "logs\\today.txt"]);
    expect(tarCreate("logs\\today.txt", true)).toEqual(["tar", "-cf", "-", "-C", "logs", "today.txt"]);
    const cmd = {
      argv: [
        "cmd.exe",
        "/d",
        "/s",
        "/e:on",
        "/v:on",
        "/c",
        "mkdir !KITSHN_CP_DIR! 2>nul & tar -xf - -C !KITSHN_CP_DIR!",
      ],
    };
    const into = (folder: string) => ({ ...cmd, env: { KITSHN_CP_DIR: folder } });
    expect(tarExtract("C:\\Users\\me\\hc cp")).toEqual(into('"C:\\Users\\me\\hc cp"'));
    expect(tarExtract("C:/Users/me/")).toEqual(into('"C:\\Users\\me\\."'));
    expect(tarExtract("out", true)).toEqual(into('"out"'));
    expect(() => tarExtract('C:\\bad"dir', true)).toThrow("quotes or line breaks");
  });

  it("unpacks on a Windows machine with cmd, by the os that its daemon reports, and packs by Windows rules", async () => {
    state = { ...STATE, places: [STATE.places[0], { placeId: "place-2", name: "win", os: "win32 x64" }] };
    const machine = folderMachine((input) => ({
      ready: (session) => {
        if ((input["argv"] as string[])[0] !== "tar") return;
        session.send({ channel: "stdout", stream: 0, bytes: new Uint8Array(10) });
        session.send({ channel: "exit", stream: 0, code: 0, signal: null });
      },
      frame: (session, frame) => {
        if (frame.channel === "close") session.send({ channel: "exit", stream: 0, code: 0, signal: null });
      },
    }));
    const copy = (from: string, to: string) => cli(["cp", from, to], (call) => machine.grant(call), machine);
    const runs = () => server!.calls.filter((call) => call.path === "/op/exec.run").map((call) => call.input);
    const key = expect.any(String);
    expect(await copy("box:/srv/a", "win:incoming")).toBe(EXIT.ok);
    expect(runs()).toEqual([
      { cardId: "place-1", argv: ["kitshn-cp-v1", "read", "/srv/a"], stdin: true, key },
      { cardId: "place-1", argv: tarCreate("/srv/a"), stdin: false, key },
      { cardId: "place-2", ...tarExtract("incoming", true), stdin: true, key },
    ]);
    await server?.close();
    expect(await copy("win:saves\\slot 1", "box:/srv")).toBe(EXIT.ok);
    expect(runs()).toEqual([
      { cardId: "place-2", argv: ["kitshn-cp-v1", "read", "saves\\slot 1"], stdin: true, key },
      { cardId: "place-2", argv: tarCreate("saves\\slot 1", true), stdin: false, key },
      { cardId: "place-1", ...tarExtract("/srv"), stdin: true, key },
    ]);
  });

  it("says why a machine side failed, rather than exiting with no word", async () => {
    const machine = folderMachine(() => ({
      ready: (session) =>
        session.send({ channel: "exit", stream: 0, code: null, signal: null, error: "spawn sh ENOENT" }),
    }));
    expect(await cli(["cp", "box:/srv/a", "Pi:/srv"], (call) => machine.grant(call), machine)).toBe(127);
    expect(lines).toContain("kitshn: the command failed: spawn sh ENOENT");
  });

  it("copies from one machine to another through this client, with credit on both Sessions", async () => {
    const payload = randomBytes(200_000);
    const received: Buffer[] = [];
    const machine = folderMachine((input) => {
      const reads = (input["argv"] as string[])[0] === "tar";
      return {
        ready: (session) => {
          if (!reads) return;
          for (let at = 0; at < payload.byteLength; at += 50_000)
            session.send({ channel: "stdout", stream: 0, bytes: payload.subarray(at, at + 50_000) });
          session.send({ channel: "exit", stream: 0, code: 0, signal: null });
        },
        frame: (session, frame) => {
          if (reads) return;
          if (frame.channel === "stdin") {
            received.push(Buffer.from(frame.bytes));
            session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
          }
          if (frame.channel === "close") session.send({ channel: "exit", stream: 0, code: 0, signal: null });
        },
      };
    });
    expect(await cli(["cp", "box:/srv/data", "Pi:/backup"], (call) => machine.grant(call), machine)).toBe(
      EXIT.ok,
    );
    expect(Buffer.concat(received).equals(payload)).toBe(true);
    const calls = server!.calls.filter((call) => call.path === "/op/exec.run").map((call) => call.input);
    expect(calls).toMatchObject([
      { cardId: "place-1", argv: ["kitshn-cp-v1", "read", "/srv/data"], stdin: true },
      { cardId: "place-1", argv: tarCreate("/srv/data"), stdin: false },
      { cardId: "place-2", ...tarExtract("/backup"), stdin: true },
    ]);
  });
});

describe("kitshn cp from this machine", () => {
  it.each([
    ["box:/tmp/b.txt", "write-to", "/tmp/b.txt"],
    ["box:/srv/new/", "write", "/srv/new/"],
    ["box:", "write", "."],
    ["win:in\\", "write", "in\\"],
    ["win:in\\b.txt", "write-to", "in\\b.txt"],
  ])("asks %s for the role %s, and says what an older kitshn there needs", async (to, role, path) => {
    state = { ...STATE, places: [STATE.places[0], { placeId: "place-2", name: "win", os: "win32 x64" }] };
    writeFileSync(join(dir, "a.txt"), "hi");
    const machine = fakeMachine(() => ({
      ready: (session) =>
        session.send({ channel: "exit", stream: 0, code: null, signal: null, error: "Invalid copy role." }),
    }));
    expect(await cli(["cp", "a.txt", to], (call) => machine.grant(call), machine)).toBe(EXIT.remote);
    expect(op("exec.run")?.input).toMatchObject({
      argv: ["kitshn-cp-v1", role, path, "a.txt", expect.any(String)],
    });
    expect(lines.join("\n")).toContain("Update kitshn on it, or end the path with / to name a folder.");
  });

  it("sends a local folder as a tar stream that unpacks on the machine", async () => {
    mkdirSync(join(dir, "site/css"), { recursive: true });
    writeFileSync(join(dir, "site/index.html"), "<h1>hi</h1>");
    writeFileSync(join(dir, "site/css/a.css"), "h1{}");
    const received: Buffer[] = [];
    const machine = folderMachine(() => ({
      frame: (session, frame) => {
        if (frame.channel === "stdin") {
          received.push(Buffer.from(frame.bytes));
          session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
        }
        if (frame.channel === "close") session.send({ channel: "exit", stream: 0, code: 0, signal: null });
      },
    }));
    expect(await cli(["cp", "site", "box:/srv/www"], (call) => machine.grant(call), machine)).toBe(EXIT.ok);
    const out = join(dir, "out");
    mkdirSync(out);
    execFileSync("tar", ["-xf", "-", "-C", out], { input: Buffer.concat(received) });
    expect(readFileSync(join(out, "site/css/a.css"), "utf8")).toBe("h1{}");
    expect(op("exec.run")?.input).toMatchObject({
      cardId: "place-1",
      ...tarExtract("/srv/www"),
      stdin: true,
    });
  });
});

describe("kitshn cp when one side ends first", () => {
  /** A machine side that sends `size` bytes as stdout (a tar -c), or that exits 2 at its first stdin (a tar -x). */
  const sides = (size: number, bytes: Buffer = randomBytes(size)) =>
    folderMachine((input) =>
      (input["argv"] as string[])[0] === "tar"
        ? {
            ready: (session) => {
              for (let at = 0; at < size; at += 32_768)
                session.send({ channel: "stdout", stream: 0, bytes: bytes.subarray(at, at + 32_768) });
              session.send({ channel: "exit", stream: 0, code: 0, signal: null });
            },
          }
        : {
            frame: (session, frame) => {
              if (frame.channel !== "stdin") return;
              session.send({ channel: "exit", stream: 0, code: 2, signal: null });
              session.close(1000);
            },
          },
    );

  it("stops a local tar when the machine side exits early, and exits with its code", async () => {
    mkdirSync(join(dir, "big"));
    writeFileSync(join(dir, "big/data"), randomBytes(2_000_000));
    const machine = sides(0);
    expect(await cli(["cp", "big", "box:/srv"], (call) => machine.grant(call), machine)).toBe(2);
  });

  it("stops the reading machine when the writing machine exits early", async () => {
    const machine = sides(2_000_000);
    expect(await cli(["cp", "box:/srv/a", "Pi:/srv"], (call) => machine.grant(call), machine)).toBe(2);
    expect(machine.sessions).toHaveLength(3);
  });

  it("exits with the code of a local tar that refuses the stream, with no crash on the broken pipe", async () => {
    const machine = sides(2_000_000, Buffer.alloc(2_000_000, "A"));
    const code = await cli(["cp", "box:/srv/a", "out"], (call) => machine.grant(call), machine);
    expect(code).not.toBe(EXIT.ok);
    expect(code).not.toBe(EXIT.remote);
  });
});

describe("kitshn logs --live", () => {
  it("opens the Session of a session op with the key in its input", async () => {
    const machine = fakeMachine(() => ({
      ready: (session) => {
        session.send({ channel: "stdout", stream: 0, bytes: new TextEncoder().encode("live\n") });
        session.send({ channel: "exit", stream: 0, code: 0, signal: null });
      },
    }));
    expect(
      await cli(["logs", "web", "--plugin", "compose", "--live"], (call) => machine.grant(call), machine),
    ).toBe(EXIT.ok);
    expect(op("compose.logs_live")?.input).toMatchObject({ cardId: "web", key: expect.any(String) });
    expect(Buffer.concat(stdout).toString()).toBe("live\n");
  });

  it("fails before the op mints a Pass when this caller cannot open a Session", async () => {
    const claims = { exp: Math.floor(Date.now() / 1000) + 3600, email: "me@example.com" };
    const token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    // A person logged in to kitshn, but not to the sessions app of the machine.
    const login = {
      read: async () => ({ kitshn: token, sessions: null, passkey: null }),
      write: async () => "memory",
    };
    const code = await cli(["logs", "web", "--plugin", "compose", "--live"], () => run(null), null, {
      env: { KITSHN_TOKEN: "" },
      login,
    });
    expect(code).not.toBe(EXIT.ok);
    expect(lines.join("\n")).toContain("kitshn login --server " + server!.url);
    expect(op("compose.logs_live")).toBeUndefined();
  });

  it("closes the tail and reports a failed output write while the socket is still open", async () => {
    const saved = globalThis.WebSocket;
    let closed = false;
    class TailSocket extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: new ArrayBuffer(1) })));
      }
      close() {
        closed = true;
      }
    }
    globalThis.WebSocket = TailSocket as unknown as typeof WebSocket;
    try {
      await expect(
        cli(
          ["logs", "web", "--plugin", "cf-app", "--live"],
          () => run({ url: "wss://tail.example.com/1" }),
          null,
          {
            write: async () => {
              throw new Error("output closed");
            },
          },
        ),
      ).rejects.toThrow("output closed");
      expect(closed).toBe(true);
    } finally {
      globalThis.WebSocket = saved;
    }
  });

  it("drains cf-app logs --live in order without a Session route", async () => {
    const claims = { exp: Math.floor(Date.now() / 1000) + 3600, email: "me@example.com" };
    const token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    const login = {
      read: async () => ({ kitshn: token, sessions: null, passkey: null }),
      write: async () => "memory",
    };
    const seen: string[] = [];
    const saved = globalThis.WebSocket;
    class TailSocket extends EventTarget {
      constructor(url: string) {
        super();
        seen.push(url);
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([65]).buffer }));
          this.dispatchEvent(new MessageEvent("message", { data: "edge line" }));
          this.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([66]).buffer }));
          this.dispatchEvent(new Event("close"));
        });
      }
      close() {}
    }
    globalThis.WebSocket = TailSocket as unknown as typeof WebSocket;
    try {
      const code = await cli(
        ["logs", "web", "--plugin", "cf-app", "--live"],
        () => run({ url: "wss://tail.example.com/1" }),
        null,
        {
          env: { KITSHN_TOKEN: "" },
          login,
          write: async (bytes) => {
            await new Promise((resolve) => setTimeout(resolve, 0));
            lines.push(new TextDecoder().decode(bytes));
          },
        },
      );
      expect(code).toBe(EXIT.ok);
      expect(op("cf-app.logs_live")?.input).toMatchObject({ cardId: "web" });
      expect(seen).toEqual(["wss://tail.example.com/1"]);
      expect(lines).toEqual(["A", "edge line", "B"]);
    } finally {
      globalThis.WebSocket = saved;
    }
  });
});

describe("kitshn jobs and asks", () => {
  it("lists the Jobs of a machine, and stops one with the --intent of the command", async () => {
    const rows = [
      {
        jobId: "j1",
        kind: "run",
        state: "ended",
        exitCode: 0,
        callerName: "ana",
        createdAt: 0,
        summary: "ls",
        builds: { sha: "1ed30780f89e6efaf029f618b4a18df7a8d77e00", pr: 1254 },
      },
      { jobId: "j2", kind: "ssh", state: "running", callerName: "bob", createdAt: 0, summary: null },
    ];
    expect(await cli(["jobs", "box"], () => run({ jobs: rows }), null)).toBe(EXIT.ok);
    expect(op("jobs.list")?.input).toEqual({ cardId: "place-1" });
    expect(lines).toEqual([
      "ls  #1254 · 1ed3078  run  ended exit 0  ana  1970-01-01T00:00:00.000Z  j1",
      "ssh  running  bob  1970-01-01T00:00:00.000Z  j2",
    ]);
    lines = [];
    expect(await cli(["jobs", "box", "--json"], () => run({ jobs: rows }), null)).toBe(EXIT.ok);
    expect(lines).toEqual([JSON.stringify(rows)]);
    expect(await cli(["jobs", "stop", "box", "j1", "--intent", "stuck"], () => run(null), null)).toBe(
      EXIT.ok,
    );
    expect(op("jobs.stop")?.input).toEqual({ cardId: "place-1", jobId: "j1" });
    expect(op("jobs.stop")?.headers["x-kitshn-intent"]).toBe("stuck");
  });

  it("names the machine of each run of an app to whoever sees it on the map", async () => {
    const at = { kind: "exec.run", state: "running", callerName: "ana", createdAt: 0, summary: "build" };
    const rows = ["place-2", "place-9", "place-edge", null].map((placeId, index) => ({
      ...at,
      jobId: `j${index}`,
      placeId,
    }));
    const rest = (id: string) => `ana  1970-01-01T00:00:00.000Z  ${id}`;
    const plain = ["j0", "j1", "j2", "j3"].map((id) => `build  exec.run  running  ${rest(id)}`);
    expect(await cli(["jobs", "web"], () => run({ jobs: rows }), null)).toBe(EXIT.ok);
    // This caller sees no card place-9, and the edge is no machine.
    expect(lines).toEqual([`build  exec.run  running  on Pi  ${rest("j0")}`, ...plain.slice(1)]);
    expect(op("state.read")?.input).toEqual({ _passive: true });
    // Without a machine on the map the list stands.
    state = { ...STATE, places: [] };
    lines = [];
    expect(await cli(["jobs", "web"], () => run({ jobs: rows }), null)).toBe(EXIT.ok);
    expect(lines).toEqual(plain);
  });

  it("attaches to a running Job over its own Session", async () => {
    const machine = fakeMachine(() => ({
      ready: (session) => {
        session.send({ channel: "stdout", stream: 0, bytes: Buffer.from("tail\n") });
        session.send({ channel: "exit", stream: 0, code: 4, signal: null });
      },
    }));
    expect(await cli(["jobs", "attach", "box", "j1"], (call) => machine.grant(call), machine)).toBe(4);
    expect(op("jobs.attach")?.input).toEqual({ cardId: "place-1", jobId: "j1", key: expect.any(String) });
    expect(Buffer.concat(stdout).toString()).toBe("tail\n");
  });

  it("lists your Asks and the Asks that you answer", async () => {
    const one = {
      id: "a1",
      op: "exec.run",
      text: "run ls on box",
      effects: ["Start a detached Job"],
      callerName: "bob",
      approverName: "ana",
    };
    state = { ...STATE, asksToAnswer: [one] };
    expect(await cli(["asks"], () => run(null), null)).toBe(EXIT.ok);
    expect(lines).toEqual([
      "Your Asks: none",
      "To answer:",
      "  bob → ana  run ls on box  exec.run  a1\n    · Start a detached Job",
    ]);
    lines = [];
    expect(await cli(["asks", "--json"], () => run(null), null)).toBe(EXIT.ok);
    expect(lines).toEqual([JSON.stringify({ myAsks: [], asksToAnswer: [one] })]);
  });

  it("reads the output of a Job from its offsets until it ends", async () => {
    const pages = [
      { out: "a", err: "", next: { out: 1, err: 0 }, done: false },
      { out: "b", err: "e", next: { out: 2, err: 1 }, done: true },
    ];
    let page = 0;
    expect(await cli(["jobs", "logs", "place-1", "j1"], () => run(pages[page++]), null)).toBe(EXIT.ok);
    const reads = server!.calls.filter((call) => call.path === "/op/jobs.output").map((call) => call.input);
    expect(reads).toEqual([
      { cardId: "place-1", jobId: "j1", from: { out: 0, err: 0 } },
      { cardId: "place-1", jobId: "j1", from: { out: 1, err: 0 } },
    ]);
    expect(Buffer.concat(stdout).toString()).toBe("ab");
    expect(Buffer.concat(stderr).toString()).toBe("e");
    // Without --follow, the exit code says only that the output was read.
    expect(op("jobs.get")).toBeUndefined();
  });

  const nothing = { out: "", err: "", next: { out: 0, err: 0 } };
  it.each([
    [{ state: "succeeded", exitCode: 0 }, 0, "succeeded."],
    [{ state: "failed", exitCode: 7 }, 7, "failed with exit code 7."],
    // The command itself ended with the codes that kitshn also uses.
    [{ state: "failed", exitCode: 3 }, 3, "failed with exit code 3."],
    [{ state: "failed", signal: "KILL" }, 137, "failed: signal KILL ended it."],
    // The command passed, but its files did not get into the release.
    [
      { state: "failed", exitCode: 0, summary: "github.tagged: The build passed, but *.dmg found no file." },
      EXIT.remote,
      "failed: github.tagged: The build passed, but *.dmg found no file.",
    ],
    [{ state: "failed", exitCode: 7, summary: "npm" }, 7, "failed with exit code 7: npm"],
    [
      { state: "failed", signal: "KILL", summary: "It took too long." },
      137,
      "failed: signal KILL ended it. It took too long.",
    ],
    [{ state: "failed", summary: "The disk is full." }, EXIT.remote, "failed: The disk is full."],
    [{ state: "canceled", signal: "TERM" }, 143, "was canceled."],
    [{ state: "canceled" }, EXIT.remote, "was canceled."],
    [
      { state: "lost" },
      EXIT.remote,
      "is lost: its machine no longer finds the process, so nobody knows how it ended.",
    ],
  ])("follows a Job to its end and exits as kitshn run does: %o", async (end, code, says) => {
    // kitshn hears of the end a moment after the machine wrote the last output.
    const states = [{ state: "running" }, end];
    const answer = (call: Recorded) =>
      call.path === "/op/jobs.get" ? run(states.shift()) : run({ ...nothing, out: "done\n", done: true });
    expect(
      await cli(["jobs", "logs", "box", "j1", "--follow"], answer, null, { sleep: async () => {} }),
    ).toBe(code);
    expect(Buffer.concat(stdout).toString()).toBe("done\n");
    expect(lines).toEqual([`kitshn: Job j1 ${says}`]);
  });

  it("says that a Job that goes on has written nothing yet, once, and not after its first line", async () => {
    const still = "kitshn: Job j1 still runs and has written nothing yet.";
    expect(await cli(["jobs", "logs", "box", "j1"], () => run({ ...nothing, done: false }), null)).toBe(
      EXIT.ok,
    );
    expect(lines).toEqual([still]);
    lines = [];
    const next = { out: 5, err: 0 };
    const pages = [
      { ...nothing, done: false },
      { ...nothing, done: false },
      { ...nothing, out: "line\n", next, done: false },
      { ...nothing, next, done: false },
      { ...nothing, next, done: true },
    ];
    const answer = (call: Recorded) =>
      call.path === "/op/jobs.get" ? run({ state: "succeeded", exitCode: 0 }) : run(pages.shift());
    expect(
      await cli(["jobs", "logs", "box", "j1", "--follow"], answer, null, { sleep: async () => {} }),
    ).toBe(EXIT.ok);
    expect(Buffer.concat(stdout).toString()).toBe("line\n");
    expect(lines).toEqual([`${still} Waiting for its output.`, "kitshn: Job j1 succeeded."]);
    lines = [];
    // A Job that ended without a word does not go on.
    expect(await cli(["jobs", "logs", "box", "j1"], () => run({ ...nothing, done: true }), null)).toBe(
      EXIT.ok,
    );
    expect(lines).toEqual([]);
  });

  it("ends for a Job whose output never ends or that has none", async () => {
    // The machine lost the process, so its spool never says that it is complete.
    const lost = (call: Recorded) =>
      call.path === "/op/jobs.get" ? run({ state: "lost" }) : run({ ...nothing, done: false });
    expect(await cli(["jobs", "logs", "box", "j1", "--follow"], lost, null, { sleep: async () => {} })).toBe(
      EXIT.remote,
    );
    expect(lines.join()).toContain("is lost");
    lines = [];
    // The answer of a machine always has the code `internal`.
    const never = (call: Recorded) =>
      call.path === "/op/jobs.get"
        ? run({ state: "failed", exitCode: null, summary: "The machine is offline." })
        : refuse("box: the Job j1 has no output on this machine", "internal");
    expect(await cli(["jobs", "logs", "box", "j1", "--follow"], never, null, { sleep: async () => {} })).toBe(
      EXIT.remote,
    );
    expect(lines).toEqual([
      "kitshn: Could not read the last output of Job j1: box: the Job j1 has no output on this machine (internal).",
      "kitshn: Job j1 failed: The machine is offline.",
    ]);
  });

  const unavailable = (headers = {}): Reply => ({ json: {}, status: 503, headers });
  const lost: Reply = { json: null, drop: true };
  /** Failures that another read can get past, and refusals that it cannot. */
  const PASSING: readonly (readonly [string, Reply, RegExp])[] = [
    ["a machine that is away", refuse("The machine box is not connected.", "offline"), /not connected/],
    ["a lost connection", lost, /./],
    ["a server error", unavailable(), /503/],
    [
      "the daily limit of Cloudflare",
      unavailable({ "x-kitshn-plan-reset": "2027-01-01T00:00:00.000Z" }),
      /daily free-plan limit/,
    ],
    ["an op that failed inside kitshn", refuse("storage", "internal"), /storage/],
    ["a pause", refuse("kitshn is paused", "paused"), /paused/],
  ];
  const REFUSALS: readonly (readonly [string, Reply])[] = [
    ["an op refusal", refuse("no Wire")],
    ["a refusal in front of kitshn", { json: {}, status: 403 }],
    ["a sign-in page", { json: {}, status: 302, headers: { location: "/login" } }],
  ];

  describe("--follow while reads fail", () => {
    const page = (out: string, at: number, done = false) =>
      run({ out, err: "", next: { out: at, err: 0 }, done });
    const running = run({ state: "running" });
    /** `jobs logs --follow` against these answers of each read, in order. The last one of `jobs.get` stays. */
    const follow = async (
      outputs: Reply[],
      jobs: Reply[],
      extra: Partial<CliIo> = {},
      ...flags: string[]
    ) => {
      const sleeps: number[] = [];
      const answer = (call: Recorded) =>
        call.path === "/op/jobs.get"
          ? jobs.length > 1
            ? jobs.shift()!
            : jobs[0]!
          : (outputs.shift() ?? refuse("no answer left"));
      const io = { sleep: async (ms: number) => void sleeps.push(ms), ...extra };
      const code = await cli(["jobs", "logs", "place-1", "j1", "--follow", ...flags], answer, null, io);
      return { code, sleeps };
    };
    const reads = (name: string) => server!.calls.filter((call) => call.path === `/op/${name}`);

    it.each(PASSING)("goes on after %s from its offsets, and says it once", async (_, failure, reason) => {
      const outputs = [page("a", 1), failure, failure, page("b", 2), failure, page("c", 3, true)];
      const { code } = await follow(outputs, [running, running, run({ state: "failed", exitCode: 7 })]);
      expect(code).toBe(7);
      expect(Buffer.concat(stdout).toString()).toBe("abc");
      expect(reads("jobs.output").map(({ input }) => (input as { from: { out: number } }).from.out)).toEqual([
        0, 1, 1, 1, 2, 2,
      ]);
      // Once for the two failures in a row, and again for the one after a read that worked.
      expect(lines).toHaveLength(3);
      for (const line of lines.slice(0, 2)) {
        expect(line).toMatch(reason);
        expect(line).toMatch(/^kitshn: Could not read Job j1: .*Still trying\.$/);
      }
    });

    it("waits for a machine that does not answer, says it once, and loses and repeats nothing", async () => {
      const silent = refuse(
        "The machine box did not answer within 30 seconds. You can try the same again.",
        "internal",
      );
      const outputs = [page("a", 1), silent, silent, silent, page("b", 2), page("c", 3, true)];
      const { code } = await follow(outputs, [running, run({ state: "failed", exitCode: 7 })]);
      expect(code).toBe(7);
      expect(Buffer.concat(stdout).toString()).toBe("abc");
      expect(reads("jobs.output").map(({ input }) => (input as { from: { out: number } }).from.out)).toEqual([
        0, 1, 1, 1, 1, 2,
      ]);
      expect(lines).toEqual([
        "kitshn: The machine box did not answer within 30 seconds. Waiting for it.",
        "kitshn: Job j1 failed with exit code 7.",
      ]);
      // Without --follow, the command ends and says that it can run again.
      lines = [];
      expect(await cli(["jobs", "logs", "box", "j1"], () => silent, null)).toBe(EXIT.failed);
      expect(lines).toEqual([
        "kitshn: jobs.output: The machine box did not answer within 30 seconds. You can try the same again. (internal).",
      ]);
    });

    it("has no time limit, asks more slowly, and ends once kitshn knows that the Job is over", async () => {
      const away = refuse("The machine box is not connected.", "offline");
      const jobs = [...Array<Reply>(100).fill(running), run({ state: "lost" })];
      const { code, sleeps } = await follow(Array<Reply>(1000).fill(away), jobs);
      expect(code).toBe(EXIT.remote);
      expect(sleeps.slice(0, 5)).toEqual([2000, 4000, 8000, 10_000, 10_000]);
      expect(sleeps.length).toBeGreaterThan(400);
      expect(reads("jobs.get")).toHaveLength(101);
      expect(lines[0]).toContain("Still trying.");
      expect(lines.slice(1)).toEqual([
        "kitshn: Could not read the last output of Job j1: The machine box is not connected. (offline).",
        expect.stringContaining("is lost"),
      ]);
    });

    it("prints the last output of a Job that ended while its machine was away", async () => {
      const away = refuse("The machine box is not connected.", "offline");
      const end = run({ state: "succeeded", exitCode: 0 });
      expect((await follow([away, page("last", 4, true)], [end])).code).toBe(EXIT.ok);
      expect(Buffer.concat(stdout).toString()).toBe("last");
      expect(lines).toEqual(["kitshn: Job j1 succeeded."]);
    });

    it("goes on when the question how the Job ended fails", async () => {
      const jobs = [lost, unavailable(), run({ state: "succeeded", exitCode: 0 })];
      expect((await follow([page("a", 1, true)], jobs)).code).toBe(EXIT.ok);
      expect(lines).toEqual([expect.stringContaining("Still trying."), "kitshn: Job j1 succeeded."]);
    });

    it.each([
      ...REFUSALS,
      ["an unknown Job", refuse("Card place-1 has no Job j1.", "not-found")] as const,
      ["invalid input", refuse("The Job j1 runs on no machine.", "invalid")] as const,
      ["a read that needs an approval", ask("a1")] as const,
    ])("ends at once on %s", async (_, refusal) => {
      const failure = refuse("The machine box is not connected.", "offline");
      const { code, sleeps } = await follow([failure, refusal], [running]);
      expect(code).toBe("askId" in (refusal.json as object) ? EXIT.asked : EXIT.remote);
      expect(sleeps).toEqual([2000]);
      expect(reads("jobs.output")).toHaveLength(2);
    });

    it("ends at once when the login ended", async () => {
      const token = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
      const now = Math.floor(Date.now() / 1000);
      let kitshn = token(now + 3600);
      const login: LoginStore = {
        read: async () => ({ kitshn }) as LoginTokens,
        write: async () => "memory",
      };
      const sleeps: number[] = [];
      const sleep = async (ms: number) => {
        sleeps.push(ms);
        kitshn = token(now - 1);
      };
      const { code } = await follow([page("", 0), page("", 0)], [running], {
        env: { KITSHN_TOKEN: undefined },
        login,
        sleep,
      });
      expect(code).toBe(EXIT.remote);
      expect(sleeps).toHaveLength(1);
      expect(lines.join()).toContain("kitshn login");
    });

    it("changes nothing without --follow", async () => {
      const away = () => refuse("The machine box is not connected.", "offline");
      expect(await cli(["jobs", "logs", "box", "j1"], away, null)).toBe(EXIT.failed);
      expect(lines).toEqual(["kitshn: jobs.output: The machine box is not connected. (offline)."]);
      expect(reads("jobs.get")).toEqual([]);
    });
  });

  it("says when --notify reaches nobody, and only then", async () => {
    const start = (data: object) => () => run({ kind: "started", jobId: "j1", ...data });
    const argv = ["run", "box", "--detach", "--notify", "--", "make"];
    expect(await cli(argv, start({ notifies: false }), null)).toBe(EXIT.ok);
    expect(lines).toContain("kitshn: --notify reaches no device now, so nobody gets a push when this ends.");
    for (const data of [{ notifies: true }, {}]) {
      lines = [];
      expect(await cli(argv, start(data), null)).toBe(EXIT.ok);
      expect(lines.join()).not.toContain("--notify");
    }
  });

  it("waits for an Ask: 0 approved, 1 denied, 3 still waiting at the timeout", async () => {
    const status = (state: string) =>
      run({ askId: "a1", state, next: `it is ${state}`, expiresAt: Date.now() + 60_000 });
    expect(
      await cli(["asks", "wait", "https://kit.example.com/ask/a1"], () => status("approved"), null),
    ).toBe(EXIT.ok);
    expect(op("ask.read")?.input).toEqual({ askId: "a1" });
    expect(await cli(["asks", "wait", "a1"], () => status("denied"), null)).toBe(EXIT.failed);
    expect(await cli(["asks", "wait", "a1", "--timeout", "0"], () => status("pending"), null)).toBe(
      EXIT.asked,
    );
    expect(askIdOf("a%2F1")).toBe("a%2F1");
  });

  it("prints an exact Job lookup without resubmitting the approved call", async () => {
    const status = run({
      askId: "a1",
      state: "approved",
      next: "Job started.",
      nextAction: { kind: "followJob", cardId: "list", jobId: "j1" },
    });
    expect(await cli(["asks", "wait", "a1"], () => status, null)).toBe(EXIT.ok);
    expect(lines).toContain("kitshn jobs list j1");
    expect(server!.calls.map((call) => call.path)).toEqual(["/op/ask.read"]);
  });
  it("waits with no --timeout until kitshn says the Ask is no longer pending, even past its expiresAt", async () => {
    const states = ["pending", "pending", "expired"];
    const sleeps: number[] = [];
    const read = () => run({ askId: "a1", state: states.shift(), next: "", expiresAt: Date.now() - 1 });
    expect(await cli(["asks", "wait", "a1"], read, null, { sleep: async (ms) => void sleeps.push(ms) })).toBe(
      EXIT.failed,
    );
    expect(sleeps).toEqual([2000, 4000]);
  });

  it("reads less often the longer it waits, and never past --timeout", async () => {
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const sleeps: number[] = [];
    const read = () => run({ askId: "a1", state: "pending", next: "", expiresAt: start + 24 * 3_600_000 });
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    };
    try {
      expect(await cli(["asks", "wait", "a1", "--timeout", "86400"], read, null, { sleep })).toBe(EXIT.asked);
    } finally {
      clock.mockRestore();
    }
    expect(sleeps.slice(0, 5)).toEqual([2000, 4000, 8000, 10_000, 10_000]);
    // Nobody waits noticeably longer: the read comes after a tenth of the time so far.
    let waited = 0;
    for (const pause of sleeps) {
      expect(pause).toBeLessThanOrEqual(Math.max(10_000, Math.min(60_000, waited / 10)));
      waited += pause;
    }
    expect(Math.max(...sleeps)).toBe(60_000);
    expect(waited).toBe(86_400_000);
    // Before, a day took about 8,640 reads.
    expect(sleeps.length).toBeLessThan(1_500);
  });

  it("lets kitshn hold its reads where it can, and never sleeps then", async () => {
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    };
    const inputs = () =>
      server!.calls
        .filter((call) => call.path === "/op/ask.read")
        .map((call) => call.input as { waitMs?: number });
    /** `after`: how long each held read takes, in order. Then somebody approves. */
    const held = async (after: number[], holds = true) => {
      sleeps.length = 0;
      let first = true;
      const read = () => {
        if (!first) now += after.shift() ?? 0;
        first = false;
        const over = after.length === 0;
        return run({
          askId: "a1",
          state: over ? "approved" : "pending",
          next: "",
          ...(holds && !over && { holds }),
        });
      };
      return cli(["asks", "wait", "a1"], read, null, { sleep });
    };
    try {
      expect(await held([60_000, 60_000, 100])).toBe(EXIT.ok);
      expect([inputs().map(({ waitMs }) => waitMs), sleeps]).toEqual([
        [undefined, 60_000, 60_000, 60_000],
        [],
      ]);
      // One that comes back early, such as after the first of two answers, is held again after a short pause. It gets
      // longer, so a kitshn that cannot hold a read is never asked again and again.
      expect(await held([5, 5, 5, 5])).toBe(EXIT.ok);
      expect([inputs().map(({ waitMs }) => waitMs), sleeps]).toEqual([
        [undefined, 60_000, 60_000, 60_000, 60_000],
        [2000, 4000, 6000],
      ]);
      // An older kitshn does not say that it can.
      expect(await held([0, 0, 0], false)).toBe(EXIT.ok);
      expect([inputs().map(({ waitMs }) => waitMs), sleeps]).toEqual([
        [undefined, undefined, undefined, undefined],
        [2000, 4000, 8000],
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  const answered = (state: string) => run({ askId: "a1", state, next: "" });
  /** `asks wait` against these answers in order, with no real pause. */
  const waitFor = (answers: Reply[], ...flags: string[]) =>
    cli(["asks", "wait", "a1", ...flags], () => answers.shift() ?? refuse("no answer left"), null, {
      sleep: async () => {},
    });

  it.each(PASSING)("goes on after %s, and says it once", async (_, failure, reason) => {
    expect(await waitFor([answered("pending"), failure, failure, failure, answered("approved")])).toBe(
      EXIT.ok,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(reason);
    expect(lines[0]).toMatch(/It stays open.*Still trying\.$/);
  });

  it.each(["denied", "expired"])("ends with 1 for %s, also after a failure", async (state) => {
    expect(await waitFor([lost, answered(state)])).toBe(EXIT.failed);
    expect(lines.at(-1)).toBe(`${state}: `);
  });

  it("follows the request that took the place of one that ended after a change", async () => {
    const ended = (askId?: string) =>
      run({
        askId: "a1",
        state: "expired",
        next: "Send the same call again.",
        nextAction: { kind: "resubmit", reason: "changed", ...(askId ? { askId } : {}) },
      });
    expect(await waitFor([ended("a2"), answered("pending"), answered("approved")])).toBe(EXIT.ok);
    expect(server!.calls.filter((call) => call.path === "/op/ask.read").map((call) => call.input)).toEqual([
      { askId: "a1" },
      { askId: "a2" },
      { askId: "a2" },
    ]);
    expect(lines[0]).toMatch(/something that it decides on changed.*\/ask\/a2$/);
    // This command has no call that it could send again.
    expect(await waitFor([ended()])).toBe(EXIT.failed);
    expect(lines.at(-1)).toBe("expired: Send the same call again.");
  });

  it("ends with 2 for an unknown Ask", async () => {
    expect(await waitFor([refuse("No Ask a1.", "not-found")])).toBe(EXIT.usage);
    expect(lines).toEqual(["kitshn: No Ask a1."]);
  });

  it.each(REFUSALS)("ends with 3 on %s, after one read", async (_, refusal) => {
    expect(await waitFor([refusal], "--json")).toBe(EXIT.asked);
    expect(server!.calls).toHaveLength(1);
    expect(lines[0]).toMatch(/Could not read the request: .*It stays open.*Run the same command again/);
    expect(JSON.parse(lines[1]!)).toEqual({ askId: "a1", state: "pending" });
  });

  it("ends with 3 and the reason when kitshn cannot be reached until --timeout", async () => {
    expect(await waitFor([lost], "--timeout", "0")).toBe(EXIT.asked);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("It stays open");
  });

  it("ends with 3 after a day when no read ever works, because no Ask stays open longer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    let hours = 0;
    const sleep = async () => {
      hours++;
      vi.setSystemTime(Date.now() + 3_600_000);
    };
    expect(await cli(["asks", "wait", "a1"], () => lost, null, { sleep })).toBe(EXIT.asked);
    expect(hours).toBe(24);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/It stays open.*Run the same command again/);
  });

  it("ends with 3 when the caller has no identity", async () => {
    const env = { KITSHN_TOKEN: undefined };
    const login: LoginStore = { read: async () => null, write: async () => "memory" };
    // A sign-in can still come, so only --timeout ends this.
    const code = await cli(["asks", "wait", "a1", "--timeout", "0"], () => run({}), null, { env, login });
    expect(code).toBe(EXIT.asked);
    expect(lines[0]).toContain("not signed in");
    expect(server!.calls).toEqual([]);
  });
});

describe("kitshn login", () => {
  const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  const live = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, email: "me@example.com" });

  const memory = (): LoginStore & { tokens: Map<string, LoginTokens> } => {
    const tokens = new Map<string, LoginTokens>();
    return {
      tokens,
      read: async (origin) => tokens.get(origin) ?? null,
      write: async (origin, value) => {
        tokens.set(origin, value);
        return "memory";
      },
    };
  };

  /** The token of the passkey Access app that the browser approval hands over. */
  const passkeyToken = jwt({ exp: Math.floor(Date.now() / 1000) + 600, email: "me@example.com", aud: "pk" });
  const handoffData = (origin: string, overrides: Record<string, unknown> = {}) => ({
    id: "h1",
    pollToken: "p1",
    userCode: "ABCD-EFGH",
    url: `${origin}/op/passkey/cli?code=h1`,
    expiresAt: Date.now() + 300_000,
    ...overrides,
  });
  const expired: Reply = {
    json: { ok: false, error: { code: "not-found", message: "Passkey login expired or unknown." } },
    status: 404,
  };
  const pending = run({ status: "pending", expiresAt: Date.now() + 300_000 });
  const approved = run({ status: "approved", token: passkeyToken });
  /** The CLI passkey handoff of a kitshn: it starts `handoffData(origin)`, and each poll answers the next of `polls`. */
  const handoff =
    (polls: Reply[] = [pending, approved], startOverrides: Record<string, unknown> = {}) =>
    (call: Recorded, origin: string): Reply | null =>
      call.path === "/api/passkey/cli"
        ? { json: { ok: true, data: handoffData(origin, startOverrides) }, status: 201 }
        : call.path === "/api/passkey/cli/poll"
          ? (polls.shift() ?? expired)
          : null;

  /**
   * `kitshn login` against a kitshn whose `state.read` answers `seen` and whose passkey handoff is `passkey`; answers
   * the URLs of its Access logins, the pages that it opened and its waits.
   */
  async function login(
    argv: readonly string[],
    seen: object,
    store: LoginStore,
    onLogin?: (url: string) => Promise<string>,
    passkey: (call: Recorded, origin: string) => Reply | null = handoff(),
  ) {
    const urls: string[] = [];
    const opened: string[] = [];
    const sleeps: number[] = [];
    let origin = "";
    server = await fakeKitshn(
      (call) => (call.path === "/op/state.read" ? run(seen) : passkey(call, origin)) ?? refuse("no"),
    );
    origin = new URL(server.url).origin;
    const code = await runCli(["login", ...argv, "--server", server.url], {
      env: {},
      cwd: dir,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      write: () => {},
      login: store,
      accessLogin: async (url) => {
        urls.push(url);
        return onLogin ? onLogin(url) : live;
      },
      openUrl: (url) => void opened.push(url),
      sleep: async (ms) => void sleeps.push(ms),
    });
    return { code, urls, opened, sleeps, origin };
  }

  it("logs in to the kitshn host, the sessions app of any machine and the passkey route", async () => {
    const store = memory();
    const { code, urls, opened, sleeps, origin } = await login(
      ["--passkey"],
      { ...STATE, viewer: { memberId: "m1", name: "Ana" } },
      store,
    );
    const expectedUrl = `${origin}/op/passkey/cli?code=h1`;
    expect(code).toBe(EXIT.ok);
    expect(urls).toEqual([`${origin}/`, "https://kitshn-s-place-1.example.com/"]);
    expect(server!.calls[0]?.headers["cf-access-token"]).toBe(live);
    // The passkey handoff goes with the plain login, and the CLI prints the link and the code before it waits.
    const polls = server!.calls.filter((call) => call.path === "/api/passkey/cli/poll");
    expect(polls.map((call) => [call.headers["cf-access-token"], call.input])).toEqual([
      [live, { id: "h1", pollToken: "p1" }],
      [live, { id: "h1", pollToken: "p1" }],
    ]);
    expect(lines).toEqual(
      expect.arrayContaining([
        "kitshn: confirm your passkey in a browser (desktop or phone):",
        `  ${expectedUrl}`,
        "  code: ABCD-EFGH",
      ]),
    );
    expect(opened).toEqual([expectedUrl]);
    expect(sleeps).toHaveLength(2);
    expect(store.tokens.get(origin)).toEqual({ kitshn: live, sessions: live, passkey: passkeyToken });
    expect(lines.at(-1)).toContain("as Ana (me@example.com)");
    expect(lines.at(-1)).toContain("Passkey sign-in valid for about ");
  });

  it("fails --passkey when the handoff expires, returns a foreign URL, or returns a bad token, and retries transient poll errors", async () => {
    const store = memory();
    // Transient 503 during polling recovers on the next poll.
    const recovered = await login(
      ["--passkey"],
      STATE,
      store,
      undefined,
      handoff([{ json: null, status: 503 }, approved]),
    );
    expect(recovered.code).toBe(EXIT.ok);
    expect(store.tokens.get(recovered.origin)?.passkey).toBe(passkeyToken);

    const fresh = memory();
    const foreign = await login(
      ["--passkey"],
      STATE,
      fresh,
      undefined,
      handoff([], { url: "https://evil.example.com/op/passkey/cli?code=h1&x=calc" }),
    );
    expect(foreign.code).toBe(EXIT.failed);
    expect(foreign.opened).toEqual([]);
    expect(lines.at(-1)).toContain("refused passkey login link outside");

    const soonExpiring = jwt({ exp: Math.floor(Date.now() / 1000) + 10, email: "me@example.com", aud: "pk" });
    const stale = await login(
      ["--passkey"],
      STATE,
      fresh,
      undefined,
      handoff([run({ status: "approved", token: soonExpiring })]),
    );
    expect(stale.code).toBe(EXIT.failed);
    expect(lines.at(-1)).toContain("less than a minute left");

    const wrongEmail = jwt({
      exp: Math.floor(Date.now() / 1000) + 600,
      email: "other@example.com",
      aud: "pk",
    });
    const mismatch = await login(
      ["--passkey"],
      STATE,
      fresh,
      undefined,
      handoff([run({ status: "approved", token: wrongEmail })]),
    );
    expect(mismatch.code).toBe(EXIT.failed);
    expect(lines.at(-1)).toContain("different account");

    const late = await login(["--passkey"], STATE, fresh, undefined, handoff([pending, expired]));
    expect(late.code).toBe(EXIT.failed);
    expect(lines.at(-1)).toContain("the passkey login expired before the browser approved it");
    // An older kitshn: its Worker does not route /api/passkey/cli.
    const older = await login(["--passkey"], STATE, fresh, undefined, () => ({ json: null, status: 404 }));
    expect(older.code).toBe(EXIT.failed);
    expect(older.opened).toEqual([]);
    expect(lines.at(-1)).toContain("does not support /api/passkey/cli yet");
    expect(fresh.tokens.size).toBe(0);
  });

  it("prefers connected v3 places, tries the next candidate on failure, and keeps --passkey working when all fail", async () => {
    const mixed = {
      places: [
        { placeId: "old-box", name: "old", connected: false, protocol: "offline" },
        { placeId: "legacy-box", name: "legacy", connected: true, protocol: "legacy" },
        { placeId: "live-box", name: "live", connected: true, protocol: "v3" },
      ],
      cards: [],
      zone: "example.com",
    };
    const fallbackStore = memory();
    const fallback = await login(["--passkey"], mixed, fallbackStore, async (url) => {
      if (url === "https://kitshn-s-live-box.example.com/") throw new Error("DNS resolution failed.");
      return live;
    });
    expect(fallback.code).toBe(EXIT.ok);
    expect(fallback.urls).toEqual([
      `${fallback.origin}/`,
      "https://kitshn-s-live-box.example.com/",
      "https://kitshn-s-old-box.example.com/",
    ]);
    expect(fallbackStore.tokens.get(fallback.origin)).toEqual({
      kitshn: live,
      sessions: live,
      passkey: passkeyToken,
    });

    const failedStore = memory();
    const failed = await login(["--passkey"], mixed, failedStore, async (url) => {
      if (url.startsWith("https://kitshn-s-")) throw new Error("DNS resolution failed.");
      return live;
    });
    expect(failed.code).toBe(EXIT.ok);
    expect(failed.urls).toEqual([
      `${failed.origin}/`,
      "https://kitshn-s-live-box.example.com/",
      "https://kitshn-s-old-box.example.com/",
    ]);
    expect(failedStore.tokens.get(failed.origin)).toEqual({
      kitshn: live,
      sessions: null,
      passkey: passkeyToken,
    });
    expect(lines.at(-1)).toContain(
      "skipped sessions login (kitshn-s-old-box.example.com): DNS resolution failed. Run kitshn login again once a session host is reachable",
    );
  });

  it("keeps a live matching sessions token on sessions login failure, and drops an expired or other-user one", async () => {
    const one = {
      places: [{ placeId: "live-box", name: "live", connected: true, protocol: "v3" }],
      cards: [],
      zone: "example.com",
    };
    const failSessions = async (url: string) => {
      if (url.startsWith("https://kitshn-s-")) throw new Error("Access timeout.");
      return live;
    };
    const existing = jwt({ exp: Math.floor(Date.now() / 1000) + 7200, email: "me@example.com" });
    const otherUser = jwt({ exp: Math.floor(Date.now() / 1000) + 7200, email: "other@example.com" });
    const expired = jwt({ exp: 1, email: "me@example.com" });

    for (const [prior, expected] of [
      [existing, existing],
      [otherUser, null],
      [expired, null],
    ] as const) {
      const store = memory();
      // Pre-populate whatever origin fakeKitshn binds to by wrapping read to return the prior token.
      const seeded: LoginStore = {
        read: async () => ({ kitshn: live, sessions: prior, passkey: null }),
        write: store.write,
      };
      const result = await login(["--passkey"], one, seeded, failSessions);
      expect(result.code).toBe(EXIT.ok);
      expect(store.tokens.get(result.origin)).toEqual({
        kitshn: live,
        sessions: expected,
        passkey: passkeyToken,
      });
      if (expected !== null) expect(lines.at(-1)).toContain("kept your existing sessions token");
    }
  });

  it("signs in while the keychain does not answer", async () => {
    const store = memory();
    const locked: LoginStore = {
      read: async () => {
        throw new KeychainUnavailable("security failed (exit 36)");
      },
      write: store.write,
    };
    const { code, origin } = await login([], STATE, locked, async (url) => {
      if (url.startsWith("https://kitshn-s-")) throw new Error("Access timeout.");
      return live;
    });
    expect(code).toBe(EXIT.ok);
    expect(store.tokens.get(origin)).toEqual({ kitshn: live, sessions: null, passkey: null });
  });

  it("finds the sessions app for a guest that sees only a card on a machine, and needs no plugins.list", async () => {
    const guest = {
      places: [],
      cards: [
        {
          id: "db",
          look: "port",
          placeId: "place-2",
          capabilities: { workload: { config: { driver: "port" } } },
        },
      ],
      zone: "example.com",
    };
    const { code, urls } = await login([], guest, memory());
    expect(code).toBe(EXIT.ok);
    expect(urls[1]).toBe("https://kitshn-s-place-2.example.com/");
    expect(server!.calls.map((call) => call.path)).toEqual(["/op/state.read"]);
    // The edge has no session host.
    const page = { id: "page", look: "site", placeId: "place-edge", capabilities: {} };
    const alone = await login([], { places: [], cards: [page], zone: "example.com" }, memory());
    expect(alone.urls).toHaveLength(1);
    expect(lines.at(-1)).toContain("you reach no machine with a session host yet");
  });

  it("sends the login token, the passkey token on the passkey route, and fails on an ended login", async () => {
    const store = memory();
    const origin = "https://kit.example.com";
    store.tokens.set(origin, { kitshn: live, sessions: null, passkey: null });
    const headers = credentials(origin, {}, fetch, store);
    expect(await headers()).toEqual({ "cf-access-token": live });
    await expect(headers({ passkey: true })).rejects.toThrow("kitshn login --passkey");
    store.tokens.set(origin, { kitshn: jwt({ exp: 1 }), sessions: null, passkey: null });
    await expect(headers()).rejects.toThrow("Run kitshn login --server https://kit.example.com");
  });
});

describe("Session", () => {
  async function openOn(machine: FakeMachine, log?: (line: string) => void) {
    const key = await sessionKey();
    const reply = machine.grant({ input: { cardId: "place-1", key: key.thumbprint } } as unknown as Recorded);
    const grant = (reply.json as { data: SessionGrant }).data;
    return Session.open(grant, key, { kind: "direct", headers: {} }, machine.open, undefined, log);
  }

  it("drains accepted output before reporting a missing exit and stops a failed sink", async () => {
    const machine = fakeMachine(() => ({
      ready(socket) {
        for (let i = 0; i < 3; i++) socket.send({ channel: "stdout", stream: 0, bytes: Buffer.from([i]) });
        socket.close(1006, "sensitive close text");
      },
    }));
    const logs: string[] = [];
    const session = await openOn(machine, (line) => logs.push(line));
    const release = Promise.withResolvers<void>();
    const writes: number[] = [];
    let returned = false;
    const done = pumpJob(session, {
      stdin: null,
      stderr: () => {},
      stdout: async (bytes) => {
        await release.promise;
        writes.push(bytes[0]!);
        if (bytes[0] === 1) throw new Error("disk full");
      },
    }).catch((error) => {
      returned = true;
      return String(error);
    });
    await session.ended;
    await new Promise((resolve) => setImmediate(resolve));
    const early = returned;
    release.resolve();
    const reason = await done;
    expect(early).toBe(false);
    expect(writes).toEqual([0, 1]);
    expect(reason).toContain("disk full");
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("sensitive close text");
    expect(JSON.parse(logs[0]!)).toMatchObject({
      side: "client",
      closeCode: 1006,
      reason: "missing-handshake",
      receivedBytes: 3,
      maxQueuedBytes: 3,
      exitCode: null,
    });
  });

  it("does not wake a credit waiter for a grant on another stream", async () => {
    const machine = fakeMachine(() => ({}));
    const logs: string[] = [];
    const session = await openOn(machine, (line) => logs.push(line));
    const [peer] = machine.sessions;
    session.on(1, () => {});
    session.on(2, () => {});
    const write = session.write(1, new Uint8Array(INITIAL_CREDIT_BYTES + 1));
    peer!.send({ channel: "credit", stream: 2, bytes: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    peer!.send({ channel: "credit", stream: 1, bytes: 1 });
    await write;
    session.close();
    await session.ended;
    expect(JSON.parse(logs[0]!).creditWaits).toBe(1);
  });

  it("widens stream 0 and each dial stream to STREAM_WINDOW_BYTES with one credit, after the dial", async () => {
    const machine = fakeMachine(() => ({
      frame(session, frame) {
        if (frame.channel === "credit" && frame.stream === 0)
          session.send({ channel: "exit", stream: 0, code: 0, signal: null });
      },
    }));
    const session = await openOn(machine);
    const [fake] = machine.sessions;
    const socket = { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, on() {} };
    const stream = bridgeDial(session, socket, 22, () => {});
    expect(fake!.frames.slice(0, 2)).toEqual([
      { channel: "dial", stream, port: 22 },
      { channel: "credit", stream, bytes: STREAM_WINDOW_EXTRA },
    ]);
    expect(await pumpJob(session, { stdout: () => {}, stderr: () => {}, stdin: null })).toEqual({
      code: 0,
      signal: null,
    });
    expect(fake!.frames[2]).toEqual({ channel: "credit", stream: 0, bytes: STREAM_WINDOW_EXTRA });
  });

  it("fails the Job and closes the Session, with no close of stdin, when the stdin source fails", async () => {
    // The machine waits for the rest of the bundle, as `receiveBundle` does.
    const machine = fakeMachine(() => ({}));
    const session = await openOn(machine);
    const [fake] = machine.sessions;
    async function* bundle(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode('{"env":{}}\n');
      throw new Error("tar could not pack the bundle.");
    }
    await expect(pumpJob(session, { stdout: () => {}, stderr: () => {}, stdin: bundle() })).rejects.toThrow(
      "tar could not pack the bundle.",
    );
    expect(await session.ended).toEqual({ code: SESSION_CLOSE.ended, reason: "the local input failed" });
    expect(fake!.frames.some((frame) => frame.channel === "stdin")).toBe(true);
    expect(fake!.frames.some((frame) => frame.channel === "close" && frame.stream === 0)).toBe(false);
  });

  it("keeps a credit that comes before its stream has a handler, and never sends past the credit", async () => {
    const machine = fakeMachine(() => ({
      ready: (session) => session.send({ channel: "credit", stream: 0, bytes: 10 }),
    }));
    const session = await openOn(machine);
    const [fake] = machine.sessions;
    // The machine sends its credit a moment after ready, before this client reads stream 0.
    await new Promise((done) => setTimeout(done, 20));
    session.on(0, () => {});
    // The first window and the early credit go out at once; one byte more waits for credit.
    const writing = session.write(0, new Uint8Array(INITIAL_CREDIT_BYTES + 11));
    const sent = () =>
      fake!.frames.reduce((sum, frame) => sum + (frame.channel === "stdin" ? frame.bytes.byteLength : 0), 0);
    await until(() => (sent() === INITIAL_CREDIT_BYTES + 10 ? true : null), "the stdin");
    await new Promise((done) => setTimeout(done, 20));
    expect(sent()).toBe(INITIAL_CREDIT_BYTES + 10);
    session.close();
    await expect(writing).rejects.toThrow("the Session closed");
  });

  it("rejects a write that waits for credit once its stream ends here", async () => {
    const machine = fakeMachine(() => ({}));
    const session = await openOn(machine);
    session.on(1, () => {});
    const writing = session.write(1, new Uint8Array(INITIAL_CREDIT_BYTES + 1));
    session.off(1);
    await expect(writing).rejects.toThrow("the stream 1 of the Session ended");
    session.close();
  });
});

describe("a machine that goes silent", () => {
  const open = async () => {
    const machine = fakeMachine(() => ({}));
    const key = await sessionKey();
    const reply = machine.grant({ input: { cardId: "place-1", key: key.thumbprint } } as unknown as Recorded);
    const grant = (reply.json as { data: SessionGrant }).data;
    const logs: string[] = [];
    // The connection is dead: nothing answers the close either.
    const dead: typeof machine.open = (...args) => ({ ...machine.open(...args), close: () => {} });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => void vi.useRealTimers());
    const session = await Session.open(grant, key, { kind: "direct", headers: {} }, dead, undefined, (line) =>
      logs.push(line),
    );
    let ended: { code: number } | null = null;
    void session.ended.then((end) => (ended = end));
    const later = async (keepalives: number) => {
      vi.advanceTimersByTime(keepalives * KEEPALIVE_MS);
      await new Promise((resolve) => setImmediate(resolve));
      return ended;
    };
    return { session, later, logs, peer: machine.sessions[0]! };
  };

  it("ends the Session after three keepalives with no frame, even when nobody answers its close", async () => {
    const { session, later, logs } = await open();
    const job = pumpJob(session, { stdout: () => {}, stderr: () => {}, stdin: null }).catch(
      (error: unknown) => error,
    );
    expect(await later(3)).toBeNull();
    expect(await later(1)).toMatchObject({ code: 1006 });
    expect(await job).toMatchObject({ passing: true, message: expect.stringContaining("silent") });
    expect(JSON.parse(logs[0]!)).toMatchObject({ closeCode: 1006 });
    expect(logs).toHaveLength(1);
  });

  it("goes on when any frame comes in time, however slow the line is", async () => {
    const { later, peer } = await open();
    for (let i = 0; i < 4; i++) {
      expect(await later(3)).toBeNull();
      peer.send({ channel: i % 2 ? "keepalive" : "credit", stream: 0, bytes: 1 } as never);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await later(4)).not.toBeNull();
  });

  it("writes its diagnostics when this side closes, before the socket says so", async () => {
    const { session, logs } = await open();
    session.close();
    expect(JSON.parse(logs[0]!)).toMatchObject({ event: "session.close", closeCode: 1000, local: true });
  });
});

describe("the window of a stream", () => {
  let windows: StreamWindows;
  beforeEach(() => void (windows = new StreamWindows()));
  // All streams of a process share the places for wide ones.
  afterEach(() => windows.closeAll());

  /** A stream over a line of `speed` MB/s, on a clock of its own. Answers the speed and the window at the end. */
  function line(stream: number) {
    let now = 0;
    let arrived = 0;
    let open = INITIAL_CREDIT_BYTES + windows.open(stream);
    const credits = [{ at: 0, bytes: open }];
    return (megabytes: number, speed: number, rtt: number) => {
      const start = now;
      for (let left = megabytes * 1e6; left > 0;) {
        const credit = credits[0]!;
        const bytes = Math.min(64 * 1024, credit.bytes);
        arrived = Math.max(arrived, credit.at + rtt / 2) + bytes / (speed * 1000);
        now = arrived;
        if ((credit.bytes -= bytes) === 0) credits.shift();
        const back = windows.taken(stream, bytes, now);
        open += back - bytes;
        if (back > 0) credits.push({ at: now + rtt / 2, bytes: back });
        left -= bytes;
      }
      return { speed: (megabytes * 1000) / (now - start), window: open };
    };
  }

  it("gets wider on a long line, where that makes the stream faster", () => {
    const send = line(0);
    expect(send(3, 11, 300).speed).toBeLessThan(4);
    send(30, 11, 300);
    const { speed, window } = send(50, 11, 300);
    expect(speed).toBeGreaterThan(8);
    expect(window).toBe(STREAM_WINDOW_MAX_BYTES);
  });

  it("stays at 1 MiB on a line that is full already, so nothing waits behind it", () => {
    const send = line(0);
    send(30, 11, 78);
    expect(send(20, 11, 78).window).toBe(STREAM_WINDOW_BYTES);
  });

  it("gets smaller again when the line gets shorter", () => {
    const send = line(0);
    expect(send(60, 11, 300).window).toBe(STREAM_WINDOW_MAX_BYTES);
    send(500, 11, 40);
    expect(send(1, 11, 40).window).toBeLessThanOrEqual(2 * STREAM_WINDOW_BYTES);
  });

  it("widens at most 16 streams of a process, and gives the place back at the end of one", () => {
    const sizes = Array.from({ length: 20 }, (_, stream) => line(stream)(60, 11, 300).window);
    expect(sizes.filter((size) => size > STREAM_WINDOW_BYTES)).toHaveLength(16);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(68 * STREAM_WINDOW_BYTES);
    windows.closeAll();
    expect(line(1)(60, 11, 300).window).toBe(STREAM_WINDOW_MAX_BYTES);
  });
});

describe("Session routes", () => {
  it("dials direct, through the link socket of the daemon by the place card, or the deploy relay of the server", async () => {
    const grant = {
      pass: "a+b",
      direct: "wss://kitshn-s-place-1.example.com/session?pass=a%2Bb",
      placeId: "place-1",
    };
    expect(await dialOf(grant, { kind: "direct", headers: { a: "b" } })).toEqual({
      url: grant.direct,
      headers: { a: "b" },
    });
    expect(await dialOf(grant, { kind: "link", socket: "/run/kitshn-plugins/link.sock" })).toEqual({
      url: "ws+unix:///run/kitshn-plugins/link.sock:/place-1/session?pass=a%2Bb",
      headers: {},
    });
    const credentials = async () => ({ authorization: "Bearer jwt" });
    // The origin of `--server`, which the OIDC token names as its audience; `ws:` only for a local `http:` server.
    expect(await dialOf(grant, { kind: "relay", server: "https://kit.example.com/x", credentials })).toEqual({
      url: "wss://kit.example.com/deploy/session?pass=a%2Bb",
      headers: { authorization: "Bearer jwt" },
    });
    expect((await dialOf(grant, { kind: "relay", server: "http://127.0.0.1:8787", credentials })).url).toBe(
      "ws://127.0.0.1:8787/deploy/session?pass=a%2Bb",
    );
  });
});

describe("Sessions of a GitHub Actions run", () => {
  /** The CLI in GitHub Actions: no service token, an OIDC token from the fake, and a fake relay at `probe`. */
  async function inActions(argv: readonly string[], machine: FakeMachine, probe: Reply) {
    server = await fakeKitshn((call) =>
      call.path === "/token"
        ? { json: { value: "gh-jwt" } }
        : call.path === "/deploy/op/state.read"
          ? run(state)
          : call.path === "/deploy/op/exec.run"
            ? machine.grant(call)
            : call.path === "/deploy/session"
              ? probe
              : refuse(`unexpected ${call.path}`),
    );
    return runCli(argv, {
      env: {
        KITSHN_SERVER: server.url,
        GITHUB_ACTIONS: "true",
        ACTIONS_ID_TOKEN_REQUEST_URL: `${server.url}/token?api-version=2.0`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
      },
      cwd: dir,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      write: (bytes) => void stdout.push(Buffer.from(bytes)),
      writeErr: (bytes) => void stderr.push(Buffer.from(bytes)),
      openSocket: machine.open,
      input: () => chunks(),
    });
  }

  it("checks only the CI relay with the repository identity", async () => {
    state = {
      ...STATE,
      viewer: { memberId: "repo" },
      places: [
        {
          placeId: "place-1",
          name: "box",
          connected: true,
          protocol: "v3",
          checkAllowed: true,
          connection: { agent: "connected", generation: crypto.randomUUID(), tunnel: null },
        },
      ],
    };
    const machine = fakeMachine(echoJob(0));
    expect(
      await inActions(["connection", "box", "--json"], machine, { json: { outcome: "reached", http: 204 } }),
    ).toBe(0);
    const check = server!.calls.find((call) => call.path === "/deploy/session");
    expect(check?.query.get("check")).toBe("place-1");
    expect(check?.query.has("pass")).toBe(false);
    expect(check?.headers.authorization).toBe("Bearer gh-jwt");
    expect(machine.sessions).toHaveLength(0);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ route: "ci-relay", outcome: "reached" });
  });
  it("opens the Session through /deploy/session of the server, with the OIDC token of its origin", async () => {
    const machine = fakeMachine(echoJob(0));
    const code = await inActions(["run", "box", "--", "cat", "-"], machine, refuse("unused"));
    expect(code).toBe(0);
    const [session] = machine.sessions;
    expect(session?.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/deploy\/session\?pass=[\w-]{43}$/);
    expect(new URL(session!.url).host).toBe(new URL(server!.url).host);
    expect(session?.headers).toEqual({ authorization: "Bearer gh-jwt" });
    const minted = server!.calls.filter((call) => call.path === "/token");
    expect(minted.map((call) => call.query.get("audience"))).toContain(new URL(server!.url).origin);
  });

  it("says why the relay did not open the Session: the machine, or the refusal of kitshn", async () => {
    // A dial that never upgrades, as Node reports it: 1006 and no status.
    const failing = (): FakeMachine => {
      const machine = fakeMachine(echoJob(0));
      return {
        ...machine,
        open: (_url, _headers, events) => {
          setImmediate(() => events.closed(1006, ""));
          return { send: () => {}, close: () => {} };
        },
      };
    };
    const offline = {
      json: { ok: false, error: { code: "refused", message: "Expected a WebSocket." } },
      status: 426,
    };
    expect(await inActions(["run", "box", "--", "ls"], failing(), offline)).toBe(EXIT.remote);
    expect(lines.at(-1)).toContain(
      "kitshn admitted this run and its Pass, but the session host of place-1 did not take the Session",
    );
    const probe = server!.calls.find((call) => call.path === "/deploy/session");
    expect(probe?.headers.authorization).toBe("Bearer gh-jwt");
    expect(probe?.query.get("pass")).toMatch(/^[\w-]{43}$/);
    await server?.close();
    const blocked = {
      json: { ok: false, error: { code: "refused", message: "A pull request run waits for an owner." } },
      status: 403,
    };
    expect(await inActions(["run", "box", "--", "ls"], failing(), blocked)).toBe(EXIT.remote);
    expect(lines.at(-1)).toContain(
      "kitshn refused the Session relay (HTTP 403): A pull request run waits for an owner.",
    );
    await server?.close();
    const spent = {
      json: { ok: false, error: { code: "refused", message: "No such Pass for you." } },
      status: 404,
    };
    expect(await inActions(["run", "box", "--", "ls"], failing(), spent)).toBe(EXIT.remote);
    expect(lines.at(-1)).toContain("A Pass lives 60 s and opens one Session");
    await server?.close();
    // An older Worker without `/deploy/session` answers a non-JSON HTML 404 or redirect, or the probe fails to connect.
    expect(
      await relayProblem(
        "wss://kit.example.com/deploy/session?pass=p",
        { authorization: "Bearer gh-jwt" },
        async () => new Response("<html>not found</html>", { status: 404 }),
        "place-1",
      ),
    ).toMatchObject({
      text: expect.stringContaining("has no Session relay for GitHub Actions (HTTP 404)"),
      later: false,
    });
    expect(
      await relayProblem(
        "wss://kit.example.com/deploy/session?pass=p",
        { authorization: "Bearer gh-jwt" },
        async () => {
          throw new Error("connection reset");
        },
        "place-1",
      ),
    ).toEqual({ text: "kit.example.com does not answer (Error: connection reset).", later: true });
    // A drop after `nonce` already upgraded, so the CLI does not probe a spent Pass.
    const dropAfterNonce = (): FakeMachine => {
      const machine = fakeMachine(echoJob(0));
      return {
        ...machine,
        open: (_url, _headers, events) => {
          setImmediate(() => {
            events.text(JSON.stringify({ type: "nonce", nonce: "n1" }));
            events.closed(1006, "");
          });
          return { send: () => {}, close: () => {} };
        },
      };
    };
    expect(await inActions(["run", "box", "--", "ls"], dropAfterNonce(), spent)).toBe(EXIT.remote);
    expect(server!.calls.some((call) => call.path === "/deploy/session")).toBe(false);
    expect(lines.at(-1)).toContain("the Session closed (1006).");
  });
});

describe("kitshn stats", () => {
  const placeData = {
    cardId: "place-1",
    window: "1h",
    intervalMs: 30_000,
    cpuCores: 4,
    memTotalBytes: 8 * 1024 ** 3,
    samples: [
      {
        at: 1,
        cpuPct: 10,
        memUsedBytes: 1024 ** 3,
        diskUsedBytes: 10 * 1024 ** 3,
        diskTotalBytes: 100 * 1024 ** 3,
      },
      {
        at: 2,
        cpuPct: 80,
        memUsedBytes: 2 * 1024 ** 3,
        diskUsedBytes: 11 * 1024 ** 3,
        diskTotalBytes: 100 * 1024 ** 3,
      },
    ],
    deploys: [],
  };
  const composeData = {
    cardId: "web",
    placeId: "place-1",
    window: "6h",
    intervalMs: 180_000,
    samples: [{ at: 1, cpuPct: 50, memUsedBytes: 200 * 1024 ** 2, memLimitBytes: 0 }],
    containers: [
      {
        name: "web-app-1",
        service: "app",
        state: "running",
        health: null,
        restarts: 2,
        exitCode: 137,
        oomKilled: true,
        startedAt: 1,
        cpuPct: 50,
        memUsedBytes: 200 * 1024 ** 2,
        memLimitBytes: 0,
      },
    ],
    health: { state: "oom-killed", since: 1, service: "app", restarts: 2, exitCode: 137 },
    previewLimits: {
      group: "web",
      cpus: 1,
      memoryBytes: 256 * 1024 ** 2,
      mode: "compose-divided",
      effective: { cpus: 1, memoryBytes: 256 * 1024 ** 2 },
      warning: "This darwin machine has no cgroup v2.",
    },
    deploys: [{ jobId: "7", at: 1, endedAt: 2, state: "succeeded" }],
  };
  const answer = (call: Recorded): Reply =>
    call.path === "/op/place.stats"
      ? run(placeData)
      : call.path === "/op/compose.stats"
        ? run(composeData)
        : run({});

  it("reads a machine by name with place.stats, and a Compose card with compose.stats", async () => {
    expect(await cli(["stats", "box", "--window", "1h"], answer, null)).toBe(EXIT.ok);
    expect(op("place.stats")?.input).toEqual({ cardId: "place-1", window: "1h" });
    expect(lines[0]).toBe("box (place-1), last 1h (one point per 1m)");
    expect(lines.join("\n")).toContain("peak 80.0% of 4 cores");
    lines = [];
    expect(await cli(["stats", "web"], answer, null)).toBe(EXIT.ok);
    expect(op("compose.stats")?.input).toEqual({ cardId: "web", window: "6h" });
    const text = lines.join("\n");
    expect(lines[0]).toBe("Photo library (web), last 6h (one point per 3m)");
    expect(text).toContain("Health  oom-killed (app)");
    expect(text).toContain("Preview limit  1 CPU and 256 MiB for all previews of web (compose-divided)");
    expect(text).toContain("Warning  This darwin machine has no cgroup v2.");
  });

  it("prints JSON with --json, takes --kind with no lookup, and refuses another card kind or window", async () => {
    expect(await cli(["stats", "web", "--kind", "compose", "--json"], answer, null)).toBe(EXIT.ok);
    expect(JSON.parse(lines.at(-1)!)).toEqual(composeData);
    expect(server?.calls.some((call) => call.path === "/op/state.read")).toBe(false);
    expect(await cli(["stats", "db"], answer, null)).toBe(EXIT.usage);
    expect(await cli(["stats", "web", "--window", "7d"], answer, null)).toBe(EXIT.usage);
    expect(await cli(["stats", "web", "--kind", "port"], answer, null)).toBe(EXIT.usage);
  });
});

describe("githubMasked", () => {
  const masked = (env: Record<string, string>, data: unknown) => {
    const err: string[] = [];
    const io = { env, cwd: "/", out: () => {}, err: (line: string) => err.push(line), write: async () => {} };
    const client = githubMasked(
      { server: "https://k.example", call: async () => ({ ok: true as const, data }) } as OpClient,
      io,
    );
    return { err, call: (name: string) => client.call(name, {}) };
  };

  it("masks only the secrets of an answer, and the token of github.mint_token, once each", async () => {
    const values = {
      values: { TOKEN: "s3cret-v4lue", PORT: "8080", MODE: "production" },
      secretKeys: ["TOKEN"],
    };
    const { err, call } = masked({ GITHUB_ACTIONS: "true" }, values);
    await call("secrets.inject");
    await call("stores.env");
    expect(err.filter((line) => line === "::add-mask::s3cret-v4lue")).toHaveLength(1);
    expect(err.join("\n")).not.toContain("production");
    const minted = masked({ GITHUB_ACTIONS: "true" }, { token: "ghs_t0ken", expiresAt: "x" });
    await minted.call("github.mint_token");
    expect(minted.err).toContain("::add-mask::ghs_t0ken");
  });

  it("writes nothing outside GitHub Actions or with KITSHN_NO_GH_MASK=1", async () => {
    for (const env of [{}, { GITHUB_ACTIONS: "true", KITSHN_NO_GH_MASK: "1" }]) {
      const { err, call } = masked(env, { value: "s3cret-v4lue" });
      await call("secrets.read");
      expect(err).toEqual([]);
    }
  });
});

describe("kitshn connection", () => {
  it("names only the state of the route in the JSON, never an address", async () => {
    state = {
      ...sample,
      places: [{ ...sample.places[0], localRoute: "ready", addresses: ["192.168.7.21"] }],
    };
    await cli(["connection", "box", "--json"], () => refuse("never"), null, {
      fetch: async (url, init) =>
        url.hostname === "127.0.0.1" ? fetch(url, init) : new Response(null, { status: 503 }),
    });
    expect(JSON.parse(lines[0]!)).toMatchObject({ localRoute: "ready" });
    expect(lines.join(" ")).not.toContain("192.168.7.21");
  });
  it("does not ask for an address that kitshn still makes", async () => {
    state = { ...sample, places: [{ ...sample.places[0]!, opening: true }] } as never;
    const asked: string[] = [];
    const code = await cli(["connection", "box"], () => refuse("never"), null, {
      fetch: async (url, init) => {
        asked.push(url.hostname);
        return fetch(url, init);
      },
    });
    expect(code).toBe(EXIT.failed);
    expect(new Set(asked)).toEqual(new Set(["127.0.0.1"]));
    expect(lines.join(" ")).toContain("kitshn still makes its address at Cloudflare.");
  });
  it.each([
    ["off", "Local network switched off for this machine"],
    ["ready", "Local network possible"],
  ])("says why a Session goes straight to the machine or not: %s", async (localRoute, words) => {
    state = { ...sample, places: [{ ...sample.places[0]!, localRoute }] } as never;
    await cli(["connection", "box"], () => refuse("never"), null);
    expect(lines.join(" ")).toContain(words);
    await server?.close();
    lines.length = 0;
    await cli(["connection", "box", "--json"], () => refuse("never"), null);
    expect(JSON.parse(lines[0]!)).toMatchObject({ localRoute });
  });
  const sample = {
    ...STATE,
    viewer: { memberId: "alice" },
    places: [
      {
        placeId: "place-1",
        name: "box",
        connected: true,
        protocol: "v3",
        checkAllowed: true,
        connection: {
          agent: "connected",
          generation: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          tunnel: { state: "ready", observedAt: Date.now() },
        },
      },
    ],
  };
  it.each([
    [true, false],
    [true, true],
    [false, false],
  ])("reports missing Session login without opening a route (json %s, expired %s)", async (json, expired) => {
    state = sample;
    const claims = { exp: Math.floor(Date.now() / 1000) + 3600, email: "me@example.com" };
    const token = "h." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".s";
    const login = {
      read: async () => ({
        kitshn: token,
        sessions: expired
          ? "h." + Buffer.from(JSON.stringify({ ...claims, exp: 1 })).toString("base64url") + ".s"
          : null,
        passkey: null,
      }),
      write: async () => "memory",
    };
    expect(
      await cli(["connection", "box", ...(json ? ["--json"] : [])], () => refuse("never"), null, {
        env: { KITSHN_TOKEN: "" },
        login,
      }),
    ).toBe(EXIT.failed);
    if (json) expect(JSON.parse(lines[0]!)).toMatchObject({ outcome: "login", attemptedAt: null });
    else expect(lines.join(" ")).toContain("kitshn login --server " + server!.url);
    expect(server?.calls).toHaveLength(1);
  });
  it.each([530, 403, 204])("observes HTTP %s with no command or grant", async (status) => {
    state = sample;
    let calls = 0;
    const exit = await cli(
      ["connection", "box", "--json"],
      () => {
        throw Error("unexpected action");
      },
      null,
      {
        fetch: async (url, init) => {
          if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return fetch(url, init);
          calls++;
          expect(url.href).toBe("https://kitshn-s-place-1.example.com/session");
          expect(init.method).toBe("HEAD");
          expect(init.redirect).toBe("manual");
          const headers = new Headers(init.headers);
          expect(headers.get("cf-access-client-id")).toBe("id");
          return new Response(null, {
            status,
            headers: { "x-kitshn-reply": headers.get("x-kitshn-check")! },
          });
        },
      },
    );
    expect(lines.join(" ")).not.toContain("secret");
    expect(calls).toBe(1);
    expect(server?.calls.map((call) => [call.path, call.input])).toEqual(
      Array(2).fill(["/op/state.read", { _passive: true }]),
    );
    expect(JSON.parse(lines[0]!)).toMatchObject({
      agent: "connected",
      route: "direct",
      http: status,
      outcome: status === 204 ? "reached" : status === 403 ? "refused" : "unreachable",
    });
    expect(exit).toBe(status === 204 ? 0 : 1);
  });
  it.skipIf(process.platform === "win32")(
    "checks a local agent link without attaching the caller's Access token",
    async () => {
      state = sample;
      const { createServer } = await import("node:http");
      const socket = join(dir, "link.sock");
      let path = "";
      let credential = false;
      const proxy = createServer((req, res) => {
        path = req.url ?? "";
        credential = !!req.headers["cf-access-client-secret"];
        res.writeHead(204, { "x-kitshn-reply": req.headers["x-kitshn-check"] });
        res.end();
      });
      await new Promise<void>((resolve, reject) => proxy.on("error", reject).listen(socket, resolve));
      try {
        expect(
          await cli(["connection", "box", "--json"], () => refuse("never"), null, { linkSocket: socket }),
        ).toBe(0);
        expect(path).toBe("/place-1/session");
        expect(credential).toBe(false);
        expect(JSON.parse(lines.at(-1)!)).toMatchObject({ route: "local-link", outcome: "reached" });
      } finally {
        proxy.close();
      }
    },
  );
  it("does not contact a machine without check access", async () => {
    state = { ...sample, places: [{ ...sample.places[0], checkAllowed: false }] };
    expect(await cli(["connection", "box"], () => refuse("never"), null)).toBe(1);
    expect(lines.join(" ")).toContain("Access required");
    expect(server?.calls).toHaveLength(1);
  });
});

describe("a command of an agent that waits for its approvals", () => {
  const askId = "example";
  const request = { json: { ok: false, identityRequest: true, askId }, status: 202 };
  const status = (state: string, used = false) =>
    run({
      askId,
      op: "exec.run",
      state,
      job: null,
      used,
      approverName: "Robin",
      text: "run cat",
      nextAction: { kind: used ? "verify" : "retryExact" },
      answer: { duration: "once" },
      expiresAt: Date.now() + 3600000,
    });
  for (const state of ["denied", "expired", "used", "pending", "refused"]) {
    it(`ends in ${state}`, async () => {
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      onTestFinished(() => clock.mockRestore());
      const code = await cli(
        ["run", "box", "--json", "--wait-for-approval", "--", "cat"],
        ({ path }) =>
          path !== "/op/ask.read"
            ? request
            : state === "refused"
              ? refuse("Login ended")
              : state === "used"
                ? status("approved", true)
                : status(state),
        null,
        {
          sleep: async (ms) => {
            now += ms;
          },
        },
      );
      expect(server!.calls.filter((c) => c.path === "/op/exec.run")).toHaveLength(1);
      if (state === "refused") {
        expect(lines.join("\n")).toContain("Login ended");
        // The request stays open, so this is no failure.
        expect(code).toBe(3);
      } else {
        expect(code).toBe(state === "pending" ? 3 : 255);
        expect(lines.join("\n")).toContain(
          state === "pending" ? "Nobody approved exec.run within 300 s." : state,
        );
      }
    });
  }
  it("warns about a discarded pipe before sending again and survives a lost read", async () => {
    let sends = 0,
      reads = 0,
      warnedBeforeRetry = false;
    const machine = fakeMachine(() => ({
      ready: (s) => s.send({ channel: "exit", stream: 0, code: 0, signal: null }),
    }));
    const input = vi.fn(() => chunks(Buffer.from("pipe")));
    const code = await cli(
      ["run", "box", "--wait-for-approval", "--", "cat"],
      (call) => {
        if (call.path === "/op/ask.read") {
          reads++;
          return reads === 2 ? { drop: true, json: null } : status(reads < 3 ? "pending" : "approved");
        }
        if (++sends === 1) return { ...request, json: { ...request.json, withoutInput: true } };
        expect(call.input).toMatchObject({ stdin: false });
        expect(call.input).not.toHaveProperty("stdinByDefault");
        warnedBeforeRetry = lines.join("\n").includes("no input");
        const grant = machine.grant(call);
        (grant.json as { data: Record<string, unknown> }).data["stdin"] = false;
        return grant;
      },
      machine,
      { input, sleep: async () => {} },
    );
    expect(code).toBe(0);
    expect(input).not.toHaveBeenCalled();
    expect(lines.join("\n")).toContain("Still trying");
    expect(lines.join("\n")).toContain("no input");
    expect(warnedBeforeRetry).toBe(true);
  });
  it("does not use a legacy streaming grant for a file", async () => {
    writeFileSync(join(dir, "example"), "content");
    const machine = fakeMachine(echoJob(0));
    const code = await cli(
      ["run", "box", "--stdin-file", "example", "--", "cat"],
      (call) => {
        const { input: _ignored, ...legacy } = call.input as Record<string, unknown>;
        return machine.grant({ ...call, input: legacy });
      },
      machine,
    );
    expect({ code, sessions: machine.sessions.length, output: Buffer.concat(stdout).toString() }).toEqual({
      code: 255,
      sessions: 0,
      output: "",
    });
  });
});

it.each(
  ["--stdin", "--stdin-file=missing"].flatMap((input) =>
    ["--detach", "--json", "--sync", "--no-stdin"].map((flag) => [input, flag]),
  ),
)("refuses %s with %s", async (input, flag) => {
  const code = await cli(["run", "box", input!, flag!, "--", "cat"], () => ask("unexpected"), null);
  expect({ code, sent: Boolean(op("exec.run")) }).toEqual({ code: EXIT.usage, sent: false });
});

it("never prints a script while it waits for its approval", async () => {
  writeFileSync(join(dir, "s.sh"), "TOKEN=hunter2\nls\n");
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => clock.mockRestore());
  const text = "run a script of 2 lines with /bin/sh on box, named s.sh:\nTOKEN=hunter2↵\nls↵\n";
  await cli(
    ["run", "box", "--json", "--wait-for-approval", "--script", "s.sh"],
    ({ path }) =>
      path !== "/op/ask.read"
        ? { json: { ok: false, identityRequest: true, askId: "example" }, status: 202 }
        : run({
            askId: "example",
            op: "exec.run",
            state: "pending",
            job: null,
            used: false,
            approverName: "Robin",
            text,
            nextAction: { kind: "retryExact" },
            answer: null,
            expiresAt: now + 3600000,
          }),
    null,
    {
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  expect(lines.join("\n")).toContain("Waiting for Robin");
  expect(lines.join("\n")).not.toContain("hunter2");
});

it("lets no line of a script pass for another request in the list", async () => {
  const text =
    "run a script of 2 lines with /bin/sh on box, named s.sh:\nls\n  Robin → you  run ls on box  exec.run  ask-9";
  const said: string[] = [];
  const ask = { id: "ask-1", callerName: "Sam", approverName: "Robin", text, op: "exec.run", effects: [] };
  const { asks } = await import("./remote.ts");
  const client = {
    call: async () => ({ ok: true, data: { myAsks: [ask], asksToAnswer: [] } }),
    state: async () => ({ myAsks: [ask], asksToAnswer: [] }),
  };
  await asks({ client, io: { out: (line: string) => said.push(line), err: () => {} } } as never, false).catch(
    (e: Error) => said.push(String(e)),
  );
  expect(said.join("\n")).not.toContain("ask-9");
});

describe("run --script", () => {
  const send = async (args: readonly string[], more: Partial<CliIo> = {}) => {
    const machine = fakeMachine(echoJob(0));
    const code = await cli(["run", "box", ...args], (call) => machine.grant(call), machine, {
      input: () => chunks(),
      ...more,
    });
    return { code, input: op("exec.run")?.input as Record<string, unknown> | undefined };
  };
  const text = `#!/usr/bin/env -S sh -eu\necho "$1" 'it''s' \\\\ ↵\n`;

  it("sends the file as it is, in place of a command, with the words after --", async () => {
    writeFileSync(join(dir, "deploy.sh"), text);
    const { code, input } = await send(["--script", "deploy.sh", "--", "a b", "--flag"], {
      input: () => chunks(Buffer.from("typed")),
    });
    expect(code).toBe(0);
    expect(input).toMatchObject({
      script: { text, name: "deploy.sh", args: ["a b", "--flag"] },
      stdin: true,
    });
    expect(input).not.toHaveProperty("argv");
    // The script stays out of every message.
    expect(lines.join("\n")).not.toContain("echo");
  });

  it("reads the script from stdin, which then is no input of it", async () => {
    const { code, input } = await send(["--script", "-"], {
      input: () => chunks(Buffer.from(text.slice(0, 9)), Buffer.from(text.slice(9))),
    });
    expect([code, input]).toMatchObject([0, { script: { text }, stdin: false }]);
    expect(input!["script"]).toEqual({ text });
  });

  it("leaves out a file name that is not safe in a path or a text", async () => {
    writeFileSync(join(dir, "my script.sh"), "ls");
    expect((await send(["--script", "my script.sh"])).input!["script"]).toEqual({ text: "ls" });
  });

  it.each([
    ["a missing file", null, "cannot read"],
    ["an empty file", "", "not empty"],
    ["a program", Buffer.from([0x7f, 0x45, 0xff, 0]), "takes a text file"],
    ["a zero byte", "a\0b", "not empty"],
    ["a file that is too large", "x".repeat(64 * 1024 + 1), "at most 64 KB"],
    ["a first line that ends as on Windows", "#!/bin/sh\r\nls\r\n", "LF line ends"],
  ])("refuses %s before anything is sent", async (_, content, says) => {
    if (content !== null) writeFileSync(join(dir, "s"), content);
    const { code, input } = await send(["--script", "s"]);
    expect({ code, input, calls: server?.calls.length ?? 0 }).toEqual({
      code: EXIT.usage,
      input: undefined,
      calls: 0,
    });
    expect(lines.join("\n")).toContain(says);
  });

  it.each([
    ["--script", "s", "--sh", "ls"],
    ["--script", "s", "--sync"],
    ["--script", "-", "--stdin"],
    ["--script", "-", "--stdin-file", "s"],
  ])("refuses %s %s with %s", async (...args) => {
    writeFileSync(join(dir, "s"), "ls");
    expect(await send(args)).toEqual({ code: EXIT.usage, input: undefined });
  });

  it("waits for its end, or goes on alone", async () => {
    writeFileSync(join(dir, "s"), "ls");
    for (const [flag, field] of [
      ["--json", "wait"],
      ["--detach", "detach"],
    ] as const) {
      await server?.close();
      await cli(["run", "box", "--script", "s", flag], () => run({ kind: "started", jobId: "j" }), null);
      expect(op("exec.run")?.input).toMatchObject({
        script: { text: "ls", name: "s" },
        stdin: false,
        [field]: true,
      });
    }
  });
});

describe("timed terminal endings", () => {
  it("keeps the SSH exit code without recommending a repeat after a normal exit", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "ssh"), "#!/bin/sh\nexit 17\n", { mode: 0o755 });
    const path = process.env["PATH"];
    process.env["PATH"] = bin + ":" + path;
    try {
      const machine = fakeMachine(() => ({}));
      const code = await cli(
        ["ssh", "box", "--", "example-command", "example-argument"],
        (call) => {
          const { data } = machine.grant(call).json as { data: object };
          return run({ ...data, cert: "dummy", user: "dev", endsAt: Date.now() + 4000 });
        },
        machine,
        { env: { XDG_CONFIG_HOME: join(dir, "config") } },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(code).toBe(17);
      expect(lines.some((line) => line.includes("example-argument"))).toBe(false);
      expect(lines.some((line) => line.includes("Ask again"))).toBe(false);
    } finally {
      process.env["PATH"] = path;
    }
  });

  it("keeps a normal Job exit and does not report an expiry", async () => {
    const machine = fakeMachine(() => ({
      ready: (session) => {
        session.send({ channel: "stdout", stream: 0, bytes: Buffer.from("tail\n") });
        session.send({ channel: "exit", stream: 0, code: 4, signal: null });
      },
    }));
    const code = await cli(
      ["jobs", "attach", "box", "j1"],
      (call) => {
        const { data } = machine.grant(call).json as { data: object };
        return run({ ...data, endsAt: Date.now() + 4000 });
      },
      machine,
      {
        out: () => {
          throw new Error("text on stdout");
        },
      },
    );
    expect(code).toBe(4);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(Buffer.concat(stdout).toString()).toBe("tail\n");
    expect(lines.join("\n")).not.toContain("Ask again");
  });

  it("reports a timed Job close only once", async () => {
    const machine = fakeMachine(() => ({
      ready: (session) => setTimeout(() => session.close(SESSION_CLOSE.revoked, "revoked"), 10),
    }));
    const code = await cli(
      ["jobs", "attach", "box", "j1"],
      (call) => {
        const { data } = machine.grant(call).json as { data: object };
        return run({ ...data, endsAt: Date.now() + 5 });
      },
      machine,
    );
    expect(code).not.toBe(0);
    expect(lines.join("\n")).toContain("Ask again");
    expect(lines.join("\n")).not.toContain("went away");
  });
});

it("jobs attach waits for combined approval, keeps stdout byte-exact, and accepts a grant without endsAt", async () => {
  const machine = fakeMachine(() => ({
    ready: (session) => {
      session.send({ channel: "stdout", stream: 0, bytes: Buffer.from([0, 255, 1]) });
      session.send({ channel: "exit", stream: 0, code: 9, signal: null });
    },
  }));
  let sends = 0;
  let reads = 0;
  const askId = "example";
  const code = await cli(
    ["jobs", "attach", "box", "j1", "--wait-for-approval", "60"],
    (call) => {
      if (call.path === "/op/ask.read")
        return run({
          askId,
          op: "jobs.attach",
          job: null,
          used: false,
          state: ++reads === 1 ? "pending" : "approved",
          answer: { duration: "once" },
          nextAction: { kind: "retryExact" },
          expiresAt: Date.now() + 60_000,
        });
      if (++sends === 1) return { json: { ok: false, identityRequest: true, askId }, status: 202 };
      return machine.grant(call);
    },
    machine,
    {
      out: () => {
        throw new Error("text on stdout");
      },
      sleep: async () => {},
    },
  );
  expect(code).toBe(9);
  expect(sends).toBe(2);
  expect(lines.join("\n")).toContain("jobs.attach waits for approval: ");
  expect(lines.join("\n")).not.toContain("closes this");
  expect(Buffer.concat(stdout)).toEqual(Buffer.from([0, 255, 1]));
});

describe("a Session right after a join", () => {
  const ADDRESS = "wss://kitshn-s-place-1.example.com/";
  /** The computer finds no session host, and reaches kitshn itself as ever. */
  const noHost: Fetch = async (url, init) => {
    if (url.hostname.startsWith("kitshn-s-")) throw new Error("getaddrinfo ENOTFOUND");
    return fetch(url, init);
  };
  /** `box` as `state.read` names it, and what changes it after `pauses` pauses. */
  const box = (more: object = {}) => ({
    ...STATE,
    places: STATE.places.map((place) =>
      place.placeId === "place-1" ? { ...place, connected: true, ...more } : place,
    ),
  });
  beforeEach(() => void (state = box()));
  /** Runs `argv` while the first `misses` dials reach no machine. A pause lasts no time, and `paused` hears of each. */
  const start = async (
    argv: readonly string[],
    {
      misses = 0,
      opening = false,
      fetch: fetcher = noHost,
      paused = () => {},
      answer,
    }: {
      misses?: number;
      opening?: boolean;
      fetch?: Fetch;
      paused?: (count: number) => void;
      answer?: Reply;
    },
    job = echoJob(0),
  ) => {
    const machine = fakeMachine(job);
    const dials: string[] = [];
    let pauses = 0;
    const code = await cli(
      argv,
      (call) => {
        if (answer) return answer;
        const reply = machine.grant(call) as { json: { data: object } };
        return opening ? { ...reply, json: { ...reply.json, data: { ...reply.json.data, opening } } } : reply;
      },
      machine,
      {
        fetch: fetcher,
        input: () => chunks(),
        sleep: async () => paused(++pauses),
        openSocket: (url, headers, events) => {
          dials.push(url);
          if (dials.length > misses) return machine.open(url, headers, events);
          setImmediate(() => events.closed(1006, ""));
          return { send: () => {}, close: () => {} };
        },
      },
    );
    const waits = lines.filter((line) => line.includes("Waiting up to"));
    return {
      code,
      dials,
      pauses,
      waits,
      runs: server!.calls.filter(({ path }) => path === "/op/exec.run").length,
    };
  };

  it.each([[["run", "box", "--", "ls"]], [["run", "box", "--sync", "--", "ls"]]])(
    "waits for the address and says so once: kitshn %j",
    async (argv) => {
      const run = await start(argv, { misses: 3 });
      expect(run).toMatchObject({ code: 0, pauses: 3, runs: 1 });
      expect(run.dials).toHaveLength(4);
      // One Pass for all of them.
      expect(new Set(run.dials).size).toBe(1);
      expect(run.waits).toEqual([
        "kitshn: box (place-1) is connected, but its address at Cloudflare does not answer. Waiting up to 10 s for it.",
      ]);
    },
  );

  it("dials nothing before kitshn wrote the address, because a computer keeps that a name does not exist", async () => {
    state = box({ opening: true });
    const asked: string[] = [];
    let ready = false;
    const run = await start(["run", "box", "--", "ls"], {
      opening: true,
      fetch: async (url, init) => {
        if (url.hostname.startsWith("kitshn-s-")) asked.push(url.href);
        return fetch(url, init);
      },
      paused: (count) => {
        ready = count >= 5;
        if (ready) state = box();
      },
    });
    expect(ready).toBe(true);
    // One more pause after kitshn has it.
    expect(run).toMatchObject({ code: 0, pauses: 6, runs: 1 });
    expect(run.waits).toHaveLength(1);
    expect(run.dials).toEqual([expect.stringContaining(ADDRESS)]);
    expect(asked).toEqual([]);
  });

  it("waits a moment and tries when the caller may not see the machine", async () => {
    // They may run an Action of the app, and not see where it runs.
    state = { ...STATE, places: [] };
    const run = await start(["do", "web", "build"], { opening: true }, () => ({
      ready: (session) => session.send({ channel: "exit", stream: 0, code: 0, signal: null }),
    }));
    expect(run).toMatchObject({ code: 0, pauses: 3 });
    expect(run.dials).toHaveLength(1);
  });

  it("gives up with the reason and the exit code of today, sooner where kitshn makes no address", async () => {
    const run = await start(["run", "box", "--", "ls"], { misses: Infinity });
    expect(run).toMatchObject({ code: EXIT.remote, pauses: 5 });
    expect(run.waits).toHaveLength(1);
    expect(lines.at(-1)).toContain("The machine has no session host yet, or this network cannot reach it.");
    await server?.close();
    lines = [];
    state = box({ opening: true });
    const never = await start(["run", "box", "--", "ls"], { opening: true });
    expect(never).toMatchObject({ code: EXIT.remote, pauses: 15, dials: [] });
    expect(never.waits[0]).toContain("is not ready yet. Waiting up to 30 s");
    expect(lines.at(-1)).toContain("Nothing started on box (place-1). Try again in a minute.");
  });

  it("keeps the 30 seconds once the address is there, because it takes a moment to be known everywhere", async () => {
    const run = await start(["run", "box", "--", "ls"], { misses: Infinity, opening: true });
    expect(run).toMatchObject({ code: EXIT.remote, pauses: 15 });
    expect(run.waits).toHaveLength(1);
    expect(run.dials).toHaveLength(15);
  });

  it("ends the wait with --timeout, which counts from the start", async () => {
    const run = await start(["run", "box", "--timeout", "5", "--", "ls"], { misses: Infinity });
    expect(run).toMatchObject({ code: EXIT.remote, pauses: 2 });
    expect(run.waits[0]).toContain("Waiting up to 5 s");
    expect(lines.at(-1)).toContain("Command timed out after 5 s. Nothing started on box (place-1).");
  });

  it.each([
    ["Access refuses it", async () => new Response(null, { status: 403 }), "Access required"],
    [
      "the login ended",
      async () => new Response(null, { status: 302, headers: { location: "/x" } }),
      "redirected",
    ],
  ])("tells it at once when %s", async (_, answer, says) => {
    const run = await start(["run", "box", "--", "ls"], {
      misses: Infinity,
      fetch: async (url, init) => (url.hostname.startsWith("kitshn-s-") ? answer() : fetch(url, init)),
    });
    expect(run).toMatchObject({ code: EXIT.remote, pauses: 0, waits: [] });
    expect(run.dials).toHaveLength(1);
    expect(lines.at(-1)).toContain(says);
  });

  it("tells a refusal of kitshn, an open request and a machine that is offline at once", async () => {
    for (const [answer, code] of [
      [refuse("Refused: needs control on card:place-1."), EXIT.remote],
      [refuse("Needs a passkey.", "passkey"), EXIT.remote],
      [refuse("The machine place-1 is offline.", "offline"), EXIT.remote],
      [ask("a1"), EXIT.asked],
    ] as const) {
      const run = await start(["run", "box", "--", "ls"], { answer });
      expect(run).toMatchObject({ code, pauses: 0, dials: [], waits: [] });
      await server?.close();
    }
    // It went offline since it gave the Pass.
    for (const opening of [false, true]) {
      state = box();
      const run = await start(["run", "box", "--", "ls"], {
        misses: Infinity,
        opening,
        paused: () => (state = box({ connected: false })),
      });
      expect(run).toMatchObject({ code: EXIT.remote, pauses: 1 });
      await server?.close();
    }
  });

  it("repeats nothing after the machine answered", async () => {
    // It breaks after the nonce, so nobody knows whether the machine took the proof.
    const events: number[] = [];
    const machine = fakeMachine(echoJob(0));
    const code = await cli(["run", "box", "--", "ls"], (call) => machine.grant(call), machine, {
      fetch: noHost,
      sleep: async (ms) => void events.push(ms),
      openSocket: (_url, _headers, socket) => {
        setImmediate(() => {
          socket.text(JSON.stringify({ type: "nonce", nonce: "n1" }));
          socket.closed(1006, "");
        });
        return { send: () => {}, close: () => {} };
      },
    });
    expect([code, events]).toEqual([EXIT.remote, []]);
    await server?.close();
    // And after the start: one Session, one Job.
    let started = 0;
    const run = await start(["run", "box", "--", "ls"], {}, () => ({
      ready: (session) => {
        started += 1;
        session.close(1006);
      },
    }));
    expect(run).toMatchObject({ code: EXIT.remote, pauses: 0, runs: 1, waits: [] });
    expect([run.dials.length, started]).toEqual([1, 1]);
  });
});

describe.skipIf(process.platform === "win32")("the local tar of kitshn run --sync", () => {
  afterEach(() => vi.unstubAllEnvs());
  /** `tar` stands for the real one in `script`, which runs in its place. */
  const sync = async (script: string, job = echoJob(0)) => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    mkdirSync(join(dir, "work"));
    writeFileSync(join(dir, "work", "a.txt"), "hi");
    const path = process.env["PATH"];
    writeFileSync(join(bin, "tar"), `#!/bin/sh\nPATH='${path}'\n${script}\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${path}`);
    const machine = fakeMachine(job);
    const argv = ["run", "box", "--sync", "--dir", join(dir, "work"), "--", "ls"];
    const started = Date.now();
    const code = await cli(argv, (call) => machine.grant(call), machine);
    return { code, ms: Date.now() - started, failed: lines.find((line) => line.includes("tar failed")) };
  };
  /** A command that is done as soon as it has the end marker of the archive, before the padding after it. */
  const early = () => ({
    frame: (session: FakeSession, frame: SessionFrame) => {
      if (frame.channel === "stdin") session.send({ channel: "exit", stream: 0, code: 0, signal: null });
    },
  });
  /** GNU `tar` closes its output and needs a moment more to end. */
  const CLOSES = 'tar "$@" || exit $?; exec >&-;';

  it("may end after the command, which keeps its exit code", async () => {
    expect(await sync(`${CLOSES} sleep 0.2`)).toMatchObject({ code: 0, failed: undefined });
  });

  it("may still write its padding when the command is done", async () => {
    // 4 MB, far more than a pipe holds.
    expect(await sync('exec tar -b 8192 "$@"', early)).toMatchObject({ code: 0, failed: undefined });
  });

  it.each([
    ["however late", `${CLOSES} sleep 0.2; exit 2`, echoJob(0)],
    ["with the command done before its padding", 'tar -b 8192 "$@"; exit 2', early],
  ])("still fails the call when it fails by itself, %s", async (_, script, job) => {
    expect(await sync(script, job)).toMatchObject({
      code: EXIT.remote,
      failed: "kitshn: the local tar failed (exit 2).",
    });
  });

  it("is no failure when a signal ended it after the command", async () => {
    expect(await sync(`${CLOSES} sleep 0.1; kill -TERM $$`)).toMatchObject({ code: 0, failed: undefined });
  });

  it.each([
    // The file and its header take the first two blocks, and the end marker comes after them.
    ["between two files", 'tar "$@" | head -c 1024; kill -KILL $$'],
    ["after one of the two blocks of the end marker", 'tar "$@" | head -c 1536; kill -KILL $$'],
  ])(
    "fails the call when a signal ended it %s, because a machine unpacks a part without a word",
    async (_, script) => {
      expect(await sync(script)).toMatchObject({
        code: EXIT.remote,
        failed: "kitshn: the local tar failed (exit 137).",
      });
    },
  );

  it("holds the call no longer when this computer has none", async () => {
    vi.stubEnv("PATH", dir);
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const set = vi.spyOn(globalThis, "setTimeout");
    const machine = fakeMachine(echoJob(0));
    const code = await cli(["run", "box", "--sync", "--", "ls"], (call) => machine.grant(call), machine);
    expect([code, lines.at(-1)]).toEqual([
      EXIT.remote,
      expect.stringContaining("kitshn run --sync needs tar on this machine."),
    ]);
    const at = set.mock.calls.findIndex(([, ms]) => ms === 5000);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(clear).toHaveBeenCalledWith(set.mock.results[at]!.value);
    vi.restoreAllMocks();
  });

  it("gets some seconds to end, and no more", { timeout: 15_000 }, async () => {
    const { code, ms, failed } = await sync(`${CLOSES} exec sleep 12`);
    expect([code, failed]).toEqual([0, undefined]);
    expect(ms).toBeGreaterThan(4500);
    expect(ms).toBeLessThan(9000);
  });

  it("is stopped at once when the command failed", async () => {
    const { code, ms } = await sync(`${CLOSES} exec sleep 4`, echoJob(7));
    expect(code).toBe(7);
    expect(ms).toBeLessThan(3000);
  });
});
