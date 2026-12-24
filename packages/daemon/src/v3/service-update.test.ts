// The apps of `service()` over an update (kept.ts): the daemon changes its version in the same process, and an app
// goes on. Here a small daemon has only the service plugin. update-traffic.test.ts runs the release binary.
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ServiceStatus } from "./plugins/service.ts";
import { tempFolder, until } from "./testkit.ts";

const SECRET = "sesame-open-wide";
const alive = (pid: number) => spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
const runs = (pid: number) => /^[^Z\s]/.test(alive(pid).stdout.trim());

/**
 * `body` runs in each version, with `version`, the plugin host and `next(version)`, which is the update. The file stands
 * for the program that knows KITSHN_PARCEL.
 */
function daemon(body: string, data = tempFolder(), beforeAdopt = "", natural = false) {
  const file = join(data, "daemon.ts");
  const from = (name: string) => JSON.stringify(join(import.meta.dirname, name));
  writeFileSync(
    file,
    `#!${process.execPath}
    import { existsSync, fstatSync, readFileSync, readSync } from "node:fs";
    import { adopt, leave, replace, stopForGood } from ${from("../kept.ts")};
    import { PluginHost } from ${from("plugin.ts")};
    import { servicePlugin } from ${from("plugins/service.ts")};
    const bun = process.execPath;
    process.execPath = import.meta.path;
    const version = Number(process.argv[2] ?? 1);
    const data = ${JSON.stringify(data)};
    const say = (word, value) => console.log(version + " " + word + " " + JSON.stringify(value));
    const parcel = Number(process.env.KITSHN_PARCEL?.split(":")[0]);
    if (version > 1) {
      const bytes = Buffer.alloc(fstatSync(parcel).size);
      readSync(parcel, bytes, 0, bytes.length, 0);
      say("readable", bytes.includes("${SECRET}") || bytes.includes("listeners"));
    }
    ${beforeAdopt}
    adopt();
    const make = () => {
      const plugin = servicePlugin({ data, backoff: () => 300, baseEnv: { PATH: process.env.PATH } });
      const host = new PluginHost([plugin]);
      const call = (op, input = {}, cardId = "bot") => host.call("service." + op, { cardId, caller: { leafId: "owner", verifier: "person", externalId: "o" }, input });
      const status = async () => (await call("status")).status;
      const next = async (to = version + 1) => {
        await leave();
        await plugin.stopAll();
        replace(bun, [import.meta.path, String(to)]);
      };
      return { plugin, call, status, next };
    };
    ${body}
    ${natural ? "" : "setInterval(() => {}, 1000);"}`,
  );
  chmodSync(file, 0o700);
  const child = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "inherit" });
  onTestFinished(() => {
    const { stdout } = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
    for (const line of stdout.split("\n")) {
      const [pid, parent] = line.trim().split(/\s+/).map(Number);
      try {
        if (parent === child.pid) process.kill(pid!, "SIGKILL");
      } catch {
        // It ended by itself just now.
      }
    }
    child.kill("SIGKILL");
  });
  let text = "";
  void (async () => {
    for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) text += part;
  })();
  const said = async <T>(word: string): Promise<T> => {
    const line = () => text.split("\n").find((each) => each.startsWith(`${word} `));
    await until(() => line() !== undefined, `${word} in ${text}`, 15_000);
    return JSON.parse(line()!.slice(word.length + 1)) as T;
  };
  const log = () => readFileSync(join(data, "apps", "bot", "logs", "service.masked.log"), "utf8");
  return { said, log, child, data };
}
const script = (text: string) => JSON.stringify(["sh", "-c", text]);

