// The operations section of the card panel: Problems and Deploys / Jobs from `diagnostics.read`, Remove and Tear down
// with their confirm, and the warning of `card.delete` on an app card whose app may still run.
import type { AskId, Card, CardId, RoomId } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { PluginOpRefused } from "../lib/op.ts";
import type { AppOpsSource, CardDiagnostics } from "./app-ops.ts";
import { CardOps } from "./AppOps.tsx";
import { demoRoomsSource } from "./demo.ts";

beforeEach(() => localStorage.clear());

const card = (id: string, kind: string): Card => ({
  id: id as CardId,
  kind,
  placeId: null,
  roomId: "home" as RoomId,
  public: false,
  body: { title: id },
});

const diagnostics = (patch: Partial<CardDiagnostics> = {}) =>
  ({
    scope: "card",
    cloudflare: [
      { kind: "dns", key: "riffle:riffle.example.com", state: "applied", error: null, retryAt: null },
      {
        kind: "worker-route",
        key: "riffle:riffle.example.com",
        state: "error",
        error: "zone not found (10020)",
        retryAt: Date.UTC(2026, 11, 1, 12),
      },
    ],
    jobs: [
      {
        id: "j2",
        kind: "deploy",
        state: "failed",
        cardId: "riffle",
        callerName: "ana",
        summary: "docker compose up failed",
        createdAt: Date.UTC(2026, 11, 1, 11),
      },
      {
        id: "j1",
        kind: "backup",
        state: "succeeded",
        cardId: "riffle",
        callerName: "ana",
        summary: null,
        createdAt: Date.UTC(2026, 11, 1, 10),
      },
    ],
    ...patch,
  }) as unknown as CardDiagnostics;

function fakeSource(read: AppOpsSource["diagnostics"] = async () => diagnostics()) {
  return {
    diagnostics: vi.fn(read),
    remove: vi.fn<AppOpsSource["remove"]>(async () => ({ ok: true, data: null })),
    teardown: vi.fn<AppOpsSource["teardown"]>(async () => ({ ok: true, data: {} })),
  } satisfies AppOpsSource;
}

describe("CardOps", () => {
  it("shows the failed Cloudflare rows as Problems and the jobs of the card", async () => {
    const source = fakeSource();
    render(
      <CardOps card={card("riffle", "compose-app")} source={source} refreshKey="" onRemoved={vi.fn()} />,
    );
    const problems = await screen.findByRole("region", { name: "Problems" });
    expect(source.diagnostics).toHaveBeenCalledWith("riffle");
    expect(within(problems).getAllByRole("listitem")).toHaveLength(1);
    expect(within(problems).getByText("ERROR")).toBeTruthy();
    expect(within(problems).getByText("zone not found (10020)")).toBeTruthy();

    const jobs = screen.getByRole("region", { name: "Deploys / Jobs" });
    expect(
      within(jobs)
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("aria-label")),
    ).toEqual(["deploy failed", "backup succeeded"]);
    expect(within(jobs).getByText("docker compose up failed")).toBeTruthy();
  });

  it("hides Problems when none failed, and loads the jobs again when the refresh key moves", async () => {
    const source = fakeSource(async () => diagnostics({ cloudflare: [], jobs: [] }));
    const { rerender } = render(
      <CardOps card={card("notes", "file")} source={source} refreshKey="" onRemoved={vi.fn()} />,
    );
    expect(await screen.findByText("No job ran on this card yet.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Problems" })).toBeNull();
    // A file card runs no app, so it has no lifecycle action.
    expect(screen.queryByRole("region", { name: "App" })).toBeNull();
    rerender(
      <CardOps card={card("notes", "file")} source={source} refreshKey="job-1 running" onRemoved={vi.fn()} />,
    );
    await waitFor(() => expect(source.diagnostics).toHaveBeenCalledTimes(2));
  });

  it("says once, as plain text, that a refused read hides Problems and jobs", async () => {
    const source = fakeSource(async () => {
      throw new PluginOpRefused("You do not reach this card.");
    });
    render(
      <CardOps card={card("riffle", "compose-app")} source={source} refreshKey="" onRemoved={vi.fn()} />,
    );
    expect(await screen.findByText("Problems and jobs are hidden: You do not reach this card.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    // The action stays: the kernel decides whether the caller may run it.
    expect(screen.getByRole("button", { name: "Remove app…" })).toBeTruthy();
  });

  it("removes a Compose app with its volumes only after the confirm", async () => {
    const source = fakeSource();
    const onRemoved = vi.fn();
    render(
      <CardOps card={card("riffle", "compose-app")} source={source} refreshKey="" onRemoved={onRemoved} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove app…" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove riffle?" });
    expect(source.remove).not.toHaveBeenCalled();
    await userEvent.click(within(confirm).getByRole("checkbox", { name: /volumes and data folder/ }));
    await userEvent.click(within(confirm).getByRole("button", { name: "Remove app and data" }));
    expect(source.remove).toHaveBeenCalledWith("riffle", true);
    expect(await screen.findByText(/Removed the app/)).toBeTruthy();
    expect(onRemoved).toHaveBeenCalledWith("riffle");
  });

  it("tears down a Worker, and links the Ask when the teardown waits on one", async () => {
    const source = fakeSource();
    source.teardown.mockResolvedValueOnce({ ok: false, askId: "ask-3" as AskId });
    const onRemoved = vi.fn();
    render(<CardOps card={card("docs", "cf-app")} source={source} refreshKey="" onRemoved={onRemoved} />);
    await userEvent.click(screen.getByRole("button", { name: "Tear down Worker…" }));
    const confirm = await screen.findByRole("dialog", { name: "Tear down docs?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Tear down" }));
    expect(source.teardown).toHaveBeenCalledWith("docs");
    const link = await screen.findByRole("link", { name: "Open the Ask ↗" });
    expect(link.getAttribute("href")).toBe("/ask/ask-3");
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("shows the refusal text of a Remove", async () => {
    const source = fakeSource();
    source.remove.mockResolvedValueOnce({
      ok: false,
      error: { code: "refused", message: "No Wire gives you CONTROL on riffle." },
    });
    render(
      <CardOps card={card("riffle", "compose-app")} source={source} refreshKey="" onRemoved={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove app…" }));
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Remove riffle?" })).getByRole("button", {
        name: "Remove app",
      }),
    );
    expect(source.remove).toHaveBeenCalledWith("riffle", false);
    expect(await screen.findByText("No Wire gives you CONTROL on riffle.")).toBeTruthy();
  });
});

