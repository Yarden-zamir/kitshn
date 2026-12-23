import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SiteRecovery } from "./SiteRecovery.tsx";
import type { callPluginOp } from "../lib/plugin-op.ts";
import type { DropOps } from "./drop/types.ts";

it("refreshes an unlocked deployment after an action and relocks on proof expiry without a prompt", async () => {
  const locked = { state: "locked", requestId: "request", name: "Site deployment", cardId: null };
  const row = {
    ...locked,
    cardId: "lunch",
    revision: "v1",
    name: "Lunch",
    state: "routing",
    source: "client",
    routedAt: null,
  };
  let expired = false;
  const plugin = vi.fn<typeof callPluginOp>(async (name, input, _bytes, opts) => {
    if (name === "release.activate") return { ok: true, data: { state: "routing" } };
    if (opts?.passkey && expired) return { ok: false, error: { code: "passkey", message: "Expired" } };
    return { ok: true, data: [opts?.passkey || (input as { requestId?: string }).requestId ? row : locked] };
  });
  const view = (liveTick: number) => (
    <SiteRecovery
      viewer="member"
      cardId={null}
      plugin={plugin}
      kernel={vi.fn<DropOps["kernel"]>()}
      liveTick={liveTick}
    />
  );
  const { rerender } = render(view(0));
  fireEvent.click(await screen.findByText("Check with passkey"));
  fireEvent.click(await screen.findByText("Check routing"));
  await screen.findByText("Routing unconfirmed.");
  await waitFor(() => expect(plugin.mock.calls.filter((call) => call[3]?.passkey)).toHaveLength(2));
  expect(screen.queryByText("Check with passkey")).toBeNull();
  expired = true;
  rerender(view(1));
  expect(await screen.findByText("Check with passkey")).toBeTruthy();
  expect(plugin.mock.calls.at(-2)?.[3]).toEqual({ passkey: true, interactive: false });
});

it("offers the original folder directly before staging", async () => {
  const plugin = vi.fn<typeof callPluginOp>().mockResolvedValue({
    ok: true,
    data: [
      {
        state: "deploy",
        source: "folder",
        name: "Lunch",
        cardId: "lunch",
        requestId: "drop",
        revision: null,
        askId: null,
      },
    ],
  });
  render(<SiteRecovery viewer="member" cardId={null} liveTick={0} plugin={plugin} kernel={vi.fn()} />);
  expect(await screen.findByText("Choose the same folder")).toBeTruthy();
  expect(plugin).toHaveBeenCalledTimes(1);
});

it.each(["complete", "partial", "changed", "confirmed"])(
  "continues a saved upload once when %s",
  async (status) => {
    const files = [{ path: "index.html" }];
    const row = {
      requestId: "drop",
      cardId: "lunch",
      revision: "v1",
      name: "Lunch",
      state: "staging",
      source: "html",
      total: 1,
      routedAt: null,
    };
    const plugin = vi.fn<typeof callPluginOp>(async (name, input) => {
      if (name === "release.inspect") {
        const current = {
          ...row,
          state: status === "changed" || status === "confirmed" ? status : "staging",
          draft: { siteDrop: { requestId: row.requestId, files } },
        };
        return { ok: true, data: [(input as { requestId?: string }).requestId ? current : row] };
      }
      if (name === "release.missing")
        return { ok: true, data: status === "partial" ? { count: 1, files } : { count: 0, files: [] } };
      return { ok: true, data: { state: "confirmed" } };
    });
    const kernel = vi.fn<DropOps["kernel"]>();
    render(<SiteRecovery viewer="member" cardId={null} liveTick={0} plugin={plugin} kernel={kernel} />);
    fireEvent.click(await screen.findByText("Continue"));
    if (status === "partial") await screen.findByText("Choose the same file");
    else if (status === "changed") await screen.findByText(/can no longer continue/);
    else await screen.findByText("Release confirmed.");
    expect(plugin.mock.calls.filter(([op]) => op !== "release.inspect").map(([op]) => op)).toEqual(
      status === "complete"
        ? ["release.missing", "release.activate"]
        : status === "partial"
          ? ["release.missing"]
          : [],
    );
    expect(kernel).not.toHaveBeenCalled();
  },
);

it("says how a new version from the map goes on after a reload", async () => {
  const row = {
    cardId: "lunch",
    revision: "v2",
    name: "Lunch",
    state: "staging",
    source: "client",
    askId: null,
  };
  const plugin = vi.fn<typeof callPluginOp>().mockResolvedValue({
    ok: true,
    data: [
      { ...row, requestId: "map-0a1b-1" },
      { ...row, requestId: "publish-0a1b", name: "Report" },
    ],
  });
  render(<SiteRecovery viewer="member" cardId={null} liveTick={0} plugin={plugin} kernel={vi.fn()} />);
  expect(await screen.findByText(/Open the page and choose the same files again/)).toBeTruthy();
  expect(screen.getAllByText(/Continue with the original deployment client/)).toHaveLength(1);
});
