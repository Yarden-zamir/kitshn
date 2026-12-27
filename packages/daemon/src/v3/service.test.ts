import { execFileSync } from "node:child_process";
import { processOf } from "./sessions.ts";
import { serviceActionContext } from "./plugins/service.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { PluginHost } from "./plugin.ts";
import { backoffMs, restarts, servicePlugin, type ServiceStatus } from "./plugins/service.ts";
import { C, owner, tempFolder, until } from "./testkit.ts";

const call = (host: PluginHost, op: string, cardId: string, input: unknown = {}) =>
  host.call(op, { cardId: C(cardId), caller: owner, input });

function serviceHost(data = tempFolder(), backoffMs = 20, inUse?: (folder: string) => boolean) {
  const messages: string[] = [];
  const plugin = servicePlugin({
    data,
    log: (text) => messages.push(text),
    backoff: () => backoffMs,
    onPublished: () => host.refreshExposures(),
    ...(inUse ? { inUse } : {}),
    baseEnv: { PATH: process.env["PATH"] },
  });
  onTestFinished(() => plugin.stopAll());
  const host = new PluginHost([plugin]);
  return { host, data, plugin, messages };
}

const statusOf = async (host: PluginHost, cardId: string) =>
  ((await call(host, "service.status", cardId)) as { status: ServiceStatus }).status;

const logsOf = async (host: PluginHost, cardId: string) =>
  ((await call(host, "service.logs", cardId)) as { lines: string[] }).lines;

