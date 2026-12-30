// K-603: the exchange of cloudflared below the real systemd or launchd, with the real downloads. It uses the names of the
// real tunnel service, so it runs only where `KITSHN_REAL_SERVICE` is set, on the runners of GitHub. A stand-in: Cloudflare.
// The tunnel dials a closed port, and "comes up" means that cloudflared itself answers on its metrics port.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CLOUDFLARED } from "../cloudflared-pin.ts";
import * as service from "../service.ts";
import { CloudflaredRenewal, installCloudflared } from "./cloudflared.ts";
import { bunRunner } from "./run.ts";
import { tempFolder } from "./testkit.ts";
import { runRestart, serviceTunnelWatch } from "./tunnel-watchdog.ts";

const platform = process.platform as "linux" | "darwin";
const OLD = {
  version: "2026.12.0",
  sha256: {
    linux: "55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef",
    darwin: "898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60",
  },
};
const CALM = { ready: true, open: false };

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

describe.skipIf(!process.env["KITSHN_REAL_SERVICE"])("the cloudflared of a real tunnel service", () => {
  it("takes the version that kitshn names, and brings it back after one that does not start", async () => {
    const [data, uid] = [tempFolder(), service.ownUid()];
    const unit = service.pathsFor(platform, process.env).tunnelService;
    if (existsSync(unit))
      throw new Error("This computer has a kitshn tunnel, so this test does not run here.");
    const watch = serviceTunnelWatch(platform, unit, uid, bunRunner);
    const logs: string[] = [];
    const port = await freePort();
    /** The version that the program behind the service says itself. */
    const runs = async () => {
      const answer = await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(1000) })
        .then((response) => response.text())
        .catch(() => "");
      return /^build_info\{.*\bversion="([^"]+)"/m.exec(answer)?.[1] ?? null;
    };
    const daemon = (get?: () => Promise<Response>) =>
      new CloudflaredRenewal({
        platform,
        arch: process.arch,
        paths: { data },
        runner: bunRunner,
        log: (line) => logs.push(line),
        stop: watch.stop,
        restart: watch.restart,
        ready: async () => (await runs()) !== null,
        waitMs: 40_000,
        ...(get ? { get } : {}),
      });
    const pinned = service.cloudflaredUrl(platform, process.arch);
    const names = vi.spyOn(service, "cloudflaredUrl");
    onTestFinished(() => names.mockRestore());

    // A machine with an older cloudflared.
    names.mockReturnValue({
      ...pinned,
      url: pinned.url.replace(CLOUDFLARED.version, OLD.version),
      sha256: OLD.sha256[platform],
    });
    await installCloudflared(platform, process.arch, data, bunRunner);
    const file = join(data, "cloudflared");
    const token = join(data, "tunnel-token");
    const parts = { a: "0".repeat(32), t: crypto.randomUUID(), s: Buffer.alloc(32).toString("base64") };
    writeFileSync(token, Buffer.from(JSON.stringify(parts)).toString("base64"), { mode: 0o600 });
    mkdirSync(join(data, "Library", "Logs"), { recursive: true });
    mkdirSync(dirname(unit), { recursive: true });
    const args = ["--metrics", `127.0.0.1:${port}`, "--edge", "127.0.0.1:1", "--protocol", "http2"];
    const commands = service.tunnelCommands(platform, unit, uid);
    onTestFinished(async () => {
      await runRestart(bunRunner, { steps: commands.stop, fallback: [] });
      await Bun.file(unit).delete();
    });
    writeFileSync(unit, service.tunnelServiceFile(platform, file, token, process.env, args, data));
    expect(await runRestart(bunRunner, { steps: commands.start, fallback: [] })).toEqual({
      ok: true,
      output: "",
    });
    await vi.waitFor(async () => expect(await runs()).toBe(OLD.version), { timeout: 30_000, interval: 200 });

    names.mockReturnValue(pinned);
    expect(daemon().due(CALM)).toBe(true);
    await daemon().run();
    expect(logs).toEqual(["the tunnel runs the cloudflared of this kitshn now"]);
    expect(await runs()).toBe(CLOUDFLARED.version);
    expect(daemon().due(CALM)).toBe(false);
    const good = readFileSync(file);

    // The next version is a file with the right SHA-256 that ends at once.
    const broken = "#!/bin/sh\nexit 1\n";
    names.mockReturnValue({
      url: "https://example.com/cloudflared",
      archive: false,
      sha256: createHash("sha256").update(broken).digest("hex"),
    });
    expect(daemon().due(CALM)).toBe(true);
    await daemon(async () => new Response(broken)).run();
    expect(logs[1]).toContain("so the one before is back until the next version");
    expect(await runs()).toBe(CLOUDFLARED.version);
    expect(readFileSync(file).equals(good)).toBe(true);
    expect(daemon().due(CALM)).toBe(false);
    expect(
      readdirSync(data)
        .filter((name) => name.startsWith("cloudflared"))
        .toSorted(),
    ).toEqual(["cloudflared", "cloudflared.json"]);
  }, 240_000);
});
