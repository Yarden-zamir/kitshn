import { identityClient } from "./identity.ts";
import { opClient } from "./client.ts";
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "./cli.ts";
import type { LoginTokens } from "./login.ts";
import {
  CHANGED_SINCE_READ,
  refusalSentence,
  refusalText,
  type Refusal,
  type RequestView,
} from "@kitshn/core/client";

function jsonBody(body: RequestInit["body"]) {
  if (typeof body !== "string") throw Error("Expected JSON text");
  return JSON.parse(body);
}
const origin = "https://kit.example.com";
const person = {
  kind: "person",
  origin,
  installation: "installation",
  member: "member",
  email: "me@example.com",
} as const;
const expiresAt = Date.now() + 600_000;
const identity = { handle: "a".repeat(43), expiresAt, person };
const kitshn = "h." + Buffer.from(JSON.stringify({ exp: expiresAt / 1000 })).toString("base64url") + ".s";
const tokens = { identity, kitshn, passkey: null, sessions: null };
const view: RequestView = {
  id: "req",
  caller: "member",
  installation: "installation",
  op: "room.rename",
  target: "card",
  text: "review",
  effects: ["effect"],
  expiresAt,
  state: "pending",
  originDevice: "CLI",
  rows: [
    {
      id: "row",
      label: "Allow",
      kind: "approval",
      answered: false,
      validUntil: null,
      actions: ["approve", "deny"],
      nonce: "private-nonce",
    },
  ],
};
const pending = () => Response.json({ ok: false, askId: "req", identityRequest: true }, { status: 202 });
const verification = { ...view.rows[0]!, kind: "verification" as const, actions: ["verify" as const] };
const inbox = (changes: Partial<RequestView> = {}) =>
  Response.json({
    person,
    requests: [
      {
        ...view,
        ...(changes.state === "ready"
          ? { rows: [{ ...verification, answered: true, actions: [], nonce: null }] }
          : {}),
        ...changes,
      },
    ],
  });
/** What `ask.read` says of the request (`STATUS` of operation-requests.ts). */
const asked = (state: RequestView["state"], op = "room.rename", changes: object = {}) => {
  const closed = { denied: "denied", cancelled: "denied", expired: "expired", stale: "expired" };
  const next = {
    pending: { kind: "wait", onApproval: "returnToClient" },
    ready: { kind: "retryExact" },
    consumed: { kind: "verify", reason: "consumed" },
    stale: { kind: "resubmit", reason: "changed" },
  };
  return Response.json({
    ok: true,
    data: {
      askId: "req",
      op,
      state: state === "pending" ? state : state in closed ? closed[state as "denied"] : "approved",
      approverName: "Robin",
      text: "rename the Room",
      job: null,
      used: state === "consumed",
      answer: state === "ready" || state === "consumed" ? { duration: "once" } : null,
      expiresAt,
      nextAction: next[state as "ready"] ?? { kind: "stop", reason: state },
      ...changes,
    },
  });
};
const done = () => Response.json({ ok: true, data: { result: "done" } });
const op = ["op", "room.rename", '{"roomId":"r1","name":"Games"}', "--intent", "reviewed"];

function fixture(...replies: (() => Response)[]) {
  const calls: { path: string; headers: Headers; body: unknown }[] = [];
  const err: string[] = [],
    out: string[] = [];
  let saved: LoginTokens | null = tokens;
  const io: CliIo = {
    cwd: ".",
    env: { KITSHN_SERVER: origin },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    write: () => {},
    sleep: async () => {},
    accessLogin: async () => kitshn,
    login: {
      read: async () => saved,
      write: async (_, value) => {
        saved = value;
        return "memory";
      },
    },
    fetch: async (url, init) => {
      expect(url.origin).toBe(origin);
      expect(url.search).toBe("");
      expect(init.redirect).toBe("error");
      const headers = new Headers(init.headers);
      calls.push({ path: url.pathname, headers, body: jsonBody(init.body) });
      const reply = replies.shift();
      if (!reply) throw new Error("Unexpected request");
      return reply();
    },
  };
  return {
    io,
    err,
    out,
    calls,
    run: (args: string[]) => runCli(args, io),
    /** The command waits for its approval. */
    wait: (args: readonly string[], env = {}) =>
      runCli([...args, "--wait-for-approval", "60"], { ...io, env: { ...io.env, ...env } }),
    save: (value: LoginTokens | null) => {
      saved = value;
    },
    saved: () => saved,
  };
}

it("prints no script in the list of requests", async () => {
  const text = "run a script of 2 lines with /bin/sh on box:\nTOKEN=hunter2↵\nls↵\n";
  const f = fixture(() => Response.json({ person, requests: [{ ...view, op: "exec.run", text }] }));
  await f.run(["requests"]);
  expect(f.out.join("\n")).toContain("run a script");
  expect(f.out.join("\n")).not.toContain("hunter2");
});

it("names the same server on expiry without replaying the operation", async () => {
  const f = fixture();
  f.save({ ...tokens, identity: { ...identity, expiresAt: 1 } });
  expect(await f.run(op)).toBe(1);
  expect(f.err[0]?.split("\n")[0]).toContain("kitshn login --server " + origin);
  expect(f.calls).toEqual([]);
});

it("reads an Ask with the login that the same person renewed, and never with that of another", async () => {
  const asked = (state: string) => () => Response.json({ ok: true, data: { askId: "a1", state, next: "" } });
  for (const other of [false, true]) {
    const f = fixture(asked("pending"), asked("approved"));
    const handle = "b".repeat(43);
    const renewed = { ...identity, handle, person: other ? { ...person, member: "other" } : person };
    const io = { ...f.io, sleep: async () => f.save({ ...tokens, identity: renewed }) };
    expect(await runCli(["asks", "wait", "a1"], io)).toBe(other ? 3 : 0);
    expect(f.calls.map((call) => call.headers.get("kitshn-login"))).toEqual(
      other ? [identity.handle] : [identity.handle, handle],
    );
  }
});

