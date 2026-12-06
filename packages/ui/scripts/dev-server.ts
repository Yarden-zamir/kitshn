// The `vite dev` server that the Playwright scripts (capture.ts, overflow.ts) run the `?demo=1` UI on.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";

/** Probes `wanted` (0 = any free port) on 127.0.0.1 so an explicit busy `--port` fails fast instead of hitting another server. */
const reservePort = (wanted: number) =>
  new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(wanted, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address ? done(address.port) : fail(new Error("no free port")),
      );
    });
  });

/** `vite dev` in its own process group, so `stop` also ends the children that Vite starts. */
export async function devServer(port: number) {
  const chosen = await reservePort(port);
  const child = spawn(
    "npx",
    ["--no", "vite", "dev", "--host", "127.0.0.1", "--port", String(chosen), "--strictPort"],
    { cwd: resolve(import.meta.dirname, ".."), detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error("vite dev did not start.");
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const stop = async () => {
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        // The group ended already.
      }
    };
    kill("SIGTERM");
    const late = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((done) => setTimeout(() => done(true), 5000)),
    ]);
    if (late) kill("SIGKILL");
  };
  process.once("exit", () => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group ended already.
    }
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => process.exit(signal === "SIGINT" ? 130 : 143));
  let log = "";
  const onLog = (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-4000);
  };
  child.stdout.on("data", onLog);
  child.stderr.on("data", onLog);
  let gone = false;
  void exited.then(() => {
    gone = true;
  });
  const url = `http://127.0.0.1:${chosen}/`;
  for (let tries = 0; tries < 120; tries++) {
    if (gone) throw new Error(`vite dev exited before it answered:\n${log}`);
    const up = await fetch(url).then(
      (answer) => answer.ok,
      () => false,
    );
    if (up) return { url, stop };
    await new Promise((done) => setTimeout(done, 500));
  }
  await stop();
  throw new Error(`vite dev did not answer within a minute:\n${log}`);
}
