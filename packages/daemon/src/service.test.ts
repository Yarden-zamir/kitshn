import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempFolder } from "./v3/testkit.ts";
import {
  capLogFile,
  cloudflaredUrl,
  expectedHash,
  pathsFor,
  releaseAsset,
  releaseFiles,
  serviceCommands,
  serviceFile,
  serviceLogs,
  serviceRestart,
  windowsElevated,
  tunnelCommands,
  tunnelServiceFile,
  tunnelStateOf,
  versionJson,
} from "./service.ts";

describe("daemon service (K-601)", () => {
  it("keeps the tokens in the user's config folder", () => {
    expect(pathsFor("linux", {}, "/home/u").config).toBe("/home/u/.config/kitshn/machine.json");
    expect(pathsFor("linux", { XDG_CONFIG_HOME: "/x" }, "/home/u").service).toBe(
      "/x/systemd/user/kitshn.service",
    );
    expect(pathsFor("darwin", {}, "/Users/u").service).toBe(
      "/Users/u/Library/LaunchAgents/com.kitshn.daemon.plist",
    );
    expect(pathsFor("linux", { XDG_RUNTIME_DIR: "/x" }, "/home/u", 7).socket).toBe("/x/kitshn/kitshn.sock");
    expect(pathsFor("linux", {}, "/home/u", 7).socket).toBe("/run/user/7/kitshn/kitshn.sock");
    expect(pathsFor("darwin", {}, "/Users/u").socket).toBe(
      "/Users/u/Library/Application Support/kitshn/kitshn.sock",
    );
    // K-621, K-623: a pipe per user, and the user's local app data.
    const windows = pathsFor(
      "win32",
      { LOCALAPPDATA: "C:\\Users\\Ya\\AppData\\Local", USERNAME: "Ya" },
      "C:\\Users\\Ya",
    );
    expect(windows.config).toBe("C:\\Users\\Ya\\AppData\\Local\\kitshn\\machine.json");
    expect(windows.socket).toBe("\\\\.\\pipe\\kitshn-ya");
    expect(windows.sharedSocket).toBe("");
  });

  it("refuses an elevated Windows window, whose tasks the user could not start (K-622)", () => {
    expect(windowsElevated("Mandatory Label\\High Mandatory Level   Label   S-1-16-12288")).toBe(true);
    expect(windowsElevated("Mandatory Label\\Medium Mandatory Level Label   S-1-16-8192")).toBe(false);
  });

  it("restarts the daemon after every exit", () => {
    expect(serviceFile("linux", "/home/u/.local/bin/kitshn")).toContain(
      'ExecStart="/home/u/.local/bin/kitshn" run',
    );
    expect(serviceFile("linux", "/b")).toContain("Restart=always");
    // launchd starts the launcher, which stays the same across updates, so it never pins the daemon itself.
    expect(serviceFile("darwin", "/b/kitshn", {}, "/Users/a&b")).toContain(
      "<array><string>/Users/a&amp;b/Library/Application Support/kitshn/launch/kitshn</string><string>run</string></array>",
    );
    // K-622: a task of the user at logon, started again every 5 minutes, with no window.
    const task = serviceFile("win32", "C:\\k\\kitshn.exe", { USERDOMAIN: "PC", USERNAME: "ya" });
    expect(task).toContain("<UserId>PC\\ya</UserId>");
    expect(task).toContain("<Interval>PT5M</Interval>");
    expect(task).toContain(
      "<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>",
    );
    // The repetition of a logon trigger starts only at the next logon; the time trigger repeats from now on.
    expect(task).toMatch(
      /<TimeTrigger>\s*<StartBoundary>[^<]+<\/StartBoundary>\s*<Enabled>true<\/Enabled>\s*<Repetition><Interval>PT5M</,
    );
    expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(task).toContain(
      "<Command>conhost.exe</Command><Arguments>--headless &quot;C:\\k\\kitshn.exe&quot; run</Arguments>",
    );
    expect(serviceCommands("win32", "C:\\t.xml", -1).start[0]).toEqual([
      "schtasks",
      "/Create",
      "/TN",
      "\\kitshn\\daemon",
      "/XML",
      "C:\\t.xml",
      "/F",
    ]);
    expect(serviceCommands("linux", "/f", 1000).start.at(-1)).toEqual([
      "systemctl",
      "--user",
      "enable",
      "--now",
      "kitshn.service",
    ]);
  });

  it("runs the tunnel as its own service, with the token in a file (K-603)", () => {
    expect(pathsFor("linux", {}, "/home/u").tunnelService).toBe(
      "/home/u/.config/systemd/user/kitshn-tunnel.service",
    );
    const unit = tunnelServiceFile("linux", "/d/cloudflared", "/d/tunnel-token");
    expect(unit).toContain("TimeoutStopSec=10");
    expect(unit).toContain('--token-file "/d/tunnel-token"');
    expect(unit).toContain("Restart=always");
    expect(tunnelServiceFile("darwin", "/d/cloudflared", "/d/t")).toContain(
      "<string>--token-file</string><string>/d/t</string>",
    );
    // K-622: its own task, config and a free metrics port, so it never clashes with another cloudflared.
    const task = tunnelServiceFile(
      "win32",
      "C:\\k\\cloudflared.exe",
      "C:\\k\\tunnel-token",
      { USERNAME: "ya" },
      ["--metrics", "127.0.0.1:49152"],
    );
    expect(task).toContain("--config &quot;C:\\k\\cloudflared.yml&quot;");
    expect(task).toContain("tunnel --metrics 127.0.0.1:49152 run");
    expect(task).toContain("--token-file &quot;C:\\k\\tunnel-token&quot;");
    expect(tunnelCommands("win32", "C:\\t.xml", -1).start[0]?.argv).toContain("\\kitshn\\tunnel");
  });
  it("reads the tunnel state from its service manager (K-605)", () => {
    expect(tunnelStateOf("linux", "active\n")).toBe("running");
    expect(tunnelStateOf("linux", "activating\n")).toBe("starting");
    expect(tunnelStateOf("linux", "failed\n")).toBe("stopped");
    expect(tunnelStateOf("darwin", "com.kitshn.tunnel = {\n\tstate = running\n")).toBe("running");
    expect(tunnelStateOf("darwin", "")).toBe("stopped");
    expect(tunnelStateOf("win32", '"kitshn-cloudflared.exe","4242","Console","1","30,000 K"\r\n')).toBe(
      "running",
    );
    expect(tunnelStateOf("win32", "INFO: No tasks are running which match the specified criteria.\r\n")).toBe(
      "stopped",
    );
  });

  it("downloads the cloudflared of the platform", () => {
    expect(cloudflaredUrl("linux", "arm64").url).toMatch(/cloudflared-linux-arm64$/);
    expect(cloudflaredUrl("darwin", "x64")).toMatchObject({ archive: true });
    expect(() => cloudflaredUrl("linux", "ia32")).toThrow();
    expect(cloudflaredUrl("win32", "x64").url).toMatch(/cloudflared-windows-amd64\.exe$/);
    expect(() => cloudflaredUrl("win32", "arm64")).toThrow("no cloudflared for windows");
    for (const os of ["linux", "darwin"] as const)
      expect(cloudflaredUrl(os, "arm64")).toMatchObject({
        url: expect.stringMatching(/\/download\/\d{4}\.\d+\.\d+\//),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
  });

  it("finds the daemon of a release and its hash in SHA256SUMS (K-617)", () => {
    expect(releaseAsset("linux", "arm64")).toBe("kitshn-linux-arm64");
    expect(() => releaseAsset("linux", "ia32")).toThrow();
    expect(releaseAsset("win32", "x64")).toBe("kitshn-windows-x64.exe");
    expect(() => releaseAsset("win32", "arm64")).toThrow();
    const sums = `${"a".repeat(64)}  kitshn-linux-arm64\n${"b".repeat(64)} *kitshn.mjs\n`;
    expect(expectedHash(sums, "kitshn-linux-arm64")).toBe("a".repeat(64));
    expect(expectedHash(sums, "kitshn.mjs")).toBe("b".repeat(64));
    expect(expectedHash(sums, "kitshn-linux-x64")).toBeNull();
  });

  it("waits for release files that are not uploaded yet, and gives up after its tries (K-617)", async () => {
    const waits: Array<number> = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    // The workflow uploads the daemon after the Worker goes live: two 404 answers, then the file.
    let misses = 2;
    const late = async (url: string) =>
      url.endsWith("/kitshn-linux-arm64.gz") && misses-- > 0
        ? new Response("Not Found", { status: 404 })
        : new Response(url);
    const logged: Array<string> = [];
    const log = (line: string) => logged.push(line);
    const files = await releaseFiles("a".repeat(12), ["SHA256SUMS", "kitshn-linux-arm64.gz"], log, {
      fetch: late,
      sleep,
    });
    if (!files.ok) throw new Error(files.reason);
    expect(await files.responses[1]?.text()).toMatch(/edge-a{12}\/kitshn-linux-arm64\.gz$/);
    expect(waits).toHaveLength(2);
    // Each wait says what it waits for, so a stuck-looking update has a reason in the daemon log.
    expect(logged[0]).toContain("kitshn-linux-arm64.gz (HTTP 404)");

    const never = async () => new Response("Not Found", { status: 404 });
    const missing = await releaseFiles("a".repeat(12), ["kitshn-linux-arm64.gz"], log, {
      fetch: never,
      sleep,
    });
    expect(missing).toMatchObject({
      ok: false,
      reason: expect.stringContaining("kitshn-linux-arm64.gz (HTTP 404)"),
    });

    // The download address answers 504 while the GitHub API works, as on 2026-11-08.
    const api = "https://api.github.com/repos/Yarden-zamir/kitshn/releases";
    const viaApi = async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://github.com/")) return new Response("Gateway Timeout", { status: 504 });
      if (url === `${api}/tags/edge-${"a".repeat(12)}`)
        return Response.json({ assets: [{ name: "SHA256SUMS", url: `${api}/assets/7` }] });
      const accept = new Headers(init?.headers).get("accept");
      return url === `${api}/assets/7` && accept === "application/octet-stream"
        ? new Response("sums")
        : new Response("Not Found", { status: 404 });
    };
    const through = await releaseFiles("a".repeat(12), ["SHA256SUMS"], log, { fetch: viaApi, sleep });
    if (!through.ok) throw new Error(through.reason);
    expect(await through.responses[0]?.text()).toBe("sums");
    const unlisted = await releaseFiles("a".repeat(12), ["kitshn-linux-arm64.gz"], log, {
      fetch: viaApi,
      sleep,
    });
    expect(unlisted).toMatchObject({
      ok: false,
      reason: expect.stringContaining("HTTP 504, and the GitHub API lists no"),
    });
  });
  it("names itself kitshn 2 and its protocol in one stable JSON line, so tools can tell it from KitSHn 1 (K-1714, K-724)", () => {
    expect(JSON.parse(versionJson("edge-abc", "2.1.0", 2))).toEqual({
      product: "kitshn",
      generation: 2,
      version: "edge-abc",
      protocol: "2.1.0",
    });
  });
});

describe("service logs and restart", () => {
  it("logs both macOS LaunchAgents to ~/Library/Logs", () => {
    const daemon = serviceFile("darwin", "/b/kitshn", {}, "/Users/u");
    expect(daemon).toContain(
      "<key>StandardOutPath</key><string>/Users/u/Library/Logs/kitshn-daemon.log</string>",
    );
    expect(daemon).toContain(
      "<key>StandardErrorPath</key><string>/Users/u/Library/Logs/kitshn-daemon.log</string>",
    );
    expect(tunnelServiceFile("darwin", "/d/cloudflared", "/d/t", {}, [], "/Users/u")).toContain(
      "<key>StandardErrorPath</key><string>/Users/u/Library/Logs/kitshn-tunnel.log</string>",
    );
    expect(pathsFor("darwin", {}, "/Users/u").tunnelLog).toBe("/Users/u/Library/Logs/kitshn-tunnel.log");
  });

  it("moves a log past the cap to .1 and empties it in place, so launchd keeps writing to the same file", () => {
    const file = join(tempFolder(), "kitshn-daemon.log");
    writeFileSync(file, "x".repeat(20));
    expect(capLogFile(file, 100)).toBe(false);
    expect(capLogFile(file, 10)).toBe(true);
    expect(readFileSync(`${file}.1`, "utf8")).toBe("x".repeat(20));
    expect(readFileSync(file, "utf8")).toBe("");
    expect(capLogFile(join(tempFolder(), "missing.log"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "restarts the daemon of a Mac, and loads its service file again only when launchd refuses to run it",
    () => {
      const folder = tempFolder();
      const log = join(folder, "log");
      const tool = (name: string, script: string) =>
        writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      tool("sleep", "");
      /** `state`: what launchd says after `kickstart`; null: the service is not loaded. */
      const restart = (state: string | null, plutil = "exit 0") => {
        rmSync(log, { force: true });
        tool("plutil", plutil);
        // `kickstart` says 0 also for a program that launchd refuses. `bootstrap` fails while the old one ends.
        tool(
          "launchctl",
          `echo "$@" >> '${log}'
case $1 in
  print) ${state === null ? "exit 113" : `echo "${state}"`} ;;
  bootstrap) [ "$(grep -c bootstrap '${log}')" -gt 2 ] ;;
esac`,
        );
        const steps = serviceRestart("darwin", "/a b.plist", 501);
        // The daemon ends the command that asked for its restart, so the step goes on without it.
        expect(steps).toEqual([{ argv: expect.anything(), mayFail: false, alone: true }]);
        const [program = "", ...args] = steps[0]!.argv;
        spawnSync(program, args, { env: { PATH: `${folder}:/usr/bin:/bin` } });
        return readFileSync(log, "utf8").trim().split("\n").slice(2);
      };
      const load = "bootstrap gui/501 /a b.plist";
      const again = ["bootout gui/501/com.kitshn.daemon", load, load, load];
      const refused = "state = spawn scheduled; last exit code = 78: EX_CONFIG";
      expect(restart(refused)).toEqual(again);
      expect(restart(null)).toEqual(again);
      // The program runs, or launchd starts it again by itself.
      expect(restart("state = running; last exit code = 78: EX_CONFIG")).toEqual([]);
      expect(restart("state = spawn scheduled; last exit code = 1")).toEqual([]);
      expect(restart(refused, "exit 1")).toEqual([]);
    },
  );

  it("restarts the daemon with systemctl and Task Scheduler elsewhere", () => {
    expect(serviceRestart("linux", "/u", 1000).map((step) => step.argv)).toEqual([
      ["systemctl", "--user", "restart", "kitshn.service"],
    ]);
    const windows = serviceRestart("win32", "C:\\t.xml", -1, "C:\\k\\kitshn.exe");
    expect(windows.map((step) => step.argv[1])).toEqual(["/End", "-NoProfile", "/Run"]);
    expect(windows.at(-1)?.mayFail).toBe(false);
  });

  it("shows logs from the journal on Linux and from the log files elsewhere", () => {
    const options = { tunnel: false, follow: true, lines: 50 };
    expect(serviceLogs("linux", pathsFor("linux", {}, "/home/u"), { ...options, tunnel: true })).toEqual({
      argv: ["journalctl", "--user", "-u", "kitshn-tunnel.service", "-n", "50", "--no-pager", "-f"],
    });
    expect(serviceLogs("darwin", pathsFor("darwin", {}, "/Users/u"), options)).toEqual({
      argv: ["tail", "-n", "50", "-F", "/Users/u/Library/Logs/kitshn-daemon.log"],
    });
    const windows = pathsFor("win32", { LOCALAPPDATA: "C:\\L", USERNAME: "ya" }, "C:\\Users\\ya");
    const command = serviceLogs("win32", windows, options);
    expect("argv" in command && command.argv.at(-1)).toBe(
      "Get-Content -LiteralPath 'C:\\L\\kitshn\\daemon.log' -Tail 50 -Wait",
    );
    expect(serviceLogs("win32", windows, { ...options, tunnel: true })).toEqual({
      reason: "the tunnel keeps no log file on Windows.",
    });
  });
});