it("negotiates HTTPS login without transferring a passkey and pins the verified Member", async () => {
  const f = fixture(
    () => Response.json(identity),
    () => Response.json({ ok: true, data: { viewer: { memberId: person.member } } }),
  );
  f.save(null);
  expect(await f.run(["login"])).toBe(0);
  expect(f.calls.map((c) => c.path)).toEqual(["/api/identity/capabilities", "/op/state.read"]);
  expect(f.calls[0]?.body).toEqual({ version: 1, device: expect.stringMatching(/^kitshn on ./) });
  expect(f.calls[0]?.headers.has("Kitshn-Login")).toBe(false);
  expect(f.calls[1]?.headers.get("Kitshn-Login")).toBe(identity.handle);
  expect(f.saved()).toEqual(tokens);
  expect([...f.err, ...f.out].join()).not.toContain(identity.handle);
});
it.each([404, 405])("allows an unpinned legacy asset response on HTTP %i", async (status) => {
  const f = fixture(
    () => new Response(null, { status }),
    () => Response.json({ ok: true, data: { viewer: { memberId: "member" } } }),
  );
  f.save(null);
  expect(await f.run(["login"])).toBe(0);
  expect(f.saved()?.identity).toBeUndefined();
  expect(f.calls[1]?.headers.has("Kitshn-Login")).toBe(false);
});
it.each([401, 403, 404, 405, 503])("never downgrades a supported login on HTTP %i", async (status) => {
  const f = fixture(() => new Response("private", { status }));
  expect(await f.run(["login", "--passkey"])).toBe(1);
  expect(f.calls).toHaveLength(1);
  expect(f.saved()).toEqual(tokens);
  expect(f.err.join()).not.toContain("private");
});
it("signs in the ordinary way once kitshn says that combined approvals are off", async () => {
  const off = () => new Response(null, { status: 404, headers: { "Kitshn-Identity": "off" } });
  const f = fixture(off, off, () => Response.json({ ok: true, data: { viewer: { memberId: "member" } } }));
  expect(await f.run(["requests"])).toBe(1);
  expect(f.err.join()).toContain("Combined approvals are off on this kitshn. Run kitshn login once more.");
  expect(f.saved()).toEqual(tokens);
  expect(await f.run(["login"])).toBe(0);
  expect(f.saved()?.identity).toBeUndefined();
  expect(f.calls[2]?.headers.has("Kitshn-Login")).toBe(false);
  // Another login changes nothing about that, so nobody is sent there again.
  const later = fixture(off);
  later.save(f.saved()!);
  expect(await later.run(["requests"])).toBe(1);
  expect(later.err).toEqual([
    "kitshn: Combined approvals are off on this kitshn, so there are no requests to answer here. Run kitshn asks to see what waits for you.",
  ]);
});
describe("a login from before combined approvals", () => {
  const before = { ...tokens, identity: undefined } as unknown as LoginTokens;
  const refusedAs = (headers: Record<string, string>) => () =>
    Response.json({ ok: false, error: { code: "refused", message: "No." } }, { status: 403, headers });
  const old = refusedAs({ "Kitshn-Identity": "on" });
  const login = () => Response.json(identity);
  const capabilities = "/api/identity/capabilities";
  const path = "/op/room.rename";
  const says = "kitshn renewed your login.";

  it.each([
    ["is refused", old],
    ["asks for approvals", pending],
  ])("gets a login of kitshn by itself when a call %s, and sends it once more", async (_, first) => {
    const f = fixture(first, login, done);
    f.save(before);
    expect(await f.run(op)).toBe(0);
    expect(f.calls.map((call) => call.path)).toEqual([path, capabilities, path]);
    const [one, asked, two] = f.calls;
    expect(asked!.headers.get("cf-access-token")).toBe(kitshn);
    expect(two!.headers.get("Kitshn-Login")).toBe(identity.handle);
    expect(two!.body).toEqual(one!.body);
    expect(two!.headers.get("x-kitshn-request")).toBe(one!.headers.get("x-kitshn-request"));
    expect(f.saved()).toEqual(tokens);
    expect(f.err).toEqual([says]);
    expect(f.out.join()).not.toContain(says);
  });

  it("says nothing with --json", async () => {
    const f = fixture(login, inbox);
    f.save(before);
    expect(await f.run(["requests", "--json"])).toBe(0);
    expect(f.err).toEqual([]);
    expect(f.saved()).toEqual(tokens);
  });

  it("never sends a call a third time", async () => {
    const f = fixture(old, login, old);
    f.save(before);
    expect(await f.run(op)).toBe(1);
    expect(f.calls).toHaveLength(3);
  });

  it.each([
    ["another refusal", refusedAs({})],
    ["a refusal while they are off", refusedAs({ "Kitshn-Identity": "off" })],
    [
      "an error with an unknown end",
      () => new Response("bad", { status: 502, headers: { "Kitshn-Identity": "on" } }),
    ],
  ])("stays as it is after %s", async (_, reply) => {
    const f = fixture(reply, reply);
    f.save(before);
    expect(await f.run(op)).toBe(1);
    expect(f.calls.map((call) => call.path)).not.toContain(capabilities);
    expect(f.saved()).toEqual(before);
  });

  it("renews once for two calls at the same time, and both go on", async () => {
    const calls: string[] = [];
    let saved: LoginTokens = before;
    let writes = 0;
    const says: string[] = [];
    const store = {
      read: async () => saved,
      write: async (_: string, next: LoginTokens) => ((saved = next), writes++, "memory"),
    };
    const reached = Promise.withResolvers<void>();
    const fetcher = async (url: URL, init: RequestInit) => {
      const handle = new Headers(init.headers).get("Kitshn-Login");
      calls.push(url.pathname + (handle ? " again" : ""));
      if (url.pathname === capabilities) return login();
      if (handle) return done();
      // Both meet the old login, and the second refusal comes when the new login is there already.
      const first = calls.filter((path) => !path.endsWith("again") && path !== capabilities).length === 1;
      if (!first) await reached.promise;
      return old();
    };
    const io = { err: (text: string) => says.push(text) } as unknown as CliIo;
    const client = identityClient(origin, store, fetcher, io);
    const ops = opClient(origin, client.credentials, fetcher, {}, client.renew);
    const one = ops.call("room.rename", { name: "One" });
    const two = ops.call("room.rename", { name: "Two" });
    expect(await one).toMatchObject({ ok: true });
    reached.resolve();
    expect(await two).toMatchObject({ ok: true });
    const three = [ops.call("room.rename", { name: "Three" }), ops.call("room.rename", { name: "Four" })];
    for (const answer of await Promise.all(three)) expect(answer).toMatchObject({ ok: true });
    expect(calls.filter((path) => path === capabilities)).toHaveLength(1);
    expect(calls.filter((path) => path === "/op/room.rename")).toHaveLength(2);
    expect([writes, says]).toEqual([1, ["kitshn renewed your login."]]);
  });

  it("both calls wait for a renewal that still runs", async () => {
    let saved: LoginTokens = before;
    const store = {
      read: async () => saved,
      write: async (_: string, next: LoginTokens) => ((saved = next), "m"),
    };
    const gate = Promise.withResolvers<void>();
    let logins = 0;
    const fetcher = async (url: URL, init: RequestInit) => {
      if (url.pathname === capabilities) {
        logins++;
        await gate.promise;
        return login();
      }
      return new Headers(init.headers).has("Kitshn-Login") ? done() : old();
    };
    const client = identityClient(origin, store, fetcher, { err: () => {} } as unknown as CliIo);
    const ops = opClient(origin, client.credentials, fetcher, {}, client.renew);
    const both = [ops.call("room.rename", { name: "One" }), ops.call("room.rename", { name: "Two" })];
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.resolve();
    for (const answer of await Promise.all(both)) expect(answer).toMatchObject({ ok: true });
    expect(logins).toBe(1);
  });

  it("asks for kitshn login where the old one no longer counts", async () => {
    const f = fixture(old, refusedAs({}));
    f.save(before);
    expect(await f.run(op)).toBe(1);
    expect(f.err.join()).toContain("Your login is from before combined approvals. Run kitshn login.");
    expect(f.calls).toHaveLength(2);
    expect(f.saved()).toEqual(before);
  });

  it("uses the login that another command saved first", async () => {
    const other = { ...tokens, identity: { ...identity, handle: "c".repeat(43) } };
    const f = fixture(old, () => (f.save(other), login()), done);
    f.save(before);
    expect(await f.run(op)).toBe(0);
    expect(f.calls[2]!.headers.get("Kitshn-Login")).toBe(other.identity.handle);
    expect(f.saved()).toEqual(other);
  });

  it("stops when somebody else signs in here meanwhile", async () => {
    const f = fixture(old, () => (f.save({ ...tokens, kitshn: kitshn + "x" }), login()));
    f.save(before);
    expect(await f.run(op)).toBe(1);
    expect(f.calls).toHaveLength(2);
    expect(f.saved()?.kitshn).toBe(kitshn + "x");
  });
});
it("ends with the link and exit 3, and the same command goes on after the approval", async () => {
  const f = fixture(pending, done);
  expect(await f.run(op)).toBe(3);
  expect(f.calls).toHaveLength(1);
  expect(f.err[0]).toContain(`Approve it here: ${origin}/ask/req?request=1`);
  expect(f.err.at(-1)).toBe("Waits for approval. Nothing ran yet.");
  expect(await f.run(op)).toBe(0);
  expect(f.calls[1]!.body).toEqual(f.calls[0]!.body);
});
it("waits, then sends the identical command once under the same login", async () => {
  const f = fixture(
    pending,
    () => asked("pending"),
    () => asked("ready"),
    done,
  );
  expect(await f.wait(op)).toBe(0);
  expect(f.calls.map((c) => c.path)).toEqual([
    "/op/room.rename",
    "/op/ask.read",
    "/op/ask.read",
    "/op/room.rename",
  ]);
  const first = f.calls[0]!,
    retry = f.calls[3]!;
  expect(retry.body).toEqual(first.body);
  // It uses the approvals that are there, and never asks everybody again.
  expect(retry.headers.get("x-kitshn-repeat")).toBe("1");
  expect(first.headers.has("x-kitshn-repeat")).toBe(false);
  expect(first.headers.get("Kitshn-Identity")).toBe("1");
  for (const [key, value] of first.headers)
    if (key !== "x-kitshn-request-id") expect(retry.headers.get(key)).toBe(value);
  for (const call of f.calls) {
    expect(call.headers.get("Kitshn-Login")).toBe(identity.handle);
    expect(call.headers.get("cf-access-token")).toBe(kitshn);
  }
  expect(f.err[0]).toContain(origin + "/ask/req?request=1");
  expect(f.err[1]).toContain("Waiting for Robin to approve: rename the Room");
  expect(f.out.join()).toContain("done");
});
it.each(["denied", "cancelled", "expired", "consumed"] as const)("stops on %s", async (state) => {
  const f = fixture(pending, () => asked(state));
  expect(await f.wait(op)).toBe(1);
  expect(f.calls).toHaveLength(2);
});
it("says before the wait that a command gets no input", async () => {
  const f = fixture(
    () =>
      Response.json({ ok: false, askId: "req", identityRequest: true, withoutInput: true }, { status: 202 }),
    () => asked("pending", "exec.run"),
    () => asked("ready", "exec.run"),
    done,
  );
  expect(
    await f.wait(["op", "exec.run", '{"cardId":"app","argv":["tee"],"stdin":true,"stdinByDefault":"drop"}']),
  ).toBe(0);
  // Somebody can share more with its caller meanwhile, so the call itself says it now.
  expect(f.calls.at(-1)!.body).toEqual({ cardId: "app", argv: ["tee"], stdin: false });
  expect(f.err.join("\n")).toContain("This command gets no input. Stop here and add --stdin or --stdin-file");
});
it("never sends a call again that its last approval starts, and names its Job", async () => {
  const starts = () =>
    Response.json({ ok: false, askId: "req", identityRequest: true, startsItself: true }, { status: 202 });
  const detached = ["op", "exec.run", '{"cardId":"app","argv":["ls"],"detach":true}'];
  const f = fixture(starts);
  expect(await f.run(detached)).toBe(3);
  expect(f.calls).toHaveLength(1);
  expect(f.err.join("\n")).toContain("It starts by itself after the last approval. Do not send it again.");
  const nextAction = { kind: "followJob", cardId: "app", jobId: "j1" };
  const waits = fixture(
    starts,
    () => asked("pending", "exec.run"),
    () => asked("consumed", "exec.run", { job: "j1", nextAction }),
  );
  expect(await waits.wait(detached)).toBe(0);
  expect(JSON.parse(waits.out[0]!)).toEqual({ kind: "started", jobId: "j1" });
  expect(waits.calls.map(({ path }) => path)).toEqual(["/op/exec.run", "/op/ask.read", "/op/ask.read"]);
});
it("waits for the hour that opens the logs, Jobs and status, and then reads", async () => {
  const f = fixture(pending, () => asked("ready", "card.look"), done);
  expect(await f.wait(["op", "jobs.list", '{"cardId":"app"}'])).toBe(0);
  const other = fixture(pending, () => asked("ready", "card.look"), done);
  expect(await other.wait(["op", "room.rename", '{"roomId":"room","name":"x"}'])).toBe(1);
  expect(other.calls).toHaveLength(2);
});
it.each(["token", "handle", "account", "operation", "request"])(
  "stops before spending on a changed %s",
  async (change) => {
    const f = fixture(pending, () => {
      if (change === "token") f.save({ ...tokens, kitshn: kitshn + "x" });
      if (change === "handle") f.save({ ...tokens, identity: { ...identity, handle: "b".repeat(43) } });
      if (change === "account")
        f.save({ ...tokens, identity: { ...identity, person: { ...person, member: "other" } } });
      return asked(
        "ready",
        change === "operation" ? "other" : undefined,
        change === "request" ? { askId: "other" } : {},
      );
    });
    expect(await f.wait(op)).toBe(1);
    expect(f.calls).toHaveLength(2);
  },
);
it("never repeats a lost exact retry or treats a recovered link as approval", async () => {
  const f = fixture(
    pending,
    () => asked("ready"),
    () => {
      throw new Error("lost");
    },
    () => Response.json({ ok: true, data: { outcome: "ask", askId: "req", op: "room.rename" } }),
  );
  expect(await f.wait(op)).toBe(1);
  expect(f.calls.map((c) => c.path)).toEqual([
    "/op/room.rename",
    "/op/ask.read",
    "/op/room.rename",
    "/op/command.status",
  ]);
});
it("does not loop when another request arrives on retry", async () => {
  const f = fixture(pending, () => asked("ready"), pending);
  expect(await f.wait(op)).toBe(3);
  expect(f.calls).toHaveLength(3);
});
/** The command that approves this request as `requests read` showed it. */
async function approval(changes: Partial<RequestView> = {}) {
  const f = fixture(() => inbox(changes));
  await f.run(["requests", "read", "req", "--json"]);
  const { confirm } = JSON.parse(f.out[0]!).requests[0].rows[0];
  return ["requests", "answer", "req", "row", "approve", "--confirm", confirm];
}
it("keeps the request ID and unknown outcome when the daily limit blocks an answer", async () => {
  const limited = () =>
    Response.json({}, { status: 503, headers: { "x-kitshn-plan-reset": "2027-01-01T00:00:00.000Z" } });
  const f = fixture(inbox, () => Response.json({ requirements: [] }), limited);
  expect(await f.run(await approval())).toBe(1);
  expect(f.err[0]).toMatch(/daily free-plan limit.*Answer unconfirmed.*requests read req/);
  expect(f.calls.map((c) => c.path.split("/").at(-1))).toEqual(["inbox", "requirements", "respond"]);
});

