import { identityClient } from "./identity.ts";
import { opClient } from "./client.ts";
import { readThrough, type VaultCache } from "./vault-cache.ts";
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "./cli.ts";
import type { LoginTokens } from "./login.ts";
import { refusalSentence, refusalText, type Refusal, type RequestView } from "@kitshn/core/client";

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
    save: (value: LoginTokens | null) => {
      saved = value;
    },
    saved: () => saved,
  };
}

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
    const ops = opClient(origin, client.credentials, fetcher, {}, client.wait, client.renew);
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
    const ops = opClient(origin, client.credentials, fetcher, {}, client.wait, client.renew);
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
it("retries only the ready parent with the identical command and login", async () => {
  const f = fixture(
    pending,
    () => inbox({ rows: [verification] }),
    () => inbox({ state: "ready" }),
    done,
  );
  expect(await f.run(op)).toBe(0);
  expect(f.calls.map((c) => c.path)).toEqual([
    "/op/room.rename",
    "/api/identity/inbox",
    "/api/identity/inbox",
    "/op/room.rename",
  ]);
  const first = f.calls[0]!,
    retry = f.calls[3]!;
  expect(retry.body).toEqual(first.body);
  expect(retry.headers.get("x-kitshn-request-parent")).toBe("req");
  expect(first.headers.has("x-kitshn-request-parent")).toBe(false);
  expect(first.headers.get("Kitshn-Identity")).toBe("1");
  for (const [key, value] of first.headers) expect(retry.headers.get(key)).toBe(value);
  for (const call of f.calls) {
    expect(call.headers.get("Kitshn-Login")).toBe(identity.handle);
    expect(call.headers.get("cf-access-token")).toBe(kitshn);
  }
  expect(f.err.join()).toContain("Verify this request on a device where you are signed in.");
  expect(f.err.join()).toContain(origin + "/ask/req?request=1");
  expect(f.out.join()).toContain("done");
});
it.each(["denied", "cancelled", "expired", "stale", "consumed"] as const)("stops on %s", async (state) => {
  const f = fixture(pending, () => inbox({ state }));
  expect(await f.run(op)).toBe(1);
  expect(f.calls).toHaveLength(2);
});
it("waits for the verification of an operation that is no change of the map", async () => {
  const f = fixture(
    pending,
    () => inbox({ op: "jobs.list", rows: [verification] }),
    () => inbox({ op: "jobs.list", state: "ready" }),
    done,
  );
  expect(await f.run(["op", "jobs.list", '{"cardId":"app"}'])).toBe(0);
  expect(f.calls.map(({ path }) => path)).toEqual([
    "/op/jobs.list",
    "/api/identity/inbox",
    "/api/identity/inbox",
    "/op/jobs.list",
  ]);
  expect(f.calls[3]!.headers.get("x-kitshn-request-parent")).toBe("req");
  expect(f.err.join("\n")).toContain("Verify this request on a device where you are signed in.");
});
it("says before the wait that a command gets no input", async () => {
  const f = fixture(
    () =>
      Response.json({ ok: false, askId: "req", identityRequest: true, withoutInput: true }, { status: 202 }),
    () => inbox({ op: "exec.run" }),
    () => inbox({ op: "exec.run", state: "ready" }),
    done,
  );
  expect(
    await f.run(["op", "exec.run", '{"cardId":"app","argv":["tee"],"stdin":true,"stdinByDefault":"drop"}']),
  ).toBe(0);
  // Somebody can share more with its caller meanwhile, so the call itself says it now.
  expect(f.calls.at(-1)!.body).toEqual({ cardId: "app", argv: ["tee"], stdin: false });
  expect(f.err.join("\n")).toContain("This command gets no input. Stop here and add --stdin or --stdin-file");
});
it("does not wait for a call that its last approval starts", async () => {
  const f = fixture(() =>
    Response.json({ ok: false, askId: "req", identityRequest: true, startsItself: true }, { status: 202 }),
  );
  expect(await f.run(["op", "exec.run", '{"cardId":"app","argv":["ls"],"detach":true}'])).toBe(3);
  expect(f.calls).toHaveLength(1);
  expect(f.err.join("\n")).toContain("It starts by itself after the last approval. Do not send it again.");
});
it("waits for the hour that opens the logs, Jobs and status, and then reads", async () => {
  const f = fixture(pending, () => inbox({ op: "card.look", state: "ready" }), done);
  expect(await f.run(["op", "jobs.list", '{"cardId":"app"}'])).toBe(0);
  const other = fixture(pending, () => inbox({ op: "card.look", state: "ready" }), done);
  expect(await other.run(["op", "room.rename", '{"roomId":"room","name":"x"}'])).not.toBe(0);
});