describe("card.delete of an app card", () => {
  function renderApp() {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const call = vi.spyOn(source, "call");
    const remove = vi.spyOn(source.apps, "remove");
    render(<App demo source={source} />);
    return { call, remove };
  }
  const tile = (name: RegExp) => screen.getByRole("button", { name });

  it("warns that the app keeps running, and offers the card", async () => {
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Home lab" });
    fireEvent.contextMenu(tile(/^riffle/), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete card" }));
    const warn = await screen.findByRole("dialog", { name: "Delete riffle?" });
    expect(within(warn).getByRole("alert").textContent).toMatch(/containers keep running/);
    expect(call).not.toHaveBeenCalledWith("card.delete", expect.anything());

    await userEvent.click(within(warn).getByRole("button", { name: "Open card" }));
    const panel = await screen.findByRole("dialog", { name: "riffle" });
    expect(within(panel).getByRole("button", { name: "Remove app…" })).toBeTruthy();
    expect(within(panel).getByRole("region", { name: "Logs of riffle" })).toBeTruthy();

    fireEvent.contextMenu(tile(/^riffle/), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete card" }));
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Delete riffle?" })).getByRole("button", {
        name: "Delete card anyway",
      }),
    );
    expect(call).toHaveBeenCalledWith("card.delete", { cardId: "riffle" });
  });

  it("deletes at once after this tab removed the app", async () => {
    const { call, remove } = renderApp();
    await screen.findByRole("region", { name: "Room Home lab" });
    fireEvent.keyDown(tile(/^riffle/), { key: "Enter" });
    const panel = await screen.findByRole("dialog", { name: "riffle" });
    await userEvent.click(within(panel).getByRole("button", { name: "Remove app…" }));
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Remove riffle?" })).getByRole("button", {
        name: "Remove app",
      }),
    );
    expect(remove).toHaveBeenCalledWith("riffle", false);
    await within(panel).findByText(/Removed the app/);

    fireEvent.contextMenu(tile(/^riffle/), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete card" }));
    expect(call).toHaveBeenCalledWith("card.delete", { cardId: "riffle" });
    expect(screen.queryByRole("dialog", { name: "Delete riffle?" })).toBeNull();
  });
});
