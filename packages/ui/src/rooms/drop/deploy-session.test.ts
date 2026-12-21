// @vitest-environment node
import { it, expect, vi } from "vitest";
import { encodeFrame, type CardId } from "@kitshn/core/client";
import { watchSessions } from "../../lib/route-activity.ts";
import { deployBundle } from "./deploy.ts";

await vi.mock("../../lib/op-passkey.ts", () => ({
  callPluginOpWithPasskey: async () => ({
    ok: true,
    data: { kind: "session", placeId: "studio", jobId: "job", pass: "p".repeat(43) },
  }),
}));

it("the actual drop handshake only certifies a transfer", async () => {
  const seen = vi.fn();
  const watch = vi.fn(() => seen);
  const stop = watchSessions(watch);
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage!: (event: { data: string | ArrayBuffer }) => void;
    constructor() {
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: "nonce", nonce: "n" }) }));
    }
    send(data: unknown) {
      if (typeof data !== "string") return;
      queueMicrotask(() => {
        this.onmessage({ data: JSON.stringify({ type: "ready" }) });
        this.onmessage({
          data: encodeFrame({ channel: "exit", stream: 0, code: 0, signal: null }).slice().buffer,
        });
      });
    }
    close() {}
  }
  vi.stubGlobal("window", { location: { protocol: "https:", host: "example.test" } });
  vi.stubGlobal("WebSocket", Socket);
  try {
    await deployBundle("card" as CardId, {}, new Blob(["fixture"]));
    expect(watch).toHaveBeenCalledWith("studio", "transfer");
    expect(seen).toHaveBeenCalledWith({ outcome: "reached" });
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});