describe.skipIf(process.platform === "win32")("an app over an update", () => {
  it("goes on in its process, loses no line and shows no secret, also one that the switch cuts in half", async () => {
    const [half, rest] = [SECRET.slice(0, 7), SECRET.slice(7)];
    // It writes a half just before each switch, and the other half in the next version.
    const loop = `i=0; while :; do i=$((i+1)); echo "line $i"; printf '%s' "$HALF"; sleep 0.03; echo "$REST"; done`;
    const { said, log } = daemon(`
      const { call, status, next } = make();
      if (version === 1) await call("apply", {
        command: ${script(loop)}, env: { TOKEN: "${SECRET}", HALF: "${half}", REST: "${rest}" }, secretKeys: ["TOKEN"],
      });
      say("status", await status());
      if (version < 6) setTimeout(next, 100 + version * 7);
      else setTimeout(async () => { await call("stop"); say("end", await status()); }, 200);`);
    const first = await said<ServiceStatus>("1 status");
    const last = await said<ServiceStatus>("6 status");
    expect(last).toEqual(first);
    expect(last).toMatchObject({ state: "running", restarts: 0 });
    expect(await said("6 end")).toMatchObject({ state: "stopped", pid: null });
    expect(runs(first.pid!)).toBe(false);
    // The stop can cut the last line, and then nothing follows that could be the rest of a secret.
    const lines = log().split("\n").slice(0, -1).filter(Boolean);
    const numbers = lines.flatMap((line) => (line.startsWith("line ") ? [Number(line.slice(5))] : []));
    expect(numbers.length).toBeGreaterThan(15);
    expect(numbers).toEqual(numbers.map((_, at) => at + 1));
    expect(new Set(lines.filter((line) => !line.startsWith("line ")))).toEqual(new Set(["[secret]"]));
    // Nobody can read what travels between the versions.
    expect(await said("2 readable")).toBe(false);
  }, 30_000);

  it("is found as ended when it ends in the middle of the switch, with its code, and starts again with its env", async () => {
    const { said, log } = daemon(`
      const { call, status, next, plugin } = make();
      if (version === 1) {
        await call("apply", { command: ${script('echo "run $TOKEN"; sleep 0.3; exit 7')}, env: { TOKEN: "${SECRET}" }, secretKeys: ["TOKEN"], restart: "always" });
        say("status", await status());
        await leave();
        await plugin.stopAll();
        // Nothing of this version sees the end.
        Bun.sleepSync(800);
        replace(bun, [import.meta.path, "2"]);
      }
      const wait = async (word, done) => { for (let now; ; await Bun.sleep(10)) if (done((now = await status()))) return say(word, now); };
      await wait("ended", ({ restarts }) => restarts === 1);
      await wait("again", ({ state }) => state === "running");`);
    const first = await said<ServiceStatus>("1 status");
    const ended = await said<ServiceStatus>("2 ended");
    expect(ended).toMatchObject({ state: "waiting", pid: null, restarts: 1, lastExit: { code: 7 } });
    const again = await said<ServiceStatus>("2 again");
    expect(again.pid).not.toBe(first.pid);
    await until(() => log().startsWith("run [secret]\nrun [secret]\n"), "the second run in the log");
  }, 30_000);

  it("keeps its wait before the next start, and the env of one that an op stopped", async () => {
    const { said } = daemon(
      `
      const { call, status, next } = make();
      if (version === 1) {
        await call("apply", { command: ["sh", "-c", "exit 3"], env: { TOKEN: "x" }, restart: "always" });
        while ((await status()).state !== "waiting") await Bun.sleep(5);
        say("status", await status());
        return void next();
      }
      if (version === 2) {
        say("status", await status());
        while ((await status()).restarts < 2) await Bun.sleep(5);
        say("later", await status());
        await call("stop");
        return void next();
      }
      say("status", await status());
      say("start", (await call("start")).status);`.replaceAll("return void next();", "await next();"),
    );
    const waiting = await said<ServiceStatus>("1 status");
    expect(waiting).toMatchObject({ state: "waiting", restarts: 1, lastExit: { code: 3 } });
    expect(await said("2 status")).toEqual(waiting);
    expect((await said<ServiceStatus>("2 later")).lastExit!.at).toBeGreaterThanOrEqual(waiting.restartAt!);
    expect(await said("3 status")).toMatchObject({ state: "stopped" });
    expect(await said("3 start")).toMatchObject({ state: "running" });
  }, 30_000);

  it("ends with the daemon when somebody stops it in the middle of an update", async () => {
    const { said, child } = daemon(`
      const { call, status, next, plugin } = make();
      await call("apply", { command: ["sleep", "30"] });
      await leave();
      await plugin.stopAll();
      say("along", (await status()).pid);
      // What the first signal does (main.ts).
      stopForGood();
      await plugin.stopAll();
      say("stopped", await status());
      process.exit(0);`);
    const pid = await said<number>("1 along");
    expect(await said("1 stopped")).toMatchObject({ pid: null });
    expect(await child.exited).toBe(0);
    expect(runs(pid)).toBe(false);
  }, 30_000);

  it.each([
    ["before anybody took it", "replace(bun, [old]);"],
    [
      "while it runs",
      "const { next, plugin } = make(); process.execPath = bun; await leave(); await plugin.stopAll(); replace(bun, [old]);",
    ],
  ])(
    "ends %s when a version comes back that cannot go on with it, which then starts exactly one",
    async (_, back) => {
      const data = tempFolder();
      const old = join(data, "old.ts");
      const count = "echo $$ >> $KITSHN_DATA_DIR/pids; exec sleep 30";
      const { said } = daemon(
        `const old = ${JSON.stringify(old)};
      if (version === 1) {
        const { call, status, next } = make();
        await call("apply", { command: ${script(count)} });
        const pids = data + "/apps/bot/data/pids";
        while (!existsSync(pids) || readFileSync(pids, "utf8") === "") await Bun.sleep(5);
        await next();
      }
      // This version crashes, or goes back later.
      ${back}`,
        data,
      );
      // It starts each app that should run, as every version from before.
      writeFileSync(
        old,
        `import { servicePlugin } from ${JSON.stringify(join(import.meta.dirname, "plugins/service.ts"))};
      servicePlugin({ data: ${JSON.stringify(data)}, baseEnv: { PATH: process.env.PATH } });
      await Bun.sleep(300);
      console.log("old serves " + JSON.stringify(true));
      setInterval(() => {}, 1000);`,
      );
      await said("old serves");
      const pids = () =>
        readFileSync(join(data, "apps", "bot", "data", "pids"), "utf8")
          .trim()
          .split("\n")
          .map(Number);
      await until(() => pids().length === 2, "the app of the old version", 5000);
      await Bun.sleep(300);
      expect(pids()).toHaveLength(2);
      expect(pids().map(runs)).toEqual([false, true]);
    },
    30_000,
  );
});

