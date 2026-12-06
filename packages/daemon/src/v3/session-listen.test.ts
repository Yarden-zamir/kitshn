import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionListen } from "./daemon.ts";
import { tempFolder } from "./testkit.ts";

describe("sessionListen (K-637)", () => {
  it("listens on a loopback port on every platform, the same one across starts", async () => {
    // cloudflared refuses a WebSocket upgrade to a unix: origin, so a socket file would refuse every Session.
    const data = tempFolder();
    const first = await sessionListen(data);
    expect(first).toEqual({ port: expect.any(Number) });
    expect(Number(readFileSync(join(data, "session-port"), "utf8"))).toBe((first as { port: number }).port);
    expect(await sessionListen(data)).toEqual(first);
  });
});
