import { buildGraph, type Card, type CardId } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AddAction } from "./AddAction.tsx";
import { capabilityCard } from "./capability-card.ts";
import { demoGraph, demoRoomsSource } from "./demo.ts";

const graph = buildGraph(demoGraph(Date.UTC(2026, 11, 1)));
const app = graph.cards.get("riffle" as CardId)!;
const plain = capabilityCard({ id: "notes", roomId: "home" });

function open(card: Card, scheduled = false) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const configure = vi.spyOn(source.stores, "configureActions");
  const onSaved = vi.fn();
  const onClose = vi.fn();
  const props = { card, graph, stores: source.stores, scheduled, onSaved, onClose };
  const { rerender } = render(<AddAction {...props} />);
  return {
    configure,
    onSaved,
    onClose,
    refresh: (next: Card) => rerender(<AddAction {...props} card={next} />),
  };
}

const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });

describe("Add action", () => {
  it("appends a command to the latest definitions and waits for confirmation", async () => {
    const { configure, onSaved, refresh } = open(app);
    const pending = Promise.withResolvers<void>();
    configure.mockReturnValueOnce(pending.promise);
    fill("Action name", "Check disk space");
    fill("Command", 'df -h "/saved files"');
    fill("Compose service (optional)", "web");
    await click("Use or control");
    const existing = {
      title: "Ping",
      level: "control",
      kind: "http",
      url: "https://example.com",
      trigger: "webhook",
    };
    refresh(
      capabilityCard({
        id: app.id,
        roomId: app.roomId,
        placeId: app.placeId,
        capabilities: {
          workload: { driver: "compose" },
          actions: { ping: { ...existing, grantedBy: "you", webhookNonce: "stamp" } },
        },
      }),
    );
    await click("Add action");
    expect(configure).toHaveBeenCalledWith(
      app.id,
      {
        check_disk_space: {
          title: "Check disk space",
          run: ["df", "-h", "/saved files"],
          service: "web",
          level: "use",
        },
      },
      "append",
    );
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Saving…" }).hasAttribute("disabled")).toBe(true);
    pending.resolve();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it("opens a daily API schedule on a card without a machine and keeps the draft on refusal", async () => {
    const { configure, onSaved } = open(plain, true);
    expect(screen.getByRole("button", { name: "Run a command" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Commands need/)).toBeTruthy();
    fill("Action name", "Refresh cache");
    fill("Public HTTPS URL", "https://api.example.com/cache");
    await click("POST");
    fill("Request body (optional)", "refresh");
    fill("Time (UTC)", "09:05");
    configure.mockRejectedValueOnce(new Error("You need control on this card."));
    await click("Schedule action");
    expect((await screen.findByRole("alert")).textContent).toBe("You need control on this card.");
    expect(onSaved).not.toHaveBeenCalled();
    await click("Schedule action");
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(configure).toHaveBeenLastCalledWith(
      plain.id,
      {
        refresh_cache: {
          title: "Refresh cache",
          kind: "http",
          level: "control",
          method: "POST",
          url: "https://api.example.com/cache",
          body: "refresh",
          schedule: "5 9 * * *",
        },
      },
      "append",
    );
  });

  it("lets a user switch action type, correct a URL and turn off a schedule without submitting hidden fields", async () => {
    const { configure } = open(app, true);
    fill("Action name", "Ping");
    fill("Command", "df -h");
    await click("Call an API");
    await click("POST");
    fill("Request body (optional)", "refresh");
    await click("HEAD");
    await userEvent.click(screen.getByRole("switch", { name: "Run on a schedule" }));
    fill("Public HTTPS URL", "https://localhost/status");
    await click("Add action");
    expect(screen.getByRole("alert").textContent).toContain("public domain");
    expect(configure).not.toHaveBeenCalled();
    fill("Public HTTPS URL", "https://example.com/status");
    await click("Add action");
    expect(configure.mock.calls[0]?.[1]?.ping).toEqual({
      title: "Ping",
      kind: "http",
      method: "HEAD",
      level: "control",
      url: "https://example.com/status",
    });
  });

  it("explains the preview restriction and cancels without a write", async () => {
    const preview = { ...plain, links: [{ relation: "preview_of" as const, toCardId: "app", config: {} }] };
    const { configure, onClose } = open(preview);
    expect(screen.getByRole("switch").hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Preview cards/)).toBeTruthy();
    await click("Cancel");
    expect(onClose).toHaveBeenCalledOnce();
    expect(configure).not.toHaveBeenCalled();
  });
});
