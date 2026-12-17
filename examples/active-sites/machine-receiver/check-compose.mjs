// Run from the host with Node 24 and Docker Compose with --wait support.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

// This function runs inside the container. Only synthetic data crosses its private socket.
async function probe(stage, reference, delivery) {
  const { request } = await import("node:http");
  const { DatabaseSync } = await import("node:sqlite");
  function post(path, payload, principalId = "ana") {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: process.env.KITSHN_DEFAULT_SOCKET,
          method: "POST",
          path,
          headers: { "content-type": "application/json", "x-kitshn-delivery-id": delivery },
        },
        async (res) => {
          try {
            let text = "";
            for await (const chunk of res) text += chunk;
            resolve([res.statusCode, JSON.parse(text)]);
          } catch (error) {
            reject(error);
          }
        },
      );
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(Error("Receiver timeout")));
      req.end(
        JSON.stringify({
          actor: { principalId },
          cardId: "board",
          hook: path.slice(1),
          at: new Date().toISOString(),
          payload,
        }),
      );
    });
  }

  const task = { reference, title: "Review" };
  if (stage === "managed") {
    assert.equal((await post("/tasks", task))[0], 503);
  } else {
    const recorded = [200, { recorded: true }];
    if (stage === "replay") {
      assert.deepEqual(await post("/status", { reference }), recorded);
      assert.deepEqual(await post("/status", { reference }, "bob"), [200, { recorded: false }]);
    }
    assert.deepEqual(await post("/tasks", task), recorded);
    assert.equal((await post("/tasks", { ...task, title: "Changed" }))[0], 409);
  }
  const db = new DatabaseSync("/data/tasks.sqlite", { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks").get().n, stage === "managed" ? 0 : 1);
  } finally {
    db.close();
  }
  console.log(stage + " passed");
}

const project = "receiver-" + randomUUID();
const reference = randomUUID(),
  delivery = randomUUID();
const options = {
  cwd: import.meta.dirname,
  env: { ...process.env, KITSHN_SOCKET_DIR: "/unused", RECEIVER_HOOK_CLIENT_ID: "" },
  encoding: "utf8",
  timeout: 180000,
};
function compose(local, ...args) {
  // Keep the real /data volume. Replace the host socket mount with private scratch space.
  const override = `services:
  app:
    volumes:
      - type: tmpfs
        target: /sockets
        tmpfs:
          mode: 01777
    network_mode: none
    healthcheck:
      test: ["CMD","node","-e","process.exit(require('node:fs').existsSync('/sockets/default.sock') ? 0 : 1)"]
      interval: 1s
      retries: 10
    ${local ? 'command: ["node","receiver.mjs","--local"]' : ""}
`;
  return execFileSync(
    "docker",
    ["compose", "--project-name", project, "-f", "compose.yaml", "-f", "-", ...args],
    { ...options, input: override },
  ).trim();
}
function start(stage) {
  const local = stage !== "managed";
  compose(
    local,
    "up",
    "--wait",
    "--wait-timeout",
    "30",
    "--force-recreate",
    local ? "--no-build" : "--build",
  );
  const id = compose(local, "ps", "-q", "app");
  assert.match(id, /^[a-f0-9]{12,64}$/);
  execFileSync("docker", ["exec", "-i", id, "node", "--input-type=module", "-"], {
    ...options,
    stdio: ["pipe", "inherit", "inherit"],
    input: `import assert from "node:assert/strict";
    await (${probe.toString()})(...${JSON.stringify([stage, reference, delivery])});`,
  });
  return id;
}
try {
  start("managed");
  const before = start("first");
  compose(true, "kill", "app");
  assert.notEqual(start("replay"), before);
} finally {
  compose(false, "down", "--volumes", "--rmi", "local");
}