it("shows reviewed effects without disclosing nonces, extra fields or credentials", async () => {
  const f = fixture(
    () => Response.json({ person, requests: [{ ...view, extra: "private" }], devices: ["private"] }),
    inbox,
  );
  expect(await f.run(["requests", "--json"])).toBe(0);
  expect(await f.run(["requests", "read", "req"])).toBe(0);
  expect(f.out.join()).toContain("effect");
  expect(f.out.join()).not.toContain("private");
  expect(f.calls[1]?.body).toEqual({ opened: "req" });
});
it("reads a request with all that its page shows", async () => {
  const read = async (changes: Partial<RequestView>) => {
    const f = fixture(() => inbox(changes));
    expect(await f.run(["requests", "read", "req"])).toBe(0);
    return f.out.join("\n");
  };
  const script = "echo hello\nmake deploy\n";
  const command = await read({
    op: "exec.run",
    names: { caller: "Kim", target: "box" },
    text: "run a script of 2 lines with /bin/sh on box:\necho hello↵\nmake deploy↵",
    intent: "The site is old.",
    effects: ["Runs on the machine itself"],
    command: {
      argv: ["/bin/sh", script],
      script: { at: 1, name: "job.sh" },
      facts: [{ label: "Folder", value: "/srv/photos" }],
      variables: ["LEVEL"],
      input: "typed",
    },
  });
  for (const line of [
    "  The script, 2 lines:\n    | echo hello↵\n    | make deploy",
    "  How the script starts:\n    | /bin/sh job.sh",
    "  Where and with what:\n    Folder · /srv/photos",
    "  Why, in the words of Kim:\n    | The site is old.",
    "Kim set LEVEL. You do not see its value, and it can change what the command does.",
    "Kim can type anything into it while it runs, and you do not see it.",
    "  Runs on the machine itself",
  ])
    expect(command).toContain(line);

  const service = await read({
    op: "service.apply",
    text: "service.apply control on card:status",
    effects: ["It runs directly on box, not in a container."],
    command: {
      argv: ["sh", "-c", "serve --all"],
      service: true,
      facts: [{ label: "Port", value: "8080" }],
      variables: [],
      input: "none",
    },
  });
  expect(service).toContain('  The command:\n    | sh -c "serve --all"\n  How it runs:\n    Port · 8080');

  const app = { host: "assistant.example.com", by: "Dana", you: false, ends: true };
  expect(await read({ app })).toContain("A connected app asks, on assistant.example.com, connected by Dana.");
  expect(await read({ app: { ...app, host: null, you: true } })).toContain(
    "A connected app asks, on this computer, connected by you.",
  );

  const deploy = await read({
    op: "deploy.start",
    text: "deploy the app",
    effects: ["Deletes the old one", "Uses 1 key"],
    decision: {
      headline: "Deploy shop",
      lines: [
        { text: "Uses 1 key", kind: "change" },
        { text: "Deletes the old one", kind: "final" },
      ],
      things: [
        { kind: "files", name: "Files", short: "3 new", group: "now" },
        {
          kind: "hook",
          name: "nightly",
          short: "Each night",
          group: "runs",
          news: "new",
          command: "make all",
        },
      ],
      shared: { on: "box", code: "abc123" },
      undo: { lost: "The old one is gone." },
      access: { ms: 3_600_000 },
    },
  });
  for (const line of [
    "  Deploy shop\n  deploy the app",
    "  New code from commit abc123",
    "  What changes:\n    Files (files): 3 new",
    "  Runs by itself on box, and nobody is asked again:\n    nightly (hook) [new]: Each night\n      | make all",
    // What nobody can take back comes first.
    "  Deletes the old one\n  Uses 1 key\n  Cannot be undone: The old one is gone.\n  Access for 60 minutes.",
  ])
    expect(deploy).toContain(line);
});
const script = {
  op: "exec.run",
  text: "run a script on box:\nmake deploy↵",
  command: {
    argv: ["/bin/sh", "make deploy\n"],
    script: { at: 1, name: "job.sh" },
    facts: [],
    variables: [],
    input: "none",
  },
} as const;
it("approves only what it printed as a whole", async () => {
  const listed = fixture(() => inbox(script));
  expect(await listed.run(["requests"])).toBe(0);
  expect(listed.out.join("\n")).toContain("Read all of it: kitshn requests read req");
  expect(listed.out.join("\n")).not.toContain("--confirm");
  const json = fixture(() => inbox(script));
  expect(await json.run(["requests", "--json"])).toBe(0);
  expect(json.out.join()).not.toContain("confirm");

  // Without the value it shows the request instead, with the command that approves exactly this.
  const f = fixture(() => inbox(script));
  expect(await f.run(["requests", "answer", "req", "row", "approve"])).toBe(1);
  expect(f.out.join("\n")).toContain("    | make deploy");
  const command = (await approval(script)).join(" ");
  expect(f.out).toContain(`  To approve all of this as Allow: kitshn ${command}`);
  expect(f.err.join()).toContain("Nothing approved yet.");
  expect(f.calls).toHaveLength(1);

  // Somebody else read it, or the same person before they signed in anew.
  const colleague = fixture(() => inbox(script));
  colleague.save({ ...tokens, identity: { ...identity, handle: "b".repeat(43) } });
  expect(await colleague.run(await approval(script))).toBe(1);
  expect(colleague.err.join()).toContain("The --confirm value is of another login");
  expect(colleague.calls).toHaveLength(1);

  // The script is another one now.
  const other = fixture(() =>
    inbox({ ...script, command: { ...script.command, argv: ["/bin/sh", "make clean\n"] } }),
  );
  expect(await other.run(await approval(script))).toBe(1);
  expect(other.err.join()).toContain("the request changed since");
  expect(other.calls).toHaveLength(1);
});
it.each<[string, Partial<RequestView>, string]>([
  [
    "a command that never starts",
    { state: "consumed", ran: "refused", why: "box is offline." },
    "Everybody approved, but it could not start. box is offline.",
  ],
  ["an error", { state: "consumed", ran: "badly" }, "It ran and ended with an error."],
  [
    "a Pause",
    { state: "stale", endedByPause: true },
    "It ended with a Pause, so nothing happened. It can be asked again.",
  ],
  [
    "a code that is open",
    { op: "machine.join", state: "consumed", code: "open" },
    "Everybody approved. No computer has used the code yet.",
  ],
  [
    "somebody who took it back",
    { state: "cancelled", takenBackBy: "Robin" },
    "Robin took it back, so nothing happened.",
  ],
])("says how a request ended: %s", async (_what, changes, text) => {
  const f = fixture(() => Response.json({ person, requests: [{ ...view, ...changes }] }));
  expect(await f.run(["requests", "read", "req"])).toBe(0);
  expect(f.out).toContain("  " + text);
  expect(f.out.join("\n")).not.toMatch(/did not start yet|To approve/);
});
it("says that another approver left out the shares, and then no access", async () => {
  const f = fixture(() =>
    inbox({
      op: "deploy.ensure_card",
      decision: {
        headline: "Make shop",
        lines: [{ text: "Crew gets control", kind: "change" }],
        undo: "history",
        access: "forever",
      },
      rows: [
        {
          ...view.rows[0]!,
          id: "ann",
          label: "Ann",
          answered: true,
          actions: [],
          nonce: null,
          without: "shares",
        },
        view.rows[0]!,
      ],
    }),
  );
  expect(await f.run(["requests", "read", "req"])).toBe(0);
  expect(f.out.join("\n")).toContain(
    "Ann approved this once: one deploy goes live and no share comes from it",
  );
  expect(f.out.join("\n")).not.toContain("Access forever");
});
it("keeps text of the caller apart from the words of kitshn", async () => {
  const f = fixture(() =>
    inbox({
      intent: "Please.\nSecond line.\u001b[2K",
      command: { argv: ["echo", "a\nAccess forever."], facts: [], variables: [], input: "none" },
    }),
  );
  expect(await f.run(["requests", "read", "req"])).toBe(0);
  const lines = f.out.join("\n").split("\n");
  expect(lines).toContain("    | Second line.?[2K");
  expect(lines).toContain('    | Access forever."');
  expect(lines.filter((line) => /^ *(Second line|Access forever)/.test(line))).toEqual([]);
});
it.each([
  ["a part", { newPart: "x" }],
  [
    "a kind of line",
    { decision: { headline: null, lines: [{ text: "x", kind: "costs" }], undo: "history", access: "none" } },
  ],
  ["a part of a command", { command: { argv: ["ls"], facts: [], variables: [], input: "none", as: "root" } }],
  ["an input of a command", { command: { argv: ["ls"], facts: [], variables: [], input: "camera" } }],
])("says when it does not know %s of a request, and approves nothing then", async (_what, part) => {
  const newer = () => Response.json({ person, requests: [{ ...view, ...part }] });
  const f = fixture(
    newer,
    newer,
    newer,
    () => Response.json({ requirements: [] }),
    () => Response.json({ accepted: true }),
  );
  expect(await f.run(["requests", "read", "req"])).toBe(0);
  expect(f.out.join("\n")).toContain("This version of kitshn does not know every part of this request.");
  expect(await f.run(["requests", "answer", "req", "row", "approve"])).toBe(1);
  expect(f.err.join("\n")).toContain("Read it in your browser at https://kit.example.com/ask/req?request=1");
  expect(f.calls).toHaveLength(2);
  // Nobody needs to know all of it to say no.
  expect(await f.run(["requests", "answer", "req", "row", "deny"])).toBe(0);
  expect(f.calls.at(-1)?.path).toBe("/api/identity/respond");
});
it("lists every request, also one with parts that only a newer kitshn knows", async () => {
  const newer = {
    ...view,
    id: "newer",
    effects: ["Costs 3 credits"],
    decision: {
      headline: null,
      lines: [{ text: "Costs 3 credits", kind: "costs" }],
      undo: { within: 60 },
      access: "sometimes",
    },
  };
  const f = fixture(() => Response.json({ person, requests: [newer, view] }));
  expect(await f.run(["requests"])).toBe(0);
  expect(f.out.join("\n")).toContain("Costs 3 credits");
  expect(f.out.filter((text) => text.includes("  pending  "))).toHaveLength(2);
});
it.each(["approve", "deny"])("submits only an eligible %s against the fresh nonce", async (action) => {
  const f = fixture(
    inbox,
    () => Response.json({ requirements: [] }),
    () => Response.json({ accepted: true, result: "private" }),
  );
  const answer = action === "approve" ? await approval() : ["requests", "answer", "req", "row", action];
  expect(await f.run([...answer, "--json"])).toBe(0);
  expect(f.calls[2]?.path).toBe("/api/identity/respond");
  expect(f.calls[2]?.body).toEqual({
    response: { requestId: "req", rowId: "row", nonce: "private-nonce", action },
  });
  expect(f.out).toEqual(['{"accepted":true}']);
});
it("refuses an unavailable action and never borrows service credentials", async () => {
  const f = fixture(() => inbox({ rows: [] }));
  expect(await f.run(["requests", "answer", "req", "row", "approve"])).toBe(1);
  expect(await runCli(["requests"], { ...f.io, env: { ...f.io.env, KITSHN_TOKEN: "service:secret" } })).toBe(
    1,
  );
  expect(f.calls).toHaveLength(1);
});
it("rotates an unexpired login only through authenticated refresh", async () => {
  const f = fixture(
    () => Response.json({ person, expiresAt }),
    () => Response.json({ ok: true, data: { viewer: { memberId: person.member } } }),
  );
  f.save({ ...tokens, kitshn: kitshn + "old" });
  expect(await f.run(["login"])).toBe(0);
  expect(f.calls[0]?.path).toBe("/api/identity/refresh");
  expect(f.calls[0]?.headers.get("Kitshn-Login")).toBe(identity.handle);
  expect(f.saved()).toEqual(tokens);
});
it("signs in anew when the saved login ended before its time, and only as the same person", async () => {
  const ended = () =>
    Response.json({ error: { reason: "signed-out", message: "Your login ended." } }, { status: 403 });
  const handle = "n".repeat(43);
  const f = fixture(
    ended,
    () => Response.json({ person, expiresAt, handle }),
    () => Response.json({ ok: true, data: { viewer: { memberId: person.member } } }),
  );
  f.save({ ...tokens, kitshn: kitshn + "old" });
  expect(await f.run(["login"]), f.err.join()).toBe(0);
  expect(f.calls.slice(0, 2).map(({ path }) => path)).toEqual([
    "/api/identity/refresh",
    "/api/identity/capabilities",
  ]);
  expect(f.calls[1]?.headers.has("Kitshn-Login")).toBe(false);
  expect(f.saved()).toEqual({ ...tokens, identity: { ...identity, handle } });
  const other = fixture(ended, () =>
    Response.json({ person: { ...person, member: "other" }, expiresAt, handle }),
  );
  const previous = { ...tokens, kitshn: kitshn + "old" };
  other.save(previous);
  expect(await other.run(["login"])).toBe(1);
  expect(other.saved()).toEqual(previous);
});
it("refuses another Member on refresh without replacing the login", async () => {
  const f = fixture(() => Response.json({ person: { ...person, member: "other" }, expiresAt }));
  const previous = { ...tokens, kitshn: kitshn + "old" };
  f.save(previous);
  expect(await f.run(["login"])).toBe(1);
  expect(f.saved()).toEqual(previous);
  expect(f.calls).toHaveLength(1);
});
it("leaves approval step-up to the independently signed-in browser", async () => {
  const f = fixture(inbox, () => Response.json({ requirements: [{ id: "proof" }] }));
  expect(await f.run(await approval())).toBe(1);
  expect(f.calls).toHaveLength(2);
  expect(f.err.join()).toContain(origin + "/ask/req?request=1");
});
it("does not resend an answer after a lost reply", async () => {
  const f = fixture(
    inbox,
    () => Response.json({ requirements: [] }),
    () => {
      throw new Error("lost");
    },
  );
  expect(await f.run(["requests", "answer", "req", "row", "deny"])).toBe(1);
  expect(f.calls).toHaveLength(3);
  expect(f.out).toEqual([]);
});

