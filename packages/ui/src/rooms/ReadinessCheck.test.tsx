import { Connections } from "../panels/Connection.tsx";
import { demoRoomsSource } from "./demo.ts";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { Readiness } from "@kitshn/core/client";
import { ReadinessCheck } from "./ReadinessCheck.tsx";
import { httpRoomsSource } from "./source.ts";

const data: Readiness = {
  decision: "unknown",
  reason: "route-unknown",
  message: "Check this route.",
  requirements: ["control", "agent-connected"],
  action: "check-route",
  checkedAt: 100,
  observedAt: null,
  unconfirmed: ["session"],
};
const call = { op: "exec.run", input: { cardId: "box" } } as const;
it("checks on demand, leaves a lost reply retryable and forgets a previous target", async () => {
  const check = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValue(data);
  const view = render(<ReadinessCheck label="Session" check={check} call={call} />);
  expect(check).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Check readiness" }));
  expect(screen.getByRole("status").textContent).toContain("Nothing started");
  await userEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(screen.getByRole("status").textContent).toContain(data.message);
  view.rerender(
    <ReadinessCheck label="Session" check={check} call={{ op: "exec.run", input: { cardId: "other" } }} />,
  );
  expect(screen.getByRole("status").textContent).toBe("");
  expect(check).toHaveBeenCalledTimes(2);
});
it("uses only passive HTTP and never opens a proof window on refusal", async () => {
  const version = () => new Response("test", { headers: { "x-kitshn-passive-ops": "state.readiness" } });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(version())
    .mockResolvedValueOnce(Response.json({ ok: true, data }))
    .mockResolvedValueOnce(version())
    .mockResolvedValueOnce(
      Response.json({ ok: false, error: { code: "passkey", message: "Proof required" } }),
    );
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  vi.stubGlobal("fetch", fetch);
  try {
    expect(await httpRoomsSource.readiness!(call)).toEqual(data);
    expect(fetch).toHaveBeenCalledWith(
      "/op/state.readiness",
      expect.objectContaining({ body: JSON.stringify({ _passive: true, call }) }),
    );
    await expect(httpRoomsSource.readiness!(call)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response("older"));
    await expect(httpRoomsSource.readiness!(call)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(5);
  } finally {
    vi.unstubAllGlobals();
    open.mockRestore();
  }
});

it("keeps relay evidence local and contacts the machine only on the explicit second click", async () => {
  const demo = demoRoomsSource({ live: false, latencyMs: 0 });
  const snapshot = await demo.load();
  const checkRoute = vi.fn(async () => ({ outcome: "unreachable" as const, http: 530 }));
  const source = { ...demo, checkRoute };
  const check = vi.fn(async () => ({
    ...data,
    routeScope: { viewer: snapshot.viewer, generation: snapshot.connections!.studio!.generation! },
  }));
  const view = (current: typeof snapshot) => (
    <Connections snapshot={current} live source={source} refresh={async () => current}>
      <ReadinessCheck label="Session" check={check} call={{ op: "exec.run", input: { cardId: "studio" } }} />
    </Connections>
  );
  const mounted = render(view(snapshot));
  await userEvent.click(screen.getByRole("button", { name: "Check readiness" }));
  expect(checkRoute).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Check route" }));
  expect(await screen.findByText(/Browser relay · Route unreachable/)).toBeTruthy();
  expect(checkRoute).toHaveBeenCalledOnce();
  mounted.rerender(
    view({ ...snapshot, connections: { studio: { ...snapshot.connections!.studio!, generation: "other" } } }),
  );
  expect(screen.queryByText(/Route unreachable/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Check route" })).toBeNull();
});