describe.skipIf(process.platform !== "darwin")("many apps and much output over an update", () => {
  it("20 apps through 20 updates, including an early and a late crash", async () => {
    const { said, child } = daemon(
      `
      import { readdirSync } from "node:fs";
      const count = () => readdirSync("/dev/fd").length;
      if (version === 3) replace(import.meta.path, ["4"]);
      const {call, next, plugin} = make();
      const ids = Array.from({length:20}, (_, i) => "bot" + i);
      if (version === 1) {
        say("idleFds",count());
        for (const id of ids) await call("apply", {command:["sleep", "55"]}, id);
      }
      if (version === 4) replace(import.meta.path, ["5"]);
      const pids = await Promise.all(ids.map(async id => (await call("status", {}, id)).status.pid));
      say("summary", {fds:count(), pids});
      if (version < 21) await next();
      await plugin.stopAll();
      await Bun.sleep(250);
      say("end", count());
      // Leftover referenced timers prevent natural exit.
      `,
      tempFolder(),
      "",
      true,
    );
    const start = await said<{ fds: number; pids: number[] }>("1 summary");
    const fds = [];
    for (const version of [2, ...Array.from({ length: 17 }, (_, i) => i + 5)]) {
      const now = await said<typeof start>(version + " summary");
      expect(now.pids).toEqual(start.pids);
      fds.push(now.fds);
    }
    expect(new Set(fds).size).toBe(1);
    expect(await said("21 end")).toEqual(await said("1 idleFds"));
    expect(start.pids.some(runs)).toBe(false);
    expect(await child.exited).toBe(0);
  }, 50_000);

  it("keeps every byte of fast numbered lines on both pipes", async () => {
    const data = tempFolder();
    const writer = join(data, "fast.ts");
    writeFileSync(
      writer,
      `import {writeSync, writeFileSync} from "node:fs";
      let longest = 0;
      for (let i=0; i<90000; ++i) {
        const now=performance.now();
        for(const [fd, id] of [[1,"A"],[2,"B"]]) writeSync(fd,id + String(i).padStart(7,"0") + "\\n");
        longest = Math.max(longest, performance.now()-now);
      }
      writeFileSync("delay",String(longest));`,
    );
    const { said, log } = daemon(
      `
      const {call, status, next} = make();
      if(version===1) await call("apply", {command:[bun, ${JSON.stringify(writer)}],restart:"never"});
      const log=data+"/apps/bot/logs/service.masked.log";
      if(version<6){
        while(readFileSync(log).length < (version*160000)) await Bun.sleep(1);
        await next();
      }
      while((await status()).state==="running") await Bun.sleep(10);
      say("end", await status());`,
      data,
    );
    const end = await said<ServiceStatus>("6 end");
    const lines = log().split("\n").slice(0, -1);
    const good = lines.filter((l) => /^[AB]\d{7}$/.test(l));
    const missingBytes = 1620000 - log().length;
    expect(end.lastExit?.code).toBe(0);
    for (const id of ["A", "B"])
      expect(good.filter((l) => l.startsWith(id)).findIndex((l, i) => Number(l.slice(1)) !== i)).toBe(-1);
    expect(missingBytes).toBe(0);
    expect(new Set(good).size).toBe(180000);
  }, 45_000);
});

