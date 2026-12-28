import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as service from "../service.ts";
import { CloudflaredRenewal, installCloudflared } from "./cloudflared.ts";
import { fakeRunner, tempFolder } from "./testkit.ts";

const NEW = "the new cloudflared";
const sha256 = createHash("sha256").update(NEW).digest("hex");

/** A machine whose tunnel runs `cloudflared`. `works`: whether the tunnel comes up with a file of this content. */
function machine(platform: service.Platform, works: (content: string) => boolean, served = NEW) {
  const data = tempFolder();
  const url = vi
    .spyOn(service, "cloudflaredUrl")
    .mockReturnValue({ url: "https://x/c", archive: false, sha256 });
  onTestFinished(() => url.mockRestore());
  const file = join(data, platform === "win32" ? service.WINDOWS_CLOUDFLARED : "cloudflared");
  writeFileSync(file, "the old one");
  const content = () => readFileSync(file, "utf8");
  const steps: string[] = [];
  const logs: string[] = [];
  let runs = content();
  const daemon = () =>
    new CloudflaredRenewal({
      platform,
      arch: "x64",
      paths: { data },
      runner: fakeRunner().runner,
      log: (line) => logs.push(line),
      stop: async () => steps.push("stop"),
      restart: async () => {
        steps.push("restart");
        runs = content();
        return { ok: true, output: "" };
      },
      ready: async () => works(runs),
      get: async () => new Response(served),
      waitMs: 30,
    });
  return { data, daemon, content, steps, logs };
}

it("takes the version that kitshn names once, while the tunnel works, and never without its SHA-256", async () => {
  const { data, daemon, content, steps } = machine("linux", () => true);
  const renewal = daemon();
  expect(renewal.due(false)).toBe(false);
  expect(renewal.due(true)).toBe(true);
  await renewal.run();
  expect([content(), steps]).toEqual([NEW, ["restart"]]);
  expect(readdirSync(data).toSorted()).toEqual(["cloudflared", "cloudflared.json"]);
  // Also after a restart of the daemon.
  expect(daemon().due(true)).toBe(false);

  const other = machine("linux", () => true, "something else");
  const waits = other.daemon();
  await waits.run(0);
  expect([other.content(), other.steps]).toEqual(["the old one", []]);
  expect(other.logs.join()).toContain("is not the file that kitshn expects");
  // It tries again later, and not at each look.
  expect([waits.due(true, 60_000), waits.due(true, 2 * 60 * 60_000)]).toEqual([false, true]);
  await expect(
    installCloudflared("linux", "x64", tempFolder(), fakeRunner().runner, async () => new Response("other")),
  ).rejects.toThrow("not the file");
});

it("brings the one before back when the tunnel does not come up, and does not try that version again", async () => {
  const { data, daemon, content, steps, logs } = machine("win32", (runs) => runs !== NEW);
  await daemon().run();
  expect(content()).toBe("the old one");
  expect(steps).toEqual(["stop", "restart", "stop", "restart"]);
  expect(logs.join()).toContain("the one before is back");
  expect(existsSync(`${join(data, service.WINDOWS_CLOUDFLARED)}.old`)).toBe(false);
  expect(daemon().due(true)).toBe(false);
});

it.each([
  ["works", true, NEW],
  ["does not", false, "the old one"],
])("goes on after a stop in the middle, when the new one %s", async (_, good, stays) => {
  const { data, daemon, content } = machine("linux", (runs) => good || runs !== NEW);
  writeFileSync(join(data, "cloudflared.old"), "the old one");
  writeFileSync(join(data, "cloudflared"), NEW);
  writeFileSync(join(data, "cloudflared.json"), JSON.stringify({ sha256, state: "trying" }));
  const renewal = daemon();
  // The tunnel can be down because of it.
  expect(renewal.due(false)).toBe(true);
  if (!good) await vi.waitFor(() => expect(renewal.due(false)).toBe(true));
  await renewal.run();
  expect(content()).toBe(stays);
  expect(daemon().due(true)).toBe(false);
});
