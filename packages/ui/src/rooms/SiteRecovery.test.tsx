import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SiteRecovery } from "./SiteRecovery.tsx";
import { OpTransportError } from "../lib/op.ts";
import type { callPluginOpWithPasskey } from "../lib/op-passkey.ts";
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
  const plugin = vi.fn<typeof callPluginOpWithPasskey>(async (name, input, _bytes, opts) => {
    if (name === "release.activate") return { ok: true, data: { state: "routing" } };
    if (opts?.passkey && expired) throw new OpTransportError(401, "Expired");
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
  await screen.findByText(/Site activated/);
  await waitFor(() => expect(plugin.mock.calls.filter((call) => call[3]?.silent)).toHaveLength(2));
  expect(screen.queryByText("Check with passkey")).toBeNull();
  expired = true;
  rerender(view(1));
  expect(await screen.findByText("Check with passkey")).toBeTruthy();
  expect(plugin.mock.calls.at(-2)?.[3]).toEqual({ passkey: true, interactive: false, silent: true });
});

it("offers the original folder directly before staging", async () => {
  const plugin = vi.fn<typeof callPluginOpWithPasskey>().mockResolvedValue({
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
