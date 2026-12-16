import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { CardId, MemberId, RouteResult } from "@kitshn/core/client";
import { demoRoomsSource } from "../rooms/demo.ts";
import { startSessionObservation } from "../lib/route-activity.ts";
import { Connections, ConnectionDetails } from "./Connection.tsx";

it("refreshes before checking, expires, rejects a late reply, and changes viewer without carrying over a result", async () => {
  const demo = demoRoomsSource({ live: false, latencyMs: 0 });
  const initial = await demo.load();
  const id = "studio" as CardId;
  const { promise, resolve } = Promise.withResolvers<RouteResult>();
  const checkRoute = vi.fn(async () => promise);
  const source = { ...demo, checkRoute };
  let snapshot = initial;
  const refresh = vi.fn(async () => snapshot);
  const view = () => (
    <Connections live snapshot={snapshot} source={source} refresh={refresh}>
      <ConnectionDetails id={id} />
    </Connections>
  );
  vi.useFakeTimers();
  try {
    const mounted = render(view());
    expect(screen.getByText("Route not checked")).toBeTruthy();
    expect(checkRoute).not.toHaveBeenCalled();
    const activity = startSessionObservation(id)!;
    act(() => activity({ outcome: "reached" }));
    expect(screen.getByText("Route reached")).toBeTruthy();
    act(() => vi.advanceTimersByTime(60005));
    expect(screen.getByText("Stale · Route reached")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(checkRoute).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: initial.viewer, route: "browser-relay", operation: "session" }),
    );
    snapshot = {
      ...initial,
      connections: { studio: { ...initial.connections!.studio!, generation: "another" } },
    };
    mounted.rerender(view());
    const second = startSessionObservation(id)!;
    act(() => second({ outcome: "reached" }));
    await act(async () => resolve({ outcome: "unreachable", http: 530 }));
    expect(screen.queryByText("HTTP 530")).toBeNull();
    expect(screen.getByText("Route reached")).toBeTruthy();
    act(() => window.dispatchEvent(new Event("offline")));
    expect(screen.getByText("Stale · Route reached")).toBeTruthy();
    snapshot = { ...snapshot, viewer: "other" as MemberId };
    mounted.rerender(view());
    expect(screen.getByText("Route not checked")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
