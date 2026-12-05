import { describe, expect, it } from "vitest";
import { chooseMetricsPort } from "./pin.ts";
import { tunnelServiceFile } from "./service.ts";
describe("the tunnel's edge pin (K-632)", () => {
  it("moves the metrics port only when the tunnel does not run and the port is busy", async () => {
    const choose = (kept: number | null, running: boolean, free: boolean) =>
      chooseMetricsPort(
        kept,
        running,
        async () => free,
        async () => 50000,
      );
    expect(await choose(40000, true, false)).toBe(40000);
    expect(await choose(40000, false, true)).toBe(40000);
    expect(await choose(40000, false, false)).toBe(50000);
    expect(await choose(null, true, false)).toBe(50000);
  });
  it("puts the metrics port and the pin into the tunnel service of each platform", () => {
    const pin = ["--metrics", "127.0.0.1:49152", "--edge", "198.41.192.7:7844", "--protocol", "http2"];
    expect(tunnelServiceFile("linux", "/c", "/t", {}, pin)).toContain(
      '"/c" --no-autoupdate tunnel --metrics 127.0.0.1:49152 --edge 198.41.192.7:7844 --protocol http2 run --token-file "/t"',
    );
    expect(tunnelServiceFile("darwin", "/c", "/t", {}, pin)).toContain(
      "<string>--edge</string><string>198.41.192.7:7844</string>",
    );
    expect(tunnelServiceFile("win32", "C:\\c.exe", "C:\\k\\t", { USERNAME: "ya" }, pin)).toContain(
      "tunnel --metrics 127.0.0.1:49152 --edge 198.41.192.7:7844 --protocol http2 run",
    );
  });
});