it("waits for an Action, whose request names the Action itself", async () => {
  const f = fixture(pending, () => inbox({ op: "action.migrate", state: "ready" }), done);
  expect(await f.run(["op", "action.run", '{"cardId":"app","action":"migrate"}'])).toBe(0);
  expect(f.calls.map(({ path }) => path)).toEqual([
    "/op/action.run",
    "/api/identity/inbox",
    "/op/action.run",
  ]);
});
it.each(["token", "handle", "account", "installation", "caller", "operation"])(
  "stops before spending on a changed %s",
  async (change) => {
    const f = fixture(pending, () => {
      if (change === "token") f.save({ ...tokens, kitshn: kitshn + "x" });
      if (change === "handle") f.save({ ...tokens, identity: { ...identity, handle: "b".repeat(43) } });
      if (change === "account")
        return Response.json({
          person: { ...person, member: "other" },
          requests: [{ ...view, state: "ready" }],
        });
      return inbox({
        state: "ready",
        ...(change === "caller"
          ? { caller: "other" }
          : change === "operation"
            ? { op: "other" }
            : change === "installation"
              ? { installation: "other" }
              : {}),
      });
    });
    expect(await f.run(op)).toBe(1);
    expect(f.calls).toHaveLength(2);
  },
);
it("never repeats a lost exact retry or treats a recovered link as approval", async () => {
  const f = fixture(
    pending,
    () => inbox({ state: "ready" }),
    () => {
      throw new Error("lost");
    },
    () => Response.json({ ok: true, data: { outcome: "ask", askId: "req", op: "room.rename" } }),
  );
  expect(await f.run(op)).toBe(1);
  expect(f.calls.map((c) => c.path)).toEqual([
    "/op/room.rename",
    "/api/identity/inbox",
    "/op/room.rename",
    "/op/command.status",
  ]);
});
it("does not loop when another request arrives on retry", async () => {
  const f = fixture(pending, () => inbox({ state: "ready" }), pending);
  expect(await f.run(op)).toBe(1);
  expect(f.calls).toHaveLength(3);
});
it("keeps the request ID and unknown outcome when the daily limit blocks a receipt or answer", async () => {
  const limited = () =>
    Response.json({}, { status: 503, headers: { "x-kitshn-plan-reset": "2027-01-01T00:00:00.000Z" } });
  const f = fixture(limited, limited, inbox, () => Response.json({ requirements: [] }), limited);
  const client = identityClient(origin, f.io.login!, f.io.fetch!, f.io);
  await expect(client.commitSharing("wire.set", "req", {})).rejects.toThrow(
    /daily free-plan limit.*Sharing outcome unconfirmed.*sharing-status req/,
  );
  expect(await f.run(["requests", "answer", "req", "row", "approve"])).toBe(1);
  expect(f.err[0]).toMatch(/daily free-plan limit.*Answer unconfirmed.*requests read req/);
  expect(f.calls.map((c) => c.path.split("/").at(-1))).toEqual([
    "commit",
    "status",
    "inbox",
    "requirements",
    "respond",
  ]);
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
  expect(await f.run(["requests", "answer", "req", "row", action, "--json"])).toBe(0);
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
  expect(await f.run(["requests", "answer", "req", "row", "approve"])).toBe(1);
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

function clientFor(io: CliIo) {
  const client = identityClient(origin, io.login!, io.fetch!, io);
  return opClient(origin, client.credentials, io.fetch, {}, client.wait);
}

it("does not send a ready retry after a local cancellation", async () => {
  const stop = new AbortController();
  const f = fixture(pending, () => {
    stop.abort();
    return inbox({ state: "ready" });
  });
  await expect(
    clientFor(f.io).call("room.rename", {}, { requestWait: { signal: stop.signal } }),
  ).rejects.toThrow();
  expect(f.calls).toHaveLength(2);
});
it("drops a vault copy when review begins and never caches the protected result", async () => {
  let dropped = false,
    kept = false;
  const cache: VaultCache = {
    drop: async () => {
      dropped = true;
    },
    keep: async () => {
      kept = true;
    },
    lookup: async () => null,
    entries: async () => ({}),
  };
  const f = fixture(
    pending,
    () => {
      expect(dropped).toBe(true);
      return inbox({ state: "ready", op: "secrets.inject" });
    },
    () => Response.json({ ok: true, data: { values: { key: "value" }, offlineCacheTtlMs: 3600 } }),
  );
  await readThrough(clientFor(f.io), cache, { id: "id", title: "test" }, null, Date.now());
  expect(dropped).toBe(true);
  expect(kept).toBe(false);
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
  expect(await f.run(["requests", "answer", "req", view.rows[0]!.id, "approve"])).toBe(1);
  expect(f.err.join()).toContain(refusalSentence(refusal));
  expect(f.err.join()).not.toContain("unconfirmed");
});
it("refuses a ready view with unanswered rows", async () => {
  const f = fixture(pending, () => inbox({ state: "ready", rows: [verification] }));
  expect(await f.run(op)).toBe(1);
  expect(f.calls).toHaveLength(2);
});
it("returns a service approval link without a login or personal wait", async () => {
  for (const extra of [{}, { continuation: "private" }, { askId: "../bad" }]) {
    const f = fixture(() =>
      Response.json({ ok: false, identityRequest: true, askId: "req", ...extra }, { status: 202 }),
    );
    const code = await runCli(op, { ...f.io, env: { ...f.io.env, KITSHN_TOKEN: "service:secret" } });
    expect(code).toBe(Object.keys(extra).length ? 1 : 3);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.headers.has("Kitshn-Login")).toBe(false);
    expect(f.calls[0]!.headers.has("Kitshn-Identity")).toBe(false);
    expect(f.err.join(" ")).not.toMatch(/private|verify|--passkey/i);
    if (code === 3) expect(f.err.join(" ")).toMatch(/kitshn asks wait req\b.*\/ask\/req\?request=1/s);
  }
});

function sharingFixture() {
  const f = fixture();
  const paths: string[] = [];
  const commits: unknown[] = [];
  let wires: Record<string, unknown>[] = [];
  let receipt = "stale";
  const mode = {
    viewer: person.member as string,
    revision: "v1",
    interrupted: false,
    effect: "Grant use",
    lose: false,
    pending: false,
    wrong: false,
    hidden: false,
    replace: false,
    stale: false,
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
            reviewKey: "key",
            revisionProof: "proof",
            effects: [mode.effect],
          });
        case "commit": {
          commits.push(body);
          if (mode.stale) return Response.json({ state: "stale" });
          if (mode.pending && receipt !== "pending") {
            receipt = "pending";
            return Response.json({ state: receipt, parent: "req" });
          }
          const wire = body.proposal.wires[0];
          wires = wire.delete ? [] : [wire];
          receipt = "committed";
          if (mode.lose) throw Error("lost");
          return Response.json({ state: receipt });
        }
        case "inbox":
          if (mode.interrupted) throw new Error("interrupted");
          return inbox({ op: "wire.set", state: "ready" });
        case "status":
          return Response.json({ state: receipt, ...(receipt === "pending" ? { parent: "req" } : {}) });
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
    expect(review).not.toHaveProperty("revisionProof");
    return [...args, "--confirm", review.confirm];
  }
  return { ...f, paths, commits, mode, io, run, preview, grant };
}

