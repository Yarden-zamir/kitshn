import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serviceVerifier } from "./access.mjs";

function fixture(t) {
  const root = mkdtempSync("/tmp/receiver-");
  const data = join(root, "data");
  const children = new Set();
  async function stop(child, signal = "SIGTERM") {
    const exited = once(child, "exit");
    child.kill(signal);
    await exited;
    children.delete(child);
  }
  t.after(async () => {
    for (const child of children) await stop(child);
    rmSync(root, { recursive: true, force: true });
  });
  async function start(slot = "a", managed = false) {
    const dir = join(root, slot);
    mkdirSync(dir, { recursive: true });
    const socket = join(dir, "default.sock");
    const child = spawn(process.execPath, ["receiver.mjs", ...(managed ? [] : ["--local"])], {
      cwd: import.meta.dirname,
      env: {
        KITSHN_DATA_DIR: data,
        KITSHN_SOCKET_DIR: dir,
        KITSHN_DEFAULT_SOCKET: socket,
        ...(managed ? { KITSHN_DEPLOYMENT: "app" } : {}),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.add(child);
    child.once("exit", () => children.delete(child));
    for await (const chunk of child.stdout) {
      if (chunk.toString().includes("Receiver ready")) return { socket, child };
    }
    throw new Error("Receiver exited before listening");
  }
  function rows() {
    const db = new DatabaseSync(join(data, "tasks.sqlite"), { readOnly: true });
    try {
      return db
        .prepare("SELECT * FROM tasks")
        .all()
        .map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }
  return { start, stop, rows, root };
}

const envelope = (hook, payload, principalId = "ana", cardId = "board") => ({
  actor: { principalId, name: "Ana", kind: "identity", sets: ["crew"] },
  cardId,
  hook,
  at: new Date().toISOString(),
  payload,
});

function post(socketPath, path, body, id) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method: "POST",
        agent: false,
        headers: { "content-type": "application/json", ...(id ? { "X-Kitshn-Delivery-Id": id } : {}) },
      },
      async (res) => {
        let data = "";
        for await (const chunk of res) data += chunk;
        resolve([res.statusCode, JSON.parse(data)]);
      },
    );
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

test("calculate validates a bounded list and accepts zero", async (t) => {
  const { socket } = await fixture(t).start();
  const calculate = (quantities) => post(socket, "/calculate", envelope("calculate", { quantities }));
  assert.deepEqual(await calculate([0, 2, 5]), [200, { total: 7 }]);
  assert.deepEqual(await calculate(Array(50).fill(1000)), [200, { total: 50000 }]);
  for (const q of [[], Array(51).fill(1), ["1"], [null], [0.5], [-1], [1001], null]) {
    assert.equal((await calculate(q))[0], 400);
  }
  assert.equal((await post(socket, "/calculate", "{"))[0], 400);
  assert.equal((await post(socket, "/calculate", { quantities: [1] }))[0], 400);
  assert.equal((await post(socket, "/calculate", "x".repeat(17000)))[0], 413);
});

test("invalid tasks have no effect and anonymous callers cannot read back", async (t) => {
  const f = fixture(t);
  const { socket } = await f.start();
  const id = randomUUID();
  const task = { title: "T", reference: randomUUID() };
  for (const invalid of [
    { title: "" },
    { title: " " },
    { title: "a".repeat(201) },
    { title: 1 },
    { reference: "predictable" },
    { principalId: "bob" },
  ]) {
    assert.equal((await post(socket, "/tasks", envelope("tasks", { ...task, ...invalid }), id))[0], 400);
  }
  for (const bad of [undefined, "bad", [id, id]]) {
    assert.equal((await post(socket, "/tasks", envelope("tasks", task), bad))[0], 400);
  }
  assert.equal((await post(socket, "/tasks", envelope("tasks", task, null), id))[0], 403);
  assert.equal(
    (await post(socket, "/status", envelope("status", { reference: task.reference }, null)))[0],
    403,
  );
  assert.equal((await post(socket, "/status", envelope("status", {})))[0], 400);
  assert.equal((await post(socket, "/tasks/list", {}))[0], 404);
  assert.deepEqual(f.rows(), []);
});

test("two slots race on one delivery, then refuse changed payload, scope and ID", async (t) => {
  const f = fixture(t);
  const a = await f.start();
  const b = await f.start("b");
  const id = randomUUID();
  const task = { title: "Review", reference: randomUUID() };
  const send = (socket, payload = task, actor, site, delivery = id) =>
    post(socket, "/tasks", envelope("tasks", payload, actor, site), delivery);
  const replies = await Promise.all(Array.from({ length: 24 }, (_, i) => send(i % 2 ? a.socket : b.socket)));
  for (const answer of replies) assert.deepEqual(answer, [200, { recorded: true }]);
  for (const args of [
    [{ ...task, title: "Changed" }],
    [{ ...task, reference: randomUUID() }],
    [task, "bob"],
    [task, "ana", "other"],
    [task, "ana", "board", randomUUID()],
  ]) {
    assert.equal((await send(a.socket, ...args))[0], 409);
  }
  assert.deepEqual(f.rows(), [{ delivery: id, site: "board", principal: "ana", ...task }]);
});

test("lose the committed reply, kill and restart, replay and check only this caller's reference", async (t) => {
  const f = fixture(t);
  const first = await f.start();
  const id = randomUUID();
  const reference = randomUUID();
  const body = envelope("tasks", { title: "One", reference });
  const proxy = createServer((req, res) => {
    const upstream = request(
      { socketPath: first.socket, path: req.url, method: "POST", headers: req.headers },
      (answer) => {
        assert.equal(answer.statusCode, 200);
        answer.resume();
        res.destroy();
      },
    );
    req.pipe(upstream);
  });
  proxy.listen(join(f.root, "drop.sock"));
  await once(proxy, "listening");
  t.after(() => proxy.close());
  await assert.rejects(post(proxy.address(), "/tasks", body, id), { code: "ECONNRESET" });
  await f.stop(first.child, "SIGKILL");
  assert.deepEqual(f.rows(), [{ delivery: id, site: "board", principal: "ana", ...body.payload }]);
  const { socket } = await f.start();
  const status = (principal, site, ref = reference) =>
    post(socket, "/status", envelope("status", { reference: ref }, principal, site));
  assert.deepEqual(await status(), [200, { recorded: true }]);
  assert.deepEqual(await post(socket, "/tasks", body, id), [200, { recorded: true }]);
  for (const args of [["bob"], ["ana", "other"], ["ana", "board", randomUUID()]]) {
    assert.deepEqual(await status(...args), [200, { recorded: false }]);
  }
  assert.equal(f.rows().length, 1);
});

test("managed receiver waits for service metadata even with a plausible actor", async (t) => {
  const f = fixture(t);
  const { socket } = await f.start("a", true);
  assert.equal(
    (
      await post(socket, "/tasks", envelope("tasks", { title: "T", reference: randomUUID() }), randomUUID())
    )[0],
    503,
  );
  assert.deepEqual(f.rows(), []);
});

test("only a signed, current Access assertion for this hook client and audience passes", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = {
    KITSHN_ACCESS_TEAM_DOMAIN: "team.invalid",
    KITSHN_ACCESS_AUDIENCES: "one,two",
    RECEIVER_HOOK_CLIENT_ID: "hook",
  };
  const check = serviceVerifier(env, async (url) => {
    assert.equal(url, "https://team.invalid/cdn-cgi/access/certs");
    return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test" }] });
  });
  const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  function token(overrides = {}) {
    const claims = {
      iss: "https://team.invalid",
      aud: ["two"],
      exp: Date.now() / 1000 + 60,
      common_name: "hook",
      ...overrides,
    };
    const input = encode({ alg: "RS256", kid: "test" }) + "." + encode(claims);
    return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  }
  assert.equal(await check(token()), 200);
  for (const bad of [
    undefined,
    "a.b.c",
    token() + "x",
    ...[
      { iss: "other" },
      { aud: ["other"] },
      { exp: 0 },
      { nbf: Date.now() },
      { common_name: "other" },
      { email: "ana@example.invalid" },
    ].map(token),
  ]) {
    assert.equal(await check(bad), 403);
  }
});