it("does not send identity credentials to a non-operation path", async () => {
  const f = fixture();
  expect(await f.run(["op", "../api/identity/logout"])).toBe(1);
  expect(f.calls).toHaveLength(0);
});
it.each<Refusal>([
  { reason: "request-closed", state: "denied" },
  { reason: "own-request", approver: "Owners" },
  { reason: "approver-lacks-level" },
])("prints the sentence of the map when kitshn refuses an answer: $reason", async (refusal) => {
  const f = fixture(
    () => inbox(),
    () => Response.json({ requirements: [] }),
    () => Response.json({ error: { code: "refused", ...refusalText(refusal, String) } }, { status: 409 }),
  );
  expect(await f.run(await approval())).toBe(1);
  expect(f.err.join()).toContain(refusalSentence(refusal));
  expect(f.err.join()).not.toContain("unconfirmed");
});
it("returns a service approval link without a login or personal wait", async () => {
  for (const extra of [{}, { error: "private" }, { askId: "../bad" }]) {
    const f = fixture(() =>
      Response.json({ ok: false, identityRequest: true, askId: "req", ...extra }, { status: 202 }),
    );
    const code = await runCli(op, { ...f.io, env: { ...f.io.env, KITSHN_TOKEN: "service:secret" } });
    expect(code).toBe(Object.keys(extra).length ? 1 : 3);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.headers.has("Kitshn-Login")).toBe(false);
    expect(f.calls[0]!.headers.has("Kitshn-Identity")).toBe(false);
    expect(f.err.join(" ")).not.toMatch(/private|verify|--passkey/i);
    if (code === 3) expect(f.err.join(" ")).toMatch(/\/ask\/req\?request=1/);
  }
});