describe.skipIf(process.platform === "win32")("an app has one owner until it ended", () => {
  it("does not leave the old app when exec fails", async () => {
    const { said, child } = daemon(`
      import { restartSoon } from ${JSON.stringify(join(import.meta.dirname, "../restart.ts"))};
      import { chmodSync } from "node:fs";
      const {call,status,plugin}=make();
      await call("apply",{command:["sleep","12"]});
      say("pid",(await status()).pid);
      restartSoon("darwin", msg=>say("error",msg),async()=>{
        await plugin.stopAll();
        chmodSync(import.meta.path,0o600);
      });`);
    const pid = await said<number>("1 pid");
    try {
      expect(await child.exited).toBe(0);
      expect(runs(pid)).toBe(false);
    } finally {
      if (runs(pid)) process.kill(pid, "SIGKILL");
    }
  }, 15_000);

  it("preserves the old generation if apply is interrupted by shutdown", async () => {
    const { said } = daemon(`
      const {call,plugin,status,next}=make();
      if(version===1){
        await call("apply",{command:["sleep","20"],env:{TOKEN:"${SECRET}"}});
        const applying=call("apply",{command:["sleep","20"],env:{TOKEN:"next-value"}}).catch(()=>false);
        await leave();
        await plugin.stopAll();
        say("committed",Boolean(await applying));
        replace(bun,[import.meta.path,"2"]);
      }
      say("status",await status());
      say("retry",(await call("start")).status);
      await plugin.stopAll();`);
    const status = await said("2 status");
    expect(status).toMatchObject({ state: "running" });
  }, 12_000);

  it("ends the apps of a parcel that it cannot read, closes its sockets, and lets a Job go on", async () => {
    const { said } = daemon(
      `
      import {createServer} from "node:net";
      import {spawn} from "node:child_process";
      import {closeSync,readdirSync} from "node:fs";
      import {listen} from ${JSON.stringify(join(import.meta.dirname, "../kept.ts"))};
      if(version===2){
        say("sockets",sockets());
        try{fstatSync(key);say("keyOpen",true)}catch{say("keyOpen",false)}
      }
      const {call,plugin,status,next}=make();
      if(version===1){
        await listen(createServer(),{port:0,host:"127.0.0.1"});
        const job=spawn("sleep",["20"],{detached:true,stdio:"ignore"});
        await call("apply",{command:["sleep","20"]});
        say("first",{app:(await status()).pid,job:job.pid});
        await next();
      }
      say("second",(await status()).pid);
      await plugin.stopAll();
      say("ended",true);`,
      tempFolder(),
      `
      const sockets=()=>readdirSync("/dev/fd").map(Number).filter(fd=>{
        try{return fd>2&&fstatSync(fd).isSocket()}catch{return false}
      }).length;
      const key=Number(process.env.KITSHN_PARCEL?.split(":")[1]);
      if(version===2){
        say("came",sockets());
        closeSync(parcel);
      }`,
    );
    const { app, job } = await said<{ app: number; job: number }>("1 first");
    expect([await said("2 came"), await said("2 sockets"), await said("2 keyOpen")]).toEqual([1, 0, false]);
    expect(await said("2 second")).not.toBe(app);
    expect([runs(app), runs(job)]).toEqual([false, true]);
    await said("2 ended");
  }, 12_000);

  it("follows an app without a log when the log does not open", async () => {
    const { said } = daemon(`
      import {renameSync,mkdirSync,rmdirSync,writeFileSync} from "node:fs";
      const file=data+"/apps/bot/logs/service.masked.log", dir=data+"/apps/bot/data/";
      if(version===2){
        renameSync(file,file+".save");
        mkdirSync(file);
      }
      const {call,plugin,status,next}=make();
      if(version===1){
        await call("apply",{command:${script("while [ ! -e go ]; do sleep 0.05; done; head -c 300000 /dev/zero; touch written; exec sleep 20")}});
        say("pid",(await status()).pid);
        await next();
      }
      if(version===2){
        // More than a pipe holds: it only gets out when somebody reads.
        writeFileSync(dir+"go","");
        for(let end=Date.now()+5000; !existsSync(dir+"written") && Date.now()<end;) await Bun.sleep(10);
        say("written",existsSync(dir+"written"));
        say("pid",(await status()).pid);
        rmdirSync(file);
        renameSync(file+".save",file);
        await next();
      }
      say("pid",(await status()).pid);
      await plugin.stopAll();
      say("ended",true);`);
    const pid = await said<number>("1 pid");
    expect(await said("2 written")).toBe(true);
    expect([await said<number>("2 pid"), await said<number>("3 pid")]).toEqual([pid, pid]);
    await said("3 ended");
    expect(runs(pid)).toBe(false);
  }, 15_000);
});