describe("the service driver", () => {
  it("stages source, runs a host Action beside the service, and preserves the running generation on bad uploads", async () => {
    const { host, data, messages } = serviceHost();
    const changes: string[] = [];
    host.onChange((change) => {
      changes.push(change);
    });
    const cardId = C("web");
    const source = tempFolder();
    writeFileSync(
      join(source, "web.sh"),
      'echo "$TOKEN"; echo ready > "$KITSHN_DATA_DIR/state"; exec sleep 30',
    );
    writeFileSync(join(source, "sync.sh"), 'cat "$KITSHN_DATA_DIR/state"');
    const archive = execFileSync("tar", ["-czf", "-", "-C", source, "web.sh", "sync.sh"]);
    const route = host.session("service.publish");
    if (route.kind !== "builtIn") throw new Error("Expected service plugin");
    const errors: string[] = [];
    const token = "test-only-service-token";
    const publish = (bytes: Buffer, signal = new AbortController().signal, command = ["sh", "web.sh"]) =>
      route.open(
        { cardId, caller: owner, input: { command, port: 4567, hostnames: ["web.example.com"] } },
        {
          signal,
          write: async (bytes) => {
            errors.push(new TextDecoder().decode(bytes));
            expect(errors.at(-1)).not.toContain(token);
          },
          stdin: (async function* () {
            yield Buffer.from(JSON.stringify({ env: { TOKEN: token }, secretKeys: ["TOKEN"] }) + "\n");
            yield bytes;
          })(),
        },
      );
    const unsubscribe = host.onChange(() => {
      throw new Error("route notification failed");
    });
    expect((await publish(archive)).code).toBe(0);
    unsubscribe();
    expect(messages.join(" ")).toContain("route notification failed");
    expect(changes).toEqual(["exposures"]);
    expect(host.localService(cardId)).toEqual({ kind: "port", port: 4567 });
    const folder = join(data, "apps", "web");
    await until(() => existsSync(join(folder, "data", "state")));
    const action = {
      kind: "action",
      supervised: true,
      cardId,
      service: null,
      argv: ["sh", "sync.sh"],
      cwd: null,
      env: {},
      stdin: false,
      tty: false,
    } as const;
    const job = processOf(action, "/home", { PATH: process.env["PATH"] }, undefined, (id) =>
      serviceActionContext(data, id),
    );
    expect(job.env).not.toHaveProperty("TOKEN");
    expect(execFileSync("sh", ["sync.sh"], { cwd: job.cwd, env: job.env, encoding: "utf8" })).toBe("ready\n");
    expect(() => processOf(action, "/home", {})).toThrow("Deploy the service");
    expect(readFileSync(join(folder, "service.json"), "utf8")).not.toContain(token);
    const pid = (await statusOf(host, cardId)).pid;
    expect((await publish(Buffer.from("bad"))).code).toBe(1);
    expect(errors.at(-1)).toContain("Invalid service archive");
    expect((await publish(archive, AbortSignal.abort())).code).toBe(1);
    expect(errors.at(-1)).toContain("interrupted");
    expect((await statusOf(host, cardId)).pid).toBe(pid);
    expect(changes).toEqual(["exposures"]);
    await call(host, "service.stop", cardId);
    expect(await logsOf(host, cardId)).toEqual(["[secret]"]);
    await call(host, "service.start", cardId);
    expect((await statusOf(host, cardId)).state).toBe("running");
    expect((await publish(archive)).code).toBe(0);
    const replaced = serviceActionContext(data, cardId)?.cwd;
    expect(replaced).not.toBe(job.cwd);
    expect((await publish(archive, undefined, ["/does-not-exist-kitshn"])).code).toBe(1);
    expect(errors.at(-1)).toContain("activation failed");
    expect(serviceActionContext(data, cardId)?.cwd).toBe(replaced);
    expect((await statusOf(host, cardId)).state).toBe("running");
    expect(serviceActionContext(data, cardId)?.env.KITSHN_DATA_DIR).toBe(job.env["KITSHN_DATA_DIR"]);
  });
  it("keeps the source of now, the one before it and those of running Jobs, and drops the others", async () => {
    const used = new Set<string>();
    const { host, data } = serviceHost(undefined, 20, (folder) => used.has(folder));
    const route = host.session("service.publish");
    if (route.kind !== "builtIn") throw new Error("Expected service plugin");
    const source = tempFolder();
    writeFileSync(join(source, "web.sh"), "exec sleep 30");
    const archive = execFileSync("tar", ["-czf", "-", "-C", source, "web.sh"]);
    const cardId = C("web");
    const publish = async (command = ["sh", "web.sh"]) => {
      const { code } = await route.open(
        { cardId, caller: owner, input: { command } },
        {
          signal: new AbortController().signal,
          write: async () => {},
          stdin: (async function* () {
            yield Buffer.from(JSON.stringify({ env: {}, secretKeys: [] }) + "\n");
            yield archive;
          })(),
        },
      );
      return { code, cwd: serviceActionContext(data, cardId)!.cwd };
    };
    const app = join(data, "apps", "web");
    const sources = () => readdirSync(app).filter((name) => name.startsWith("source-"));
    const names = (...folders: string[]) => folders.map((folder) => basename(folder)).sort();
    const first = (await publish()).cwd;
    used.add(first);
    const second = (await publish()).cwd;
    const third = (await publish()).cwd;
    expect(sources().sort()).toEqual(names(first, second, third));
    // A deploy that fails drops only its own source.
    expect((await publish(["/does-not-exist-kitshn"])).code).toBe(1);
    expect(sources().sort()).toEqual(names(first, second, third));
    const fourth = (await publish()).cwd;
    await until(() => sources().length === 3, "the end of the second source");
    expect(sources().sort()).toEqual(names(first, third, fourth));
    // Its Job ended, so the next deploy drops the first source too.
    used.clear();
    const fifth = (await publish()).cwd;
    await until(() => sources().length === 2, "the end of the first source");
    expect(sources().sort()).toEqual(names(fourth, fifth));
    expect((await statusOf(host, "web")).state).toBe("running");
    used.add(fifth);
    await call(host, "service.remove", "web");
    await until(() => sources().length === 1, "the end of the sources of a removed app");
    expect(sources()).toEqual(names(fifth));
    expect(existsSync(join(app, "data"))).toBe(true);
  });

  it("restarts by its policy, with a backoff that doubles up to a minute", () => {
    expect([restarts("always", 0), restarts("on-failure", 0), restarts("on-failure", 1)]).toEqual([
      true,
      false,
      true,
    ]);
    expect(restarts("never", 1)).toBe(false);
    expect([backoffMs(0), backoffMs(1), backoffMs(5), backoffMs(20)]).toEqual([1000, 2000, 32_000, 60_000]);
  });

  it("masks both live streams before disk, even across writes, and keeps masks after stop and start", async () => {
    const { host, data } = serviceHost();
    const folder = join(data, "apps", "bot");
    const spool = join(folder, "logs", "service.masked.log");
    await call(host, "service.apply", "bot", {
      command: [
        "sh",
        "-c",
        `
        printf 'out %s %s' "$PUBLIC" "\${PRIVATE_VALUE%:*}"
        printf 'err %s' "\${PRIVATE_VALUE%:*}" >&2
        while [ ! -f continue ]; do sleep 0.01; done
        printf ':%s\\n' "\${PRIVATE_VALUE#*:}"
        printf ':%s\\n' "\${PRIVATE_VALUE#*:}" >&2
        exec sleep 30
      `,
      ],
      env: { PRIVATE_VALUE: "hidden:token", PUBLIC: "plain" },
      secretKeys: ["PRIVATE_VALUE"],
    });
    const read = () => readFileSync(spool, "utf8");
    await expect.poll(async () => (await logsOf(host, "bot")).join("")).toContain("out plain ");
    await expect.poll(async () => (await logsOf(host, "bot")).join("")).toContain("err ");
    expect(read()).not.toContain("hidden");
    writeFileSync(join(folder, "data", "continue"), "");
    await until(() => read().split("[secret]").length === 3, "both masked lines");
    expect((await statusOf(host, "bot")).state).toBe("running");
    expect(await logsOf(host, "bot")).toEqual(read().split("\n").filter(Boolean));
    await call(host, "service.stop", "bot");
    await call(host, "service.start", "bot");
    await until(() => read().split("[secret]").length === 5, "masks after start");
    await call(host, "service.stop", "bot");
    expect(read()).not.toContain("hidden");
    expect(read()).not.toContain("token");
    expect(read()).toContain("plain");
    const status = await call(host, "service.status", "bot");
    for (const text of [JSON.stringify(status), readFileSync(join(folder, "service.json"), "utf8")]) {
      expect(text).not.toContain("hidden:token");
      expect(text).not.toContain("plain");
      expect(text).not.toContain("secretKeys");
    }
  });

  it("drains the old process before replacement and refuses a concurrent start", async () => {
    const { host } = serviceHost();
    await call(host, "service.apply", "bot", {
      command: [
        "sh",
        "-c",
        `trap 'printf "end %s near" "$TOKEN" >&2; exit 0' TERM
        echo ready
        while :; do sleep 0.02; done`,
      ],
      restart: "always",
      env: { TOKEN: "nearly-matches" },
      secretKeys: ["TOKEN"],
    });
    await expect.poll(() => logsOf(host, "bot")).toEqual(["ready"]);
    const replacement = call(host, "service.apply", "bot", {
      command: ["sh", "-c", 'printf " next %s" "$OTHER"; exit 2'],
      env: { OTHER: "rotated-value" },
      secretKeys: ["OTHER"],
      restart: "never",
    });
    await expect(call(host, "service.start", "bot")).rejects.toThrow("in progress");
    await replacement;
    await expect.poll(async () => (await statusOf(host, "bot")).state).toBe("failed");
    expect(await logsOf(host, "bot")).toEqual(["ready", "end [secret] near next [secret]"]);
    await call(host, "service.start", "bot");
    await expect.poll(async () => (await statusOf(host, "bot")).state).toBe("failed");
    expect(await logsOf(host, "bot")).toEqual(["ready", "end [secret] near next [secret] next [secret]"]);
    await call(host, "service.remove", "bot");
    await expect(call(host, "service.start", "bot")).rejects.toThrow("run service.apply");
    expect(await call(host, "service.status", "bot")).toMatchObject({ service: null });
  });

  it("flushes a final prefix even if a descendant holds the pipes open", async () => {
    const { host } = serviceHost();
    await call(host, "service.apply", "bot", {
      command: ["sh", "-c", 'sleep 4 & printf "%s short" "$TOKEN"'],
      env: { TOKEN: "short-and-long" },
      secretKeys: ["TOKEN"],
    });
    await expect.poll(async () => (await statusOf(host, "bot")).state, { timeout: 3000 }).toBe("stopped");
    expect(await logsOf(host, "bot")).toEqual(["[secret] short"]);
  });

  it("rejects malformed masks and secrets in persisted settings without exposing them or replacing a service", async () => {
    const { host, data } = serviceHost();
    const command = ["sleep", "30"];
    const env = { KEY: "private-value" };
    await call(host, "service.apply", "bot", { command });
    const before = await statusOf(host, "bot");
    for (const [input, message] of [
      [{ command, env, secretKeys: ["MISSING"] }, "Each service secret key needs a value in env."],
      [
        { command, env, secretKeys: "private-value" },
        "Invalid service.apply input. Check the command, options, env and secretKeys.",
      ],
      [
        { command: ["echo", "--token=private-value"], env, secretKeys: ["KEY"] },
        "Pass service secrets only through env. Other service settings go to disk.",
      ],
    ] as const) {
      await expect(call(host, "service.apply", "bot", input)).rejects.toThrow(new Error(message));
    }
    expect(await statusOf(host, "bot")).toEqual(before);
    expect(readFileSync(join(data, "apps", "bot", "service.json"), "utf8")).not.toContain("private-value");
  });

  it("keeps a rejected env value out of daemon startup errors", async () => {
    const { host, messages } = serviceHost();
    const result = await call(host, "service.apply", "bot", {
      command: ["true"],
      env: { TOKEN: "private-value\0invalid" },
      secretKeys: ["TOKEN"],
      restart: "never",
    });
    expect(result).toMatchObject({ status: { state: "failed", pid: null } });
    expect(messages).toEqual(["service bot did not start"]);
  });

  it("returns only operational fields at view level, including for legacy records", async () => {
    const { host, data } = serviceHost();
    const folder = join(data, "apps", "bot");
    mkdirSync(folder, { recursive: true });
    const visible = {
      cardId: "bot",
      running: true,
      hasEnv: true,
      port: null,
      hostnames: [],
      restart: "always",
    };
    writeFileSync(
      join(folder, "service.json"),
      JSON.stringify({
        ...visible,
        command: ["old", "secret"],
        cwd: "/private",
        recipeKey: "tool",
        environment: "prod",
      }),
    );
    expect(await call(host, "service.status", "bot")).toEqual({
      service: visible,
      status: { state: "needs-env", pid: null, restarts: 0, lastExit: null, restartAt: null },
    });
  });

  it("isolates old logs and masks every value only when an older apply omits secretKeys", async () => {
    const { host, data } = serviceHost();
    const logs = join(data, "apps", "bot", "logs");
    mkdirSync(logs, { recursive: true });
    const old = join(logs, "service.log");
    writeFileSync(old, "old credential");
    expect(await logsOf(host, "bot")).toEqual([]);
    const input = { command: ["sh", "-c", 'echo "$VALUE"'], env: { VALUE: "masked-by-default" } };
    await call(host, "service.apply", "bot", input);
    await expect.poll(async () => (await statusOf(host, "bot")).state).toBe("stopped");
    expect(await logsOf(host, "bot")).toEqual(["[secret]"]);
    await call(host, "service.apply", "bot", { ...input, secretKeys: [] });
    await expect.poll(async () => (await statusOf(host, "bot")).state).toBe("stopped");
    expect(await logsOf(host, "bot")).toEqual(["[secret]", "masked-by-default"]);
    expect(readFileSync(old, "utf8")).toBe("old credential");
  });

  it("never starts a service without the env of its apply after a daemon restart, and waits for the next apply", async () => {
    const first = serviceHost();
    await call(first.host, "service.apply", "bot", {
      command: [
        "sh",
        "-c",
        `trap 'printf "shutdown %s" "$TOKEN"; exit 0' TERM
        echo ready
        while :; do sleep 0.02; done`,
      ],
      env: { TOKEN: "secret" },
      secretKeys: ["TOKEN"],
    });
    await expect.poll(() => logsOf(first.host, "bot")).toEqual(["ready"]);
    await call(first.host, "service.apply", "plain", { command: ["sleep", "30"] });
    await first.plugin.stopAll();
    // The daemon starts again on the same data: the env of `bot` was in memory only.
    const { host } = serviceHost(first.data);
    expect(await logsOf(host, "bot")).toEqual(["ready", "shutdown [secret]"]);
    expect(await statusOf(host, "bot")).toMatchObject({ state: "needs-env", pid: null });
    expect((await statusOf(host, "plain")).state).toBe("running");
    await expect(call(host, "service.start", "bot")).rejects.toThrow("run service.apply");
    await call(host, "service.apply", "bot", { command: ["sleep", "30"], env: { TOKEN: "secret" } });
    expect((await statusOf(host, "bot")).state).toBe("running");
    // A stop and a start in the same daemon keep the env.
    await call(host, "service.stop", "bot");
    expect((await call(host, "service.start", "bot")) as { status: ServiceStatus }).toMatchObject({
      status: { state: "running" },
    });
  });

  it("restarts a failing process, writes its output to the spool, gives it the kitshn variables, and stops", async () => {
    const { host } = serviceHost();
    await call(host, "service.apply", "bot", {
      command: ["sh", "-c", 'echo "run $KITSHN_DEPLOYMENT $GREETING $TOKEN"; exit 3'],
      env: { GREETING: "hello", TOKEN: "sensitive" },
      secretKeys: ["TOKEN"],
      restart: "on-failure",
    });
    let status = await statusOf(host, "bot");
    for (let i = 0; i < 200 && status.restarts < 2; i++) {
      await Bun.sleep(10);
      status = await statusOf(host, "bot");
    }
    expect(status.restarts).toBeGreaterThanOrEqual(2);
    expect(status.lastExit?.code).toBe(3);
    const { lines } = (await call(host, "service.logs", "bot")) as { lines: string[] };
    expect(lines.slice(0, 2)).toEqual(["run bot hello [secret]", "run bot hello [secret]"]);
    await call(host, "service.stop", "bot");
    expect((await statusOf(host, "bot")).state).toBe("stopped");
  });

  it("cuts its log while it runs, and loses no line and no part of a mask", async () => {
    const { host, data } = serviceHost();
    const token = "test-only-service-token";
    await call(host, "service.apply", "bot", {
      command: [
        "awk",
        'BEGIN { for (i = 1; i <= 90000; i++) print i, "some words", ENVIRON["TOKEN"], "end" }',
      ],
      env: { TOKEN: token },
      secretKeys: ["TOKEN"],
    });
    await expect.poll(async () => (await statusOf(host, "bot")).state, { timeout: 10_000 }).toBe("stopped");
    const log = readFileSync(join(data, "apps", "bot", "logs", "service.masked.log"), "utf8");
    // It wrote more than 2 MiB, so the start had to go.
    expect(log.length).toBeLessThanOrEqual(2.2 * 1024 * 1024);
    expect(log.length).toBeGreaterThan(1024 * 1024 - 100);
    const lines = log.trimEnd().split("\n");
    const first = Number(lines[0]!.split(" ")[0]);
    expect(first).toBeGreaterThan(1);
    expect(lines.length).toBe(90_000 - first + 1);
    expect(lines.findIndex((line, at) => line !== `${first + at} some words [secret] end`)).toBe(-1);
  }, 20_000);

  it("keeps one restart timer and cancels it on stop", async () => {
    const { host } = serviceHost(tempFolder(), 60_000);
    await call(host, "service.apply", "bot", { command: ["false"] });
    await expect.poll(async () => (await statusOf(host, "bot")).state).toBe("waiting");
    const waiting = await statusOf(host, "bot");
    expect(await call(host, "service.start", "bot")).toEqual({ status: waiting });
    await call(host, "service.stop", "bot");
    expect(await statusOf(host, "bot")).toMatchObject({ state: "stopped", restartAt: null });
  });

  it("leaves a clean exit alone under on-failure, and runs a long service with a port as a tunnel exposure", async () => {
    const { host } = serviceHost();
    await call(host, "service.apply", "once", { command: ["true"] });
    let status = await statusOf(host, "once");
    for (let i = 0; i < 200 && status.state === "running"; i++) {
      await Bun.sleep(10);
      status = await statusOf(host, "once");
    }
    expect(status).toMatchObject({ state: "stopped", restarts: 0, lastExit: { code: 0 } });

    await call(host, "service.apply", "web", {
      command: ["sleep", "30"],
      port: 4567,
      hostnames: ["web.example.com"],
      restart: "always",
    });
    expect((await statusOf(host, "web")).state).toBe("running");
    expect(host.exposures()).toEqual([
      {
        kind: "tunnel",
        cardId: C("web"),
        hostname: "web.example.com",
        service: { kind: "port", port: 4567 },
      },
    ]);
    await call(host, "service.remove", "web");
    expect(host.exposures()).toEqual([]);
  });

  it("keeps its addresses when a deploy names none, and closes all of them for an empty list (#799)", async () => {
    const { host } = serviceHost();
    const cardId = C("web");
    const settings = { command: ["sleep", "30"], port: 4567 };
    const apply = (more: object = {}) => call(host, "service.apply", "web", { ...settings, ...more });
    const source = tempFolder();
    writeFileSync(join(source, "note.txt"), "source");
    const archive = execFileSync("tar", ["-czf", "-", "-C", source, "note.txt"]);
    const route = host.session("service.publish");
    if (route.kind !== "builtIn") throw new Error("Expected service plugin");
    const publish = async (more: object = {}) =>
      (
        await route.open(
          { cardId, caller: owner, input: { ...settings, ...more } },
          {
            signal: new AbortController().signal,
            write: async () => {},
            stdin: (async function* () {
              yield Buffer.from(JSON.stringify({ env: {}, secretKeys: [] }) + "\n");
              yield archive;
            })(),
          },
        )
      ).code;
    const open = () => host.exposures().flatMap((each) => (each.kind === "tunnel" ? [each.hostname] : []));

    await apply({ hostnames: ["web.example.com"] });
    await apply();
    expect(open()).toEqual(["web.example.com"]);
    expect(await publish()).toBe(0);
    expect(open()).toEqual(["web.example.com"]);
    expect(await publish({ hostnames: ["next.example.com"] })).toBe(0);
    await apply();
    expect(open()).toEqual(["next.example.com"]);
    await apply({ hostnames: [] });
    expect(open()).toEqual([]);
    expect(await publish()).toBe(0);
    expect(open()).toEqual([]);
  });

  it("stops, keeps and deploys a service whose record cannot be read", async () => {
    const { host, data, plugin } = serviceHost();
    const spec = { command: ["sleep", "30"], port: 4567, hostnames: ["web.example.com"] };
    const breaks = () => writeFileSync(join(data, "apps", "web", "service.json"), '{"cardId":"we');
    await call(host, "service.apply", "web", spec);
    breaks();
    expect(JSON.stringify(host.exposureBuckets())).toContain("web.example.com");
    await call(host, "service.stop", "web");
    expect(await statusOf(host, "web")).toMatchObject({ state: "stopped" });
    await plugin.stopAll();
    breaks();
    const next = serviceHost(data);
    expect(next.messages.join()).toContain("so it does not start. Deploy it again.");
    await call(next.host, "service.apply", "web", spec);
    expect(await statusOf(next.host, "web")).toMatchObject({ state: "running" });
  });

  it("starts the other services when one record cannot be read", async () => {
    const before = serviceHost();
    for (const cardId of ["broken", "web"])
      await call(before.host, "service.apply", cardId, { command: ["sleep", "30"] });
    await before.plugin.stopAll();
    writeFileSync(join(before.data, "apps", "broken", "service.json"), '{"cardId":"bro');
    const { host, messages } = serviceHost(before.data);
    expect(await statusOf(host, "web")).toMatchObject({ state: "running" });
    expect(messages).toEqual([expect.stringContaining("cannot read the record of the service broken")]);
  });

  it("starts a service that should run again with the daemon, and not one that an op stopped", async () => {
    const data = tempFolder();
    const first = serviceHost(data);
    await call(first.host, "service.apply", "keep", { command: ["sleep", "30"] });
    await call(first.host, "service.apply", "off", { command: ["sleep", "30"] });
    await call(first.host, "service.stop", "off");
    await first.plugin.stopAll();
    const second = serviceHost(data);
    expect((await statusOf(second.host, "keep")).state).toBe("running");
    expect((await statusOf(second.host, "off")).state).toBe("stopped");
  });
});