function sharingFixture() {
  const f = fixture();
  const paths: string[] = [];
  const commits: unknown[] = [];
  let wires: Record<string, unknown>[] = [];
  let receipt = "none";
  const mode = {
    viewer: person.member as string,
    revision: "v1",
    effect: "Grant use",
    lose: false,
    pending: false,
    wrong: false,
    hidden: false,
    replace: false,
    /** What the review says now. */
    key: "a".repeat(64),
    /** The last approval made the share. */
    made: false,
    proof: "",
  };
  const io: CliIo = {
    ...f.io,
    fetch: async (url, init) => {
      const path = url.pathname.split("/").at(-1)!;
      paths.push(path);
      const headers = new Headers(init.headers);
      if (path === "version") {
        expect(headers.has("Kitshn-Login")).toBe(false);
        return new Response(null, {
          headers: { "x-kitshn-passive-state": "1", "x-kitshn-passive-ops": "state.access" },
        });
      }
      expect(headers.get("Kitshn-Login")).toBe(identity.handle);
      const body = jsonBody(init.body);
      const ok = (data: unknown) => Response.json({ ok: true, data });
      switch (path) {
        case "state.read":
          return ok({
            viewer: { memberId: person.member },
            cards: [{ id: "book", name: "Book", wires }],
            members: [{ id: "sam", name: "Sam" }],
          });
        case "snapshot":
          return Response.json({ revision: mode.revision, viewer: mode.viewer, wires, extendedWrites: true });
        case "review":
          if (mode.replace) f.save({ ...tokens, identity: { ...identity, handle: "z".repeat(43) } });
          return Response.json({
            proposal: mode.wrong ? { ...body, viewer: "other" } : body,
            reviewKey: mode.key,
            effects: [mode.effect],
            ...(mode.proof && { revisionProof: mode.proof }),
          });
        case "wire.set":
        case "wire.delete": {
          commits.push({ ...body, op: path, requestId: headers.get("x-kitshn-request-id") });
          if (body.reviewedWire.review.reviewKey !== mode.key)
            return Response.json(
              { ok: false, error: { code: "invalid", message: CHANGED_SINCE_READ } },
              { status: 400 },
            );
          if (mode.pending && receipt === "none") {
            receipt = "pending";
            return Response.json({ ok: false, askId: "req", identityRequest: true }, { status: 202 });
          }
          wires = path === "wire.delete" ? [] : [{ ...body.input, id: "made" }];
          receipt = "confirmed";
          if (mode.lose) throw Error("lost");
          return ok({ wireId: "made", changeId: "1" });
        }
        case "command.status":
          if (receipt === "none")
            return Response.json(
              { ok: false, error: { code: "not-found", message: "None." } },
              { status: 404 },
            );
          return ok(
            receipt === "confirmed"
              ? { id: "x", op: "wire.set", acceptedAt: 1, outcome: receipt, result: { wireId: "made" } }
              : { op: "wire.set", outcome: "ask", askId: "req" },
          );
        case "ask.read":
          return ok({ askId: "req", nextAction: { kind: mode.made ? "done" : "wait" } });
        case "state.access":
          expect(body).toEqual({ _passive: true, cardId: "book" });
          return ok({
            kind: "card",
            cardId: "book",
            caller: person.member,
            partial: mode.hidden,
            name: "Book",
            wires: mode.hidden ? [] : wires,
            grants: [],
            inheritedWires: [],
            site: null,
          });
        default:
          throw Error(path);
      }
    },
  };
  const grant = ["grant", "book", "sam", "--level", "use", "--permanent"];
  const run = (args: string[]) => runCli(["access", ...args, "--json"], io);
  async function preview(args = grant) {
    expect(await run([...args, "--preview"]), f.err.join(" ")).toBe(0);
    const review = JSON.parse(f.out.at(-1)!);
    expect(review).toMatchObject({ kind: "review", effects: [mode.effect] });
    return [...args, "--confirm", review.confirm];
  }
  const forget = () => void (receipt = "none");
  return { ...f, commits, mode, io, run, preview, grant, forget, wires: () => wires };
}