describe.skipIf(process.platform === "win32")("the output of an app", () => {
  it("keeps an app's pipes when setup takes more than the socket deadline", async () => {
    const { said, log } = daemon(`
      import { writeFileSync } from "node:fs";
      process.on("unhandledRejection",error=>say("readerError",error.code));
      if(version===2){
        await Bun.sleep(10300);
        writeFileSync(data+"/apps/bot/data/go","");
        await Bun.sleep(200);
      }
      const {call,plugin,status,next}=make();
      if(version===1){
        await call("apply",{command:${script('trap "touch broken; exit 1" PIPE; echo first; while [ ! -e go ]; do sleep 0.05; done; echo second || touch broken; exec sleep 10')},restart:"never"});
        while(!readFileSync(data+"/apps/bot/logs/service.masked.log").length)await Bun.sleep(10);
        await next();
      }
      await Bun.sleep(300);
      say("broken",existsSync(data+"/apps/bot/data/broken"));
      say("status",await status());
      await plugin.stopAll().catch(()=>{});`);
    const status = await said<ServiceStatus>("2 status");
    expect(status.state).toBe("running");
    expect(log()).toBe("first\nsecond\n");
  }, 20_000);

  it("cuts a log without a line break, such as a progress bar", async () => {
    const { said, log } = daemon(`
      import {writeFileSync} from "node:fs";
      const {call,status}=make();
      await call("apply",{command:${script('while [ ! -e go ]; do sleep 0.01; done; printf "new"')},restart:"never"});
      writeFileSync(data+"/apps/bot/logs/service.masked.log","50%\\r".repeat(600*1024));
      writeFileSync(data+"/apps/bot/data/go","");
      while((await status()).state==="running") await Bun.sleep(5);
      say("end",true);`);
    await said("1 end");
    expect(log().length).toBeGreaterThanOrEqual(1024 * 1024);
    expect(log().length).toBeLessThanOrEqual(1024 * 1024 + 3);
    expect(log().endsWith("50%\rnew")).toBe(true);
  }, 10_000);

  it("retains a whole line starting exactly 1 MiB before the new end", async () => {
    const { said, log } = daemon(`
      import {writeFileSync} from "node:fs";
      const {call,plugin,status}=make();
      await call("apply",{command:${script('while [ ! -e go ]; do sleep 0.01; done; printf "z"')}});
      const file=data+"/apps/bot/logs/service.masked.log";
      const MiB=1024*1024;
      writeFileSync(file,"x".repeat(MiB)+"\\n"+"y".repeat(MiB-2)+"\\n");
      writeFileSync(data+"/apps/bot/data/go","");
      while((await status()).state==="running") await Bun.sleep(5);
      say("end",true);`);
    await said("1 end");
    expect(log().length).toBe(1024 * 1024);
  }, 10_000);
});