it("requires explicit consent and verifies personal grants and revocations without legacy previews", async () => {
  const f = sharingFixture();
  expect(await f.run(f.grant)).toBe(1);
  const grant = await f.preview();
  expect(f.commits).toHaveLength(0);
  expect(await f.run(grant), f.err.join(" ")).toBe(0);
  const { requestId } = JSON.parse(f.out.at(-1)!);
  expect(f.commits[0]).toMatchObject({
    proposal: { viewer: person.member, requestId, wires: [{ id: requestId, who: "sam", requirements: [] }] },
  });
  f.mode.effect = "Remove use";
  const revoke = await f.preview(["revoke", requestId]);
  expect(await f.run(revoke), f.err.join(" ")).toBe(0);
  expect(f.commits[1]).toMatchObject({ proposal: { wires: [{ id: requestId, delete: true }] } });
  expect(f.paths.filter((p) => p === "state.access")).toHaveLength(2);
});

it("stops before commit on changed effects, revision, viewer, proposal or login", async () => {
  for (const change of [
    { effect: "Other" },
    { revision: "v2" },
    { viewer: "wrong" },
    { wrong: true },
    { replace: true },
  ]) {
    const f = sharingFixture();
    const grant = await f.preview();
    Object.assign(f.mode, change);
    expect(await f.run(grant)).toBe(1);
    expect(f.commits).toHaveLength(0);
  }
});
it("recovers a lost reply by receipt and reads the receipt independently", async () => {
  const f = sharingFixture();
  f.mode.lose = true;
  expect(await f.run(await f.preview())).toBe(0);
  const { requestId } = JSON.parse(f.out.at(-1)!);
  expect(await runCli(["requests", "sharing-status", requestId, "--json"], f.io)).toBe(0);
  expect(JSON.parse(f.out.at(-1)!)).toEqual({ requestId, state: "committed" });
  expect(f.paths.filter((p) => p === "status")).toHaveLength(2);
  expect(f.commits).toHaveLength(1);
});
it.each([false, true])(
  "consumes the reviewed parent once even with a lost final reply (%s)",
  async (lose) => {
    const f = sharingFixture();
    Object.assign(f.mode, { pending: true, lose });
    expect(await f.run(await f.preview()), f.err.join(" ")).toBe(0);
    expect(f.paths.slice(f.paths.indexOf("commit"))).toEqual([
      "commit",
      "inbox",
      "status",
      "commit",
      ...(lose ? ["status"] : []),
      "snapshot",
      "state.access",
    ]);
    expect(f.commits).toHaveLength(2);
    expect(f.commits[1]).toEqual(f.commits[0]);
  },
);
it("distinguishes stale reviews from committed changes hidden on readback", async () => {
  for (const change of [{ stale: true }, { hidden: true }]) {
    const f = sharingFixture();
    Object.assign(f.mode, change);
    expect(await f.run(await f.preview())).toBe(1);
    expect(f.commits).toHaveLength(1);
    expect(f.err.join(" ")).toContain(change.stale ? "stale" : "Could not verify");
  }
});

