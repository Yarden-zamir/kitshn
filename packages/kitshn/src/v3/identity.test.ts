import { identityClient } from "./identity.ts";
import { opClient } from "./client.ts";
import { readThrough, type VaultCache } from "./vault-cache.ts";
import { expect, it } from "vitest";
import { runCli, type CliIo } from "./cli.ts";
import type { LoginTokens } from "./login.ts";
import type { RequestView } from "@kitshn/core/client";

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
const pending = () =>
  Response.json({ ok: false, askId: "req", identityRequest: true, code: "ab12cd34" }, { status: 202 });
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
      calls.push({ path: url.pathname, headers, body: JSON.parse(String(init.body)) });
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

it("negotiates HTTPS login without transferring a passkey and pins the verified Member", async () => {
  const f = fixture(
    () => Response.json(identity),
    () => Response.json({ ok: true, data: { viewer: { memberId: person.member } } }),
  );
  f.save(null);
  expect(await f.run(["login", "--passkey"])).toBe(0);
  expect(f.calls.map((c) => c.path)).toEqual(["/api/identity/capabilities", "/op/state.read"]);
  expect(f.calls[0]?.body).toEqual({ version: 1 });
  expect(f.calls[0]?.headers.has("Kitshn-Login")).toBe(false);
  expect(f.calls[1]?.headers.get("Kitshn-Login")).toBe(identity.handle);
  expect(f.saved()).toEqual(tokens);
  expect([...f.err, ...f.out].join()).not.toContain(identity.handle);
});
it("allows only an unpinned 404 to choose legacy login", async () => {
  const f = fixture(
    () => new Response(null, { status: 404 }),
    () => Response.json({ ok: true, data: { viewer: { memberId: "member" } } }),
  );
  f.save(null);
  expect(await f.run(["login"])).toBe(0);
  expect(f.saved()?.identity).toBeUndefined();
  expect(f.calls[1]?.headers.has("Kitshn-Login")).toBe(false);
});
it.each([401, 403, 404, 503])("never downgrades a supported login on HTTP %i", async (status) => {
  const f = fixture(() => new Response("private", { status }));
  expect(await f.run(["login", "--passkey"])).toBe(1);
  expect(f.calls).toHaveLength(1);
  expect(f.saved()).toEqual(tokens);
  expect(f.err.join()).not.toContain("private");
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
    expect(JSON.stringify(call.body)).not.toContain("ab12cd34");
  }
  expect(f.err.join()).toContain("ab12cd34");
  expect(f.err.join()).toContain(origin + "/ask/req?request=1");
  expect(f.out.join()).not.toContain("ab12cd34");
  expect(f.out.join()).toContain("done");
});
it.each(["denied", "cancelled", "expired", "stale", "consumed"] as const)("stops on %s", async (state) => {
  const f = fixture(pending, () => inbox({ state }));
  expect(await f.run(op)).toBe(1);
  expect(f.calls).toHaveLength(2);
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
it("refuses a ready view with unanswered rows", async () => {
  const f = fixture(pending, () => inbox({ state: "ready", rows: [verification] }));
  expect(await f.run(op)).toBe(1);
  expect(f.calls).toHaveLength(2);
});
it("stops when the initiating session has no matching code", async () => {
  const f = fixture(
    () => Response.json({ ok: false, identityRequest: true, askId: "req" }, { status: 202 }),
    () => inbox({ rows: [verification] }),
  );
  expect(await f.run(op)).toBe(1);
  expect(f.calls).toHaveLength(2);
});
