import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serviceVerifier } from "./access.mjs";

const env = process.env;
const socket = env.KITSHN_DEFAULT_SOCKET ?? join(env.KITSHN_SOCKET_DIR, "default.sock");
const local = process.argv.includes("--local");
if (local && env.KITSHN_DEPLOYMENT) throw new Error("Local mode requires an isolated process.");
const authenticate = serviceVerifier(env);
mkdirSync(env.KITSHN_DATA_DIR, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(env.KITSHN_DATA_DIR, "tasks.sqlite"));
db.exec(`
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS tasks (
    delivery TEXT PRIMARY KEY,
    site TEXT NOT NULL,
    principal TEXT NOT NULL,
    reference TEXT NOT NULL,
    title TEXT NOT NULL,
    UNIQUE(site, principal, reference)
  ) STRICT;
`);
// The row is both the effect and its receipt. There is no external job to start.
const insert = db.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
const lookup = db.prepare("SELECT delivery, title FROM tasks WHERE site=? AND principal=? AND reference=?");

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const text = (s) => typeof s === "string" && s.isWellFormed() && s.trim().length > 0 && !s.includes("\0");
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function handle(path, delivery, body, reply) {
  const { actor, cardId, hook, at, payload } = body ?? {};
  if (
    !object(actor) ||
    !text(cardId) ||
    !text(hook) ||
    !object(payload) ||
    typeof at !== "string" ||
    !Number.isFinite(Date.parse(at)) ||
    new Date(at).toISOString() !== at
  )
    return reply(400);

  if (path === "/calculate") {
    const q = payload.quantities;
    if (
      Object.keys(payload).length !== 1 ||
      !Array.isArray(q) ||
      q.length < 1 ||
      q.length > 50 ||
      !q.every((n) => Number.isInteger(n) && n >= 0 && n <= 1000)
    )
      return reply(400);
    return reply(200, { total: q.reduce((sum, n) => sum + n, 0) });
  }

  if (!text(actor.principalId)) return reply(403);
  const { title, reference } = payload;
  if (typeof reference !== "string" || !uuid.test(reference)) return reply(400);
  const scope = [cardId, actor.principalId, reference];
  if (path === "/status") {
    if (Object.keys(payload).length !== 1) return reply(400);
    return reply(200, { recorded: Boolean(lookup.get(...scope)) });
  }

  if (!uuid.test(delivery) || Object.keys(payload).length !== 2 || !text(title) || title.length > 200)
    return reply(400);
  if (!insert.run(delivery, ...scope, title).changes) {
    const prior = lookup.get(...scope);
    if (prior?.delivery !== delivery || prior.title !== title) return reply(409);
  }
  return reply(200, { recorded: true });
}

const server = createServer(async (req, res) => {
  const reply = (status, body = { error: "Request refused" }) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "POST" || !["/calculate", "/tasks", "/status"].includes(req.url)) return reply(404);
  if (!local) {
    const status = await authenticate(req.headers["cf-access-jwt-assertion"]);
    if (status !== 200) return reply(status);
    // Only kitshn sets this header. A Site with `envelope: "raw"` shares the token, but its visitor chose the body.
    if (req.headers["x-kitshn-envelope"] !== "kitshn") return reply(403);
  }
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") return reply(415);
  let body;
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 16384) return reply(413);
      chunks.push(chunk);
    }
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return reply(400);
  }
  try {
    handle(req.url, req.headers["x-kitshn-delivery-id"], body, reply);
  } catch {
    reply(503, { error: "Storage unavailable" });
  }
});

// An unclean stop can leave a socket inode. Refuse to replace a live listener.
if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) {
  await new Promise((resolve, reject) => {
    const probe = connect(socket, () => {
      probe.destroy();
      reject(new Error("Socket already in use"));
    });
    probe.on("error", (error) => (error.code === "ECONNREFUSED" ? resolve() : reject(error)));
  });
  unlinkSync(socket);
}
server.listen(socket, () => {
  chmodSync(socket, 0o666);
  console.log("Receiver ready");
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => db.close()));
}