it("requires explicit consent and verifies personal grants and revocations without legacy previews", async () => {
  const f = sharingFixture();
  expect(await f.run(f.grant)).toBe(1);
  const grant = await f.preview();
  expect(f.commits).toHaveLength(0);
  expect(await f.run(grant), f.err.join(" ")).toBe(0);
  const { requestId } = JSON.parse(f.out.at(-1)!);
  // The ordinary call, with the review that the person read and the ID that they saw.
  expect(f.commits[0]).toMatchObject({
    op: "wire.set",
    requestId,
    input: { wireId: null, who: "sam", requirements: [] },
    reviewedWire: {
      viewerId: person.member,
      review: { reviewKey: "a".repeat(64), proposal: { requestId, wires: [{ id: requestId }] } },
    },
  });
  // The same command again reads that, and sends nothing.
  expect(await f.run(grant), f.err.join(" ")).toBe(0);
  expect(JSON.parse(f.out.at(-1)!)).toMatchObject({ kind: "committed", requestId });
  expect(f.commits).toHaveLength(1);
  f.forget();
  f.mode.effect = "Remove use";
  const revoke = await f.preview(["revoke", "made"]);
  expect(await f.run(revoke), f.err.join(" ")).toBe(0);
  expect(f.commits[1]).toMatchObject({ op: "wire.delete", input: { wireId: "made" } });
});
it("changes nothing after another review, another login or a wrong answer", async () => {
  for (const [change, sent] of [
    [{ key: "b".repeat(64) }, 1],
    [{ viewer: "wrong" }, 0],
  ] as const) {
    const f = sharingFixture();
    const grant = await f.preview();
    Object.assign(f.mode, change);
    expect(await f.run(grant)).toBe(1);
    expect(f.commits).toHaveLength(sent);
    if (sent) expect(f.err.join(" ")).toContain("Access changed meanwhile, and nothing was sent.");
    expect(f.wires()).toEqual([]);
  }
  const f = sharingFixture();
  f.mode.wrong = true;
  expect(await f.run([...f.grant, "--preview"])).toBe(1);
  // A confirmation names the review.
  expect(await f.run([...f.grant, "--confirm", crypto.randomUUID()])).toBe(2);
  expect(f.commits).toHaveLength(0);
});
it("takes a confirmation only for the command that it was printed for", async () => {
  const f = sharingFixture();
  const grant = await f.preview();
  const confirm = grant.slice(-2);
  const others = [
    ["grant", "book", "bob", "--level", "use", "--permanent"],
    ["grant", "book", "sam", "--level", "control", "--permanent"],
    ["revoke", "made"],
  ];
  const refuses = async () => {
    const before = f.commits.length;
    for (const other of others) {
      expect(await f.run([...other, ...confirm]), other.join(" ")).toBe(1);
      expect(f.err.at(-1)).toContain("This --confirm is of another command");
    }
    expect(f.commits).toHaveLength(before);
  };
  await refuses();
  expect(await f.run(grant), f.err.join(" ")).toBe(0);
  // It is made, and nothing says that about another command.
  await refuses();
  expect(await f.run(grant), f.err.join(" ")).toBe(0);
});
it("prints the exact end to repeat, because a span means another time later", async () => {
  const f = sharingFixture();
  const out: string[] = [];
  const say = { ...f.io, out: (text: string) => void out.push(text) };
  const words = ["access", "grant", "book", "sam", "--level", "use"];
  expect(await runCli([...words, "--until", "1h", "--preview"], say)).toBe(0);
  const [, until, confirm] = /with --until (\S+) instead of --until "1h", and add --confirm (\S+)/.exec(
    out.join("\n"),
  )!;
  expect(await f.run([...words.slice(1), "--until", "2h", "--confirm", confirm!])).toBe(1);
  expect(f.commits).toHaveLength(0);
  expect(await f.run([...words.slice(1), "--until", until!, "--confirm", confirm!]), f.err.join(" ")).toBe(0);
});
it("says that kitshn is older than this command, before anything goes out", async () => {
  const f = sharingFixture();
  f.mode.proof = "from-3.0";
  expect(await f.run([...f.grant, "--preview"])).toBe(1);
  expect(f.err.join(" ")).toContain("This kitshn is older than your kitshn command. Nothing changed.");
  expect(f.commits).toHaveLength(0);
});
it("recovers a lost reply by the receipt of the command", async () => {
  const f = sharingFixture();
  f.mode.lose = true;
  expect(await f.run(await f.preview()), f.err.join(" ")).toBe(0);
  expect(f.commits).toHaveLength(1);
});
it("says when a change went through that the caller cannot see", async () => {
  const f = sharingFixture();
  f.mode.hidden = true;
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.commits).toHaveLength(1);
  expect(f.err.join(" ")).toContain("Could not verify");
});
it("reads what the last approval made with the same command, and sends nothing twice", async () => {
  const f = sharingFixture();
  const args = await f.preview();
  f.mode.pending = true;
  expect(await f.run(args)).toBe(3);
  expect(JSON.parse(f.out.at(-1)!)).toMatchObject({
    state: "waiting",
    askId: "req",
    askUrl: `${origin}/ask/req?request=1`,
  });
  // Another change of the map is no reason to read it again.
  Object.assign(f.mode, { revision: "v2", made: true });
  expect(await f.run(args), f.err.join(" ")).toBe(0);
  expect(JSON.parse(f.out.at(-1)!)).toMatchObject({ kind: "committed" });
  expect(f.commits).toHaveLength(1);
});
it("keeps explicit passkey grants narrow and refuses an edit that would lose the method", async () => {
  const f = sharingFixture();
  const grant = await f.preview([...f.grant, "--require-passkey", "--approver", "sam"]);
  expect(await f.run(grant), f.err.join(" ")).toBe(0);
  expect(f.commits[0]).toMatchObject({
    input: {
      requirements: [
        { kind: "approval", memberId: "sam", self: true },
        { kind: "verification", methods: ["access-passkey"], maxAgeMs: null },
      ],
    },
  });
  f.forget();
  expect(await f.run(["edit", "made", "--level", "view", "--preview"])).toBe(1);
  expect(f.commits).toHaveLength(1);
  expect(f.err.join(" ")).toContain("map");
});

