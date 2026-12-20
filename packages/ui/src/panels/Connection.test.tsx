import { memo } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { CardId, MemberId, RouteResult } from "@kitshn/core/client";
import { demoRoomsSource } from "../rooms/demo.ts";
import { startSessionObservation } from "../lib/route-activity.ts";
import { Connections, useMachineBadge, ConnectionDetails } from "./Connection.tsx";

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
    act(() => startSessionObservation(id, "transfer")!({ outcome: "reached" }));
    expect(screen.getByText("Route not checked")).toBeTruthy();
    const activity = startSessionObservation(id)!;
    act(() => activity({ outcome: "reached" }));
    expect(screen.getByText("Route reached")).toBeTruthy();
    await act(() => vi.advanceTimersByTime(60005));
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
    await act(() => window.dispatchEvent(new Event("offline")));
    expect(screen.getByText("Stale · Route reached")).toBeTruthy();
    snapshot = { ...snapshot, viewer: "other" as MemberId };
    mounted.rerender(view());
    expect(screen.getByText("Route not checked")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("drops a first pending check on reconnect and records a later active revocation", async () => {
  const demo = demoRoomsSource({ live: false, latencyMs: 0 });
  let snapshot = await demo.load();
  const id = "studio" as CardId;
  const held = Promise.withResolvers<RouteResult>();
  const source = { ...demo, checkRoute: vi.fn(() => held.promise) };
  const view = () => (
    <Connections live snapshot={snapshot} source={source} refresh={async () => snapshot}>
      <ConnectionDetails id={id} />
    </Connections>
  );
  const mounted = render(view());
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  });
  expect(source.checkRoute).toHaveBeenCalledOnce();
  snapshot = {
    ...snapshot,
    connections: { studio: { ...snapshot.connections!.studio!, generation: "replacement" } },
  };
  mounted.rerender(view());
  await act(async () => held.resolve({ outcome: "unreachable", http: 530 }));
  expect(screen.getByText("Route not checked")).toBeTruthy();
  const active = startSessionObservation(id)!;
  act(() => active({ outcome: "reached" }));
  act(() => startSessionObservation(id)!({ outcome: "reached" }));
  act(() => active({ outcome: "refused" }));
  expect(screen.getByText("Access required")).toBeTruthy();
});

it("shows an expired map login without probing or rendering unrelated tiles", async () => {
  const source = demoRoomsSource({ live: false, latencyMs: 0 });
  const snapshot = await source.load();
  const id = "studio" as CardId;
  let renders = 0;
  const Other = memo(function Other() {
    const badge = useMachineBadge("other" as CardId);
    renders++;
    return <span>{badge?.label}</span>;
  });
  render(
    <Connections live snapshot={snapshot} source={source} refresh={async () => "login" as const}>
      <ConnectionDetails id={id} />
      <Other />
    </Connections>,
  );
  const before = renders;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  });
  expect(screen.getByText("Sign in required")).toBeTruthy();
  expect(renders).toBe(before);
});