it("keeps explicit passkey grants narrow and refuses an edit that would lose the method", async () => {
  const f = sharingFixture();
  const grant = await f.preview([...f.grant, "--require-passkey", "--approver", "sam"]);
  expect(await f.run(grant)).toBe(0);
  const { requestId } = JSON.parse(f.out.at(-1)!);
  expect(f.commits[0]).toMatchObject({
    proposal: {
      wires: [
        {
          requirements: [
            { kind: "approval", memberId: "sam", self: true },
            { kind: "verification", methods: ["access-passkey"], maxAgeMs: null },
          ],
        },
      ],
    },
  });
  expect(await f.run(["edit", requestId, "--level", "view", "--preview"])).toBe(1);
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

it("resumes an already reserved sharing review after an unrelated revision changes", async () => {
  const f = sharingFixture();
  const args = await f.preview();
  Object.assign(f.mode, { pending: true, interrupted: true });
  expect(await f.run(args)).toBe(1);
  expect(f.commits).toHaveLength(1);
  Object.assign(f.mode, { revision: "v2", interrupted: false });
  expect(await f.run(args)).toBe(0);
  expect(f.commits).toHaveLength(2);
  expect(f.commits[1]).toEqual(f.commits[0]);
  expect(f.paths).toContain("status");
});

for (const [name, args, data] of [
  ["jobs.list", ["jobs", "app", "--json"], { jobs: [] }],
  ["compose.logs", ["logs", "app", "--plugin", "compose"], { text: "line" }],
  ["compose.stats", ["stats", "app", "--kind", "compose", "--json"], { cardId: "app" }],
] as const) {
  const answer = () => Response.json({ ok: true, data });
  it("a login waits for a look inside, then goes on with " + name, async () => {
    const f = fixture(pending, () => inbox({ op: "card.look", state: "ready" }), answer);
    expect(await f.run([...args]), f.err.join(" ")).toBe(0);
    expect(f.calls.map(({ path }) => path)).toEqual(["/op/" + name, "/api/identity/inbox", "/op/" + name]);
    expect(f.calls.at(-1)!.headers.get("x-kitshn-request-parent")).toBe("req");
  });
  it("an agent waits for a look inside, then goes on with " + name, async () => {
    const approved = () =>
      Response.json({
        ok: true,
        data: {
          askId: "req",
          op: "card.look",
          job: null,
          used: false,
          state: "approved",
          answer: { duration: "once" },
          expiresAt,
          nextAction: { kind: "retryExact" },
        },
      });
    const f = fixture(pending, approved, approved, answer);
    const code = await runCli([...args], { ...f.io, env: { ...f.io.env, KITSHN_TOKEN: "service:secret" } });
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
const agent = { KITSHN_SERVER: origin, KITSHN_TOKEN: "service:secret" };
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
    const f = fixture(pending, lookDenied, lookDenied);
    const code = await runCli(args, { ...f.io, env: agent });
    expect(code).toBe(1);
    expect(f.out).toEqual([]);
    expect(f.calls).toHaveLength(3);
    expect(f.err.join(" ")).toMatch(/denied/i);
  });
it("jobs logs --follow stops on a denial, even if the Job succeeded", async () => {
  const f = fixture(pending, lookDenied, lookDenied, jobFinished, () =>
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
    paths: ["/op/jobs.output", "/op/ask.read", "/op/ask.read"],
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
it("logs of a service that may not read the recipe go by the kind that its Card shows", async () => {
  const refused = () =>
    Response.json({ ok: false, error: { code: "not-found", message: "No stored recipe." } }, { status: 404 });
  const app = { id: "app", name: "App", look: "service", roomId: "garden" };
  const state = () => Response.json({ ok: true, data: { cards: [app], rooms: [], places: [] } });
  const f = fixture(refused, state, state, () => Response.json({ ok: true, data: { lines: ["ready"] } }));
  await runCli(["logs", "app"], { ...f.io, env: agent, cwd: "/no-recipe-here" });
  expect(f.calls.map(({ path }) => path)).toEqual([
    "/op/deploy.recipe_read",
    "/op/state.read",
    "/op/state.read",
    "/op/service.logs",
  ]);
});
it("an agent goes on with its approvals, and never asks everybody again by itself", async () => {
  const approved = () =>
    Response.json({
      ok: true,
      data: {
        askId: "req",
        op: "card.look",
        job: null,
        used: false,
        state: "approved",
        expiresAt,
        answer: { duration: "once" },
        nextAction: { kind: "retryExact" },
      },
    });
  const gone = () =>
    Response.json(
      { ok: false, error: { code: "approval", message: "Another window used this." } },
      { status: 403 },
    );
  const f = fixture(pending, approved, approved, gone);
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