it("never dispatches a login handle with service credentials", async () => {
  let sent = false;
  const client = opClient(
    origin,
    async () => ({
      "Kitshn-Login": identity.handle,
      "CF-Access-Client-Id": "service",
      "CF-Access-Client-Secret": "secret",
    }),
    async () => {
      sent = true;
      return done();
    },
  );
  await expect(client.call("room.rename", {})).rejects.toThrow(/combine/);
  expect(sent).toBe(false);
});

for (const [name, args, data] of [
  ["jobs.list", ["jobs", "app", "--json"], { jobs: [] }],
  ["compose.logs", ["logs", "app", "--plugin", "compose"], { text: "line" }],
  ["compose.stats", ["stats", "app", "--kind", "compose", "--json"], { cardId: "app" }],
] as const) {
  const answer = () => Response.json({ ok: true, data });
  it("a login waits for a look inside, then goes on with " + name, async () => {
    const f = fixture(pending, () => asked("ready", "card.look"), answer);
    expect(await f.wait(args), f.err.join(" ")).toBe(0);
    expect(f.calls.map(({ path }) => path)).toEqual(["/op/" + name, "/op/ask.read", "/op/" + name]);
  });
  it("an agent waits for a look inside, then goes on with " + name, async () => {
    const f = fixture(pending, () => asked("ready", "card.look"), answer);
    const code = await f.wait(args, { KITSHN_TOKEN: "service:secret" });
    expect(code, f.calls.map(({ path }) => path).join(" ")).toBe(0);
  });
  it("a login reads at once where nobody has to approve: " + name, async () => {
    const f = fixture(answer);
    expect(await f.run([...args]), f.err.join(" ")).toBe(0);
    expect(f.calls.map(({ path }) => path)).toEqual(["/op/" + name]);
  });
}