describe.skipIf(process.platform === "win32")("the switch", () => {
  // Only macOS tells how much a pipe holds.
  it.skipIf(process.platform !== "darwin")(
    "accounts for bytes still in both pipes and excludes them from other children",
    async () => {
      const data = tempFolder();
      const writer = join(data, "writer.ts");
      writeFileSync(
        writer,
        `import {existsSync,writeFileSync,writeSync} from "node:fs";
      writeSync(1,"ready\\n");
      for(let end=Date.now()+5000; !existsSync("go") && Date.now()<end;) await Bun.sleep(1);
      writeSync(1,Buffer.alloc(8000,65));writeSync(2,Buffer.alloc(9000,66));
      writeFileSync("sent","");
      for(let end=Date.now()+5000; !existsSync("end") && Date.now()<end;) await Bun.sleep(10);`,
      );
      const { said, log } = daemon(
        `
      import {readdirSync,writeFileSync} from "node:fs";
      const file=data+"/apps/bot/logs/service.masked.log", dir=data+"/apps/bot/data/";
      const pending=()=>readdirSync("/dev/fd").map(Number).flatMap(fd=>{
          try { const st=fstatSync(fd); if(fd>2 && st.isFIFO() && st.size>0) return [st.size]; } catch{}
          return [];
        });
      if(version===2) {
        // Identify the two known writes, excluding the runtime’s own wake-up pipe.
        say("pipeSizes",pending().filter(size => size===8000 || size===9000));
        const cmd = [bun,"-e", "const {readdirSync,fstatSync}=require('node:fs'); console.log(JSON.stringify([(" + pending.toString() + ")(),!!process.env.KITSHN_PARCEL,!!process.env.TOKEN]))"];
        const report = Bun.spawnSync(cmd,{env:{...process.env}});
        say("defaultEnv",JSON.parse(Bun.spawnSync(cmd).stdout.toString()));
        say("other",JSON.parse(report.stdout.toString()));
      }
      const {call,status,next}=make();
      if(version===1){
        await call("apply",{command:[bun,${JSON.stringify(writer)}],env:{TOKEN:"${SECRET}"},secretKeys:["TOKEN"]});
        while(!readFileSync(file).length)await Bun.sleep(1);
        writeFileSync(dir+"go","");
        for(let end=Date.now()+2000; !existsSync(dir+"sent") && Date.now()<end;) Bun.sleepSync(1);
        say("sent",existsSync(dir+"sent"));
        say("spooled",readFileSync(file).length);
        await next();
      }
      writeFileSync(dir+"end","");
      while((await status()).state==="running")await Bun.sleep(10);
      say("end",true);`,
        data,
      );
      await said("2 end");
      const sizes = await said<number[]>("2 pipeSizes");
      const spooled = await said<number>("1 spooled");
      expect(await said("1 sent")).toBe(true);
      expect(await said("2 other")).toEqual([[], false, false]);
      expect(spooled + sizes.reduce((a, b) => a + b, 0)).toBe(17006);
      expect(log().length).toBe(17006);
    },
    10_000,
  );

  it("does not abandon a stop on a crash just after the TERM", async () => {
    const { said } = daemon(`
      const {call,status,next}=make();
      if(version===1){
        await call("apply",{command:${script('trap "" TERM; echo ready; exec sleep 18')},restart:"always"});
        while(!readFileSync(data+"/apps/bot/logs/service.masked.log").length)await Bun.sleep(5);
        await next();
      }
      if(version===2){
        void call("stop");
        await Bun.sleep(100);
        say("during",await call("status"));
        replace(import.meta.path,["3"]);
      }
      await Bun.sleep(5300);
      say("after",await call("status"));`);
    const after = await said<{ status: ServiceStatus }>("3 after");
    expect(after.status.pid).toBeNull();
  }, 12_000);

  it("keeps inherited exit codes amid new Bun children", async () => {
    const { said } = daemon(`
      import {writeFileSync} from "node:fs";
      const {call,next}=make();
      const ids=Array.from({length:20},(_,i)=>"job"+i);
      if(version===1){
        for(const [i,id] of ids.entries())await call("apply",{command:["sh","-c","while [ ! -e go ]; do sleep 0.1; done; exit "+(i+1)],restart:"never"},id);
        await next();
      }
      for(const id of ids)writeFileSync(data+"/apps/"+id+"/data/go","");
      for(let i=0;i<40;i++)await Bun.spawn(["true"]).exited;
      await Bun.sleep(500);
      say("codes",await Promise.all(ids.map(async id=>(await call("status",{},id)).status.lastExit?.code)));`);
    expect(await said("2 codes")).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  }, 12_000);
});

