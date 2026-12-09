import { buildGraph, type CardId } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import { StoreEditor } from "./StoreEditor.tsx";

beforeEach(() => localStorage.clear());

function renderStore(cardId: string) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const graph = buildGraph(demoGraph(Date.now()));
  const card = graph.cards.get(cardId as CardId)!;
  const run = vi.fn(async () => ({ ok: true as const, data: {} }));
  const setBindings = vi.spyOn(source.stores, "setBindings");
  const read = vi.spyOn(source.stores, "read");
  const del = vi.spyOn(source.stores, "delete");
  const set = vi.spyOn(source.stores, "set");
  render(
    <StoreEditor
      card={card}
      stores={source.stores}
      run={run as never}
      graph={graph}
      nav={{ onOpenCard: vi.fn() }}
    />,
  );
  return { setBindings, read, del, set };
}

const key = (name: string) => screen.findByRole("listitem", { name });

describe("Store editor consumers", () => {
  it("lists who reads each key with its rules, and the keys that an app wants here", async () => {
    renderStore("notes-secrets");
    const session = await key("SESSION_KEY");
    await waitFor(() => expect(session.textContent).toContain("fails notes"));
    const readers = within(session).getByRole("list", { name: "Apps that read SESSION_KEY" });
    expect(readers.textContent).toContain("^[0-9a-f]{64}$");
    expect(within(await key("DB_PASSWORD")).getByText("ok for 1 app")).toBeTruthy();
    const wanted = screen.getByRole("note");
    expect(wanted.textContent).toContain("notes wants MAIL_PASS (min 8)");
    await userEvent.click(within(wanted).getByRole("button", { name: "Add MAIL_PASS here" }));
    expect((screen.getByLabelText("Key") as HTMLInputElement).value).toBe("MAIL_PASS");
  });

  it("makes this store win a key that another wired store gives too", async () => {
    const { setBindings } = renderStore("notes-secrets");
    const token = await key("API_TOKEN");
    await userEvent.click(await within(token).findByRole("button", { name: "Make this win" }));
    expect(setBindings).toHaveBeenCalledWith(
      "notes",
      expect.objectContaining({ pins: { API_TOKEN: "notes-secrets" } }),
    );
  });

  it("warns which apps an edit breaks before the save", async () => {
    renderStore("notes-secrets");
    const db = await key("DB_PASSWORD");
    await waitFor(() => expect(db.textContent).toContain("ok for 1 app"));
    await userEvent.click(within(db).getByRole("button", { name: "Edit" }));
    await userEvent.type(within(db).getByLabelText("Value"), "short");
    expect(await within(db).findByRole("button", { name: "Save anyway · breaks notes" })).toBeTruthy();
    expect(within(db).getByText(/Saving this breaks notes/)).toBeTruthy();
  });

  it("lists the apps that a secret delete breaks and deletes without reading plaintext", async () => {
    const { read, del } = renderStore("notes-secrets");
    const db = await key("DB_PASSWORD");
    await waitFor(() => expect(db.textContent).toContain("ok for 1 app"));
    await userEvent.click(within(db).getByRole("button", { name: "Edit" }));
    await userEvent.click(within(db).getByRole("button", { name: "Delete key" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete DB_PASSWORD?" });
    expect(dialog.textContent).toContain("notes · DB_PASSWORD");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("notes-secrets", "DB_PASSWORD", false, true));
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("offers Undo when deleting a value-store key using the listed value", async () => {
    const { read, del, set } = renderStore("flags");
    const maxUpload = await key("MAX_UPLOAD");
    await waitFor(() => expect(maxUpload.textContent).toContain("ok for 2 apps"));
    await userEvent.click(within(maxUpload).getByRole("button", { name: "Edit" }));
    await userEvent.click(within(maxUpload).getByRole("button", { name: "Delete key" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete MAX_UPLOAD?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("flags", "MAX_UPLOAD", false, false));
    expect(read).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("flags", "MAX_UPLOAD", "25", false, false));
  });
});

describe("Secrets and values of any card", () => {
  it("adds a plain value to a card of secrets, then shows each key as what it is", async () => {
    const { set } = renderStore("riffle");
    const token = await key("ADMIN_TOKEN");
    expect(within(token).getByRole("button", { name: "Reveal" })).toBeTruthy();
    const add = screen.getByRole("form", { name: "Add a key" });
    // A card of secrets seals a new key unless the form says otherwise.
    const secret = within(add).getByRole("switch", { name: "Secret" }) as HTMLInputElement;
    expect(secret.checked).toBe(true);
    await userEvent.click(secret);
    await userEvent.type(within(add).getByLabelText("Key"), "FEED_REGION");
    await userEvent.type(within(add).getByLabelText("Value"), "eu");
    await userEvent.click(within(add).getByRole("button", { name: "Add key" }));
    expect(set).toHaveBeenCalledWith("riffle", "FEED_REGION", "eu", false, false);
    const region = await key("FEED_REGION");
    expect(within(region).getByText("eu")).toBeTruthy();
    expect(within(region).queryByRole("button", { name: "Reveal" })).toBeNull();
    expect(within(await key("ADMIN_TOKEN")).getByRole("button", { name: "Reveal" })).toBeTruthy();
  });
});