const lookDenied = () =>
  Response.json({
    ok: true,
    data: {
      askId: "req",
      op: "card.look",
      job: null,
      used: false,
      state: "denied",
      expiresAt,
      answer: null,
      nextAction: { kind: "stop" },
    },
  });
const agent = {
  KITSHN_SERVER: origin,
  KITSHN_TOKEN: "service:secret",
  // The whole shell of an agent waits, with no flag on any command.
  KITSHN_WAIT_FOR_APPROVAL: "60",
};
const jobFinished = () => Response.json({ ok: true, data: { state: "succeeded", exitCode: 0 } });
const jobPage = () =>
  Response.json({ ok: true, data: { out: "line", err: "", next: { out: 4, err: 0 }, done: true } });
const followArgs = ["jobs", "logs", "app", "j1", "--follow"];
for (const args of [
  ["jobs", "app", "--json"],
  ["logs", "app", "--plugin", "compose"],
  ["stats", "app", "--kind", "compose", "--json"],
])
  it("stops on a denied " + args[0], async () => {
    const f = fixture(pending, lookDenied);
    const code = await runCli(args, { ...f.io, env: agent });
    expect(code).toBe(1);
    expect(f.out).toEqual([]);
    expect(f.calls).toHaveLength(2);
    expect(f.err.join(" ")).toMatch(/denied/i);
  });
it("jobs logs --follow stops on a denial, even if the Job succeeded", async () => {
  const f = fixture(pending, lookDenied, jobFinished, () =>
    Response.json({ ok: false, error: { code: "refused", message: "Denied" } }, { status: 403 }),
  );
  const written: string[] = [];
  const code = await runCli(followArgs, {
    ...f.io,
    env: agent,
    write: (bytes) => {
      written.push(new TextDecoder().decode(bytes));
    },
  });
  expect({ paths: f.calls.map((c) => c.path), written, code }).toEqual({
    paths: ["/op/jobs.output", "/op/ask.read"],
    written: [],
    code: 255,
  });
});
it("jobs logs --follow limits its first read too, without an approval", async () => {
  const f = fixture(jobPage, jobFinished);
  const bounded: boolean[] = [];
  const code = await runCli(followArgs, {
    ...f.io,
    env: agent,
    fetch: async (url, init) => {
      bounded.push(!!init.signal);
      return f.io.fetch!(url, init);
    },
  });
  expect(code, f.err.join(" ")).toBe(0);
  expect(bounded).toEqual([true, true]);
});
it("logs of an app whose recipe may not be read go by the kind that its Card shows", async () => {
  const refused = () =>
    Response.json({ ok: false, error: { code: "not-found", message: "No stored recipe." } }, { status: 404 });
  const app = { id: "app", name: "App", look: "compose", roomId: "garden" };
  const state = () => Response.json({ ok: true, data: { cards: [app], rooms: [], places: [] } });
  const f = fixture(refused, state, state, () => Response.json({ ok: true, data: { lines: ["ready"] } }));
  await runCli(["logs", "app"], { ...f.io, env: agent, cwd: "/no-recipe-here" });
  expect(f.calls.map(({ path }) => path)).toEqual([
    "/op/deploy.recipe_read",
    "/op/state.read",
    "/op/state.read",
    "/op/compose.logs",
  ]);
});
it("an agent goes on with its approvals, and never asks everybody again by itself", async () => {
  const gone = () =>
    Response.json(
      { ok: false, error: { code: "approval", message: "Another window used this." } },
      { status: 403 },
    );
  const f = fixture(pending, () => asked("ready", "card.look"), gone);
  expect(await runCli(["jobs", "app", "--json"], { ...f.io, env: agent })).not.toBe(0);
  const sent = f.calls.filter(({ path }) => path === "/op/jobs.list");
  expect(sent.map(({ headers }) => headers.get("x-kitshn-repeat"))).toEqual([null, "1"]);
  expect(f.err.join(" ")).toContain("Another window used this.");
});

// Review of #1020: a kind of row that only a newer kitshn knows must not hide every other request.
it("lists every request, also one with a row that only a newer kitshn knows", async () => {
  const newer = {
    ...view,
    id: "newer",
    effects: ["Rents a car"],
    decision: {
      headline: null,
      lines: [{ text: "Rents a car", kind: "decides", of: 0, row: "Rents" }],
      things: [{ kind: "car", name: "Car", short: "Rents a car", group: "later" }],
      undo: "nothing",
      access: "none",
    },
  };
  const f = fixture(() => Response.json({ person, requests: [newer, view] }));
  expect(await f.run(["requests"])).toBe(0);
  expect(f.out.filter((text) => text.includes("  pending  "))).toHaveLength(2);
});