it.skipIf(process.platform === "win32")(
  "distinguishes a stop, a removal and a restart as an update begins",
  async () => {
    const { said } = daemon(`
    const {call,plugin,next}=make();
    if(version===1){
      for(const id of ["keep","drop","restart"])await call("apply",{command:["sleep","25"],env:{TOKEN:"${SECRET}"}},id);
      await call("stop",{},"restart");
      const a=call("stop",{},"keep"),b=call("remove",{},"drop");
      await call("start",{},"restart");
      say("pid",(await call("status",{},"restart")).status.pid);
      await leave();
      await plugin.stopAll();
      await Promise.all([a,b]);
      replace(bun,[import.meta.path,"2"]);
    }
    say("kept",await call("status",{},"keep"));
    say("removed",await call("status",{},"drop"));
    say("pid",(await call("status",{},"restart")).status.pid);
    say("resumed",(await call("start",{},"keep")).status.state);
    await plugin.stopAll();
    say("done",true);`);
    await said("2 done");
    expect(await said("2 pid")).toEqual(await said("1 pid"));
    expect(await said("2 kept")).toMatchObject({ status: { state: "stopped" }, service: { running: false } });
    expect(await said("2 removed")).toMatchObject({ status: { state: "stopped" }, service: null });
    expect(await said("2 resumed")).toBe("running");
  },
  15_000,
);