describe("what a request for a service names", () => {
  it("runs the text of environment, which no variable of the call names", async () => {
    const { host, data } = serviceHost();
    await call(host, "service.apply", "bot", {
      command: ["sh", "-c", 'eval "$KITSHN_ENVIRONMENT"'],
      environment: 'echo hidden > "$KITSHN_DATA_DIR/proof"; echo done | cat',
      restart: "never",
    });
    await until(() => existsSync(join(data, "apps", "bot", "data", "proof")));
  });
  it("starts nothing when other files or variables arrive than the request named", async () => {
    const { host } = serviceHost();
    const source = tempFolder();
    writeFileSync(join(source, "web.sh"), "exec sleep 30");
    const archive = execFileSync("tar", ["-czf", "-", "-C", source, "web.sh"]);
    const route = host.session("service.publish");
    if (route.kind !== "builtIn") throw new Error("Expected service plugin");
    const publish = async (more: object, env: object) => {
      const said: string[] = [];
      const { code } = await route.open(
        { cardId: C("web"), caller: owner, input: { command: ["sh", "web.sh"], ...more } },
        {
          signal: new AbortController().signal,
          write: async (bytes) => void said.push(new TextDecoder().decode(bytes)),
          stdin: (async function* () {
            yield Buffer.from(JSON.stringify({ env, secretKeys: [] }) + "\n");
            yield archive;
          })(),
        },
      );
      return { code, said: said.join(""), state: (await statusOf(host, "web")).state };
    };
    const files = { count: 1, digest: "a".repeat(64) };
    for (const [more, env] of [
      [{ files, envNames: [] }, {}],
      [{ envNames: ["A"] }, { A: "1", NODE_OPTIONS: "x" }],
      [{ envNames: ["A"] }, {}],
    ] as const)
      expect(await publish(more, env)).toMatchObject({ code: 1, state: "stopped" });
    expect(await publish({ envNames: ["A"] }, { A: "1" })).toMatchObject({ code: 0, state: "running" });
  });
  it("refuses a second upload and a stop while the first one still comes", async () => {
    const { host } = serviceHost();
    const source = tempFolder();
    writeFileSync(join(source, "web.sh"), "exec sleep 30");
    const archive = execFileSync("tar", ["-czf", "-", "-C", source, "web.sh"]);
    const route = host.session("service.publish");
    if (route.kind !== "builtIn") throw new Error("Expected service plugin");
    let go = () => {};
    const waits = new Promise<void>((resolve) => (go = resolve));
    const publish = (wait: Promise<void>) =>
      route.open(
        { cardId: C("web"), caller: owner, input: { command: ["sh", "web.sh"] } },
        {
          signal: new AbortController().signal,
          write: async () => {},
          stdin: (async function* () {
            yield Buffer.from(JSON.stringify({ env: {}, secretKeys: [] }) + "\n");
            await wait;
            yield archive;
          })(),
        },
      );
    const first = publish(waits);
    await expect(Promise.resolve().then(() => publish(Promise.resolve()))).rejects.toThrow("an op on web");
    await expect(call(host, "service.stop", "web")).rejects.toThrow("an op on web");
    go();
    expect((await first).code).toBe(0);
    // The stop that was refused did nothing, so the service runs now.
    expect((await statusOf(host, "web")).state).toBe("running");
  });
});
