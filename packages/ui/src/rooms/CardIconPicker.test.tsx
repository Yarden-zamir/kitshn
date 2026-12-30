import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { writeUiPrefs } from "../lib/prefs.ts";
import { CardIconPicker } from "./CardIconPicker.tsx";
import { CardMark } from "./CardMark.tsx";
import { capabilityCard } from "./capability-card.ts";
import { CARD_ICON_COLORS as ICON_COLORS, CARD_ICON_SYMBOLS as ICON_SYMBOLS } from "@kitshn/core/client";
import { ALLOW, type Gate } from "./impact.ts";
import { createSiteMetaStore } from "./site-meta.ts";

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const save = () => userEvent.click(button("Save icon"));
const changeFile = (file: File) =>
  fireEvent.change(screen.getByLabelText("Icon file"), { target: { files: [file] } });

function open(icon: string | null = null, withSite = false, gate: Gate = ALLOW, stageGate: Gate = ALLOW) {
  const card = {
    ...capabilityCard({
      id: "a/b",
      name: "Books",
      roomId: "library",
      capabilities: withSite ? { workload: { driver: "site", address: "books.example.com" } } : {},
    }),
    icon,
  };
  const fetchMeta = vi.fn(async (cardId: string, refresh: boolean) => ({
    cardId,
    url: "https://books.example.com/",
    title: null,
    description: null,
    ogImage: null,
    frameable: true,
    frameReason: null,
    faviconUrl: refresh ? "/api/cards/a%2Fb/favicon" : null,
    ...(refresh ? { faviconSource: "site" as const } : {}),
    checkedAt: refresh ? 2 : 1,
  }));
  const onSave = vi.fn(async (_choice: string | null | File) => {});
  const onClose = vi.fn();
  const view = render(
    <CardIconPicker
      card={card}
      siteMeta={createSiteMetaStore(fetchMeta)}
      gate={gate}
      stageGate={stageGate}
      onSave={onSave}
      onClose={onClose}
    />,
  );
  return { onSave, onClose, fetchMeta, ...view };
}

describe("CardIconPicker", () => {
  it("lists both supplied icons beside the favicon and follows the chosen provider", async () => {
    const card = (icon?: string) =>
      capabilityCard({
        id: "notes",
        roomId: "r",
        capabilities: {
          "external:camera": { icon: "📷" },
          "external:trails": { url: "trails.example.com" },
          ...(icon ? { "external:journal": { icon } } : {}),
        },
      });
    const saveChoice = vi.fn(async () => {});
    const siteMeta = createSiteMetaStore(async () => {
      throw new Error("Offline");
    });
    const picker = (icon?: string) => (
      <CardIconPicker
        card={{ ...card(icon), icon: "cap:external:journal" }}
        siteMeta={siteMeta}
        gate={ALLOW}
        stageGate={ALLOW}
        onSave={saveChoice}
        onClose={() => {}}
      />
    );
    const view = render(picker("📔"));
    expect(await screen.findByText(/Website favicon · Favicon unavailable/)).toBeTruthy();
    expect(button(/Journal Supplied icon/).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(button(/Camera Supplied icon/));
    await save();
    expect(saveChoice).toHaveBeenCalledWith("cap:external:camera");
    const mark = (icon?: string) => <CardMark card={{ ...card(icon), icon: "cap:external:journal" }} />;
    view.rerender(mark("📕"));
    expect(view.container.textContent).toBe("📕");
    view.rerender(mark());
    expect(view.container.textContent).toBe("📷");
    view.rerender(picker());
    expect(screen.getByText(/Journal unavailable/)).toBeTruthy();
    await userEvent.click(button(/^Best available/));
    await save();
    expect(saveChoice).toHaveBeenLastCalledWith(null);
  });
  it("keeps automatic, built-in and website choices distinct and refreshes the same favicon path", async () => {
    const { onSave, fetchMeta } = open(null, true);
    await screen.findByText("Website favicon · Favicon unavailable");
    expect((button("Save icon") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("From capabilities")).toBeTruthy();
    expect(screen.getByText("Website favicon · Favicon unavailable")).toBeTruthy();
    expect((button(/^Static site Website favicon/) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(button("Refresh"));
    expect(fetchMeta).toHaveBeenLastCalledWith("a/b", true, undefined);
    await screen.findByText("Static site · Website favicon", { selector: "small" });
    await userEvent.click(button(/^Static site Website favicon/));
    expect(document.querySelectorAll('img[src="/api/cards/a%2Fb/favicon?v=2"]')).toHaveLength(3);
    await save();
    expect(onSave).toHaveBeenCalledWith("favicon");
  });

  it("previews the browser default with automatic favicons off but allows an explicit favicon", async () => {
    writeUiPrefs({ favicons: false });
    const { unmount } = open(null, true);
    try {
      await screen.findByText("Website favicon · Favicon unavailable");
      await userEvent.click(button("Refresh"));
      await screen.findByText("Website favicon · books.example.com");
      expect(document.querySelectorAll(".icon-pair img")).toHaveLength(0);
      await userEvent.click(button(/^Static site Website favicon/));
      expect(document.querySelectorAll(".icon-pair img")).toHaveLength(2);
    } finally {
      unmount();
      writeUiPrefs({ favicons: true });
    }
  });

  it("offers the built-in symbol without fetching metadata when the card has no address", async () => {
    const { onSave, fetchMeta } = open();
    expect(screen.queryByRole("button", { name: /^Static site Website favicon/ })).toBeNull();
    expect(screen.queryByText("From capabilities")).toBeNull();
    await userEvent.click(button(/^Built-in symbol/));
    await save();
    expect(onSave).toHaveBeenCalledWith("builtin");
    expect(fetchMeta).not.toHaveBeenCalled();
  });

  it("keeps the current icon on a failed refresh and lets the viewer retry", async () => {
    const { fetchMeta } = open(null, true);
    await screen.findByText("Website favicon · Favicon unavailable");
    fetchMeta.mockRejectedValueOnce(new Error("Site offline."));
    await userEvent.click(button("Refresh"));
    expect((await screen.findByRole("alert")).textContent).toBe("Site offline.");
    expect(screen.getByText("Website favicon · Favicon unavailable")).toBeTruthy();
    await userEvent.click(button("Refresh"));
    await screen.findByText("Static site · Website favicon", { selector: "small" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("previews both sizes, retains the saved image during edits and resets to automatic", async () => {
    const { onSave } = open("image:x/y?");
    expect(screen.getByText("Books")).toBeTruthy();
    expect(document.querySelectorAll('img[src="/api/cards/a%2Fb/icon?v=image%3Ax%2Fy%3F"]')).toHaveLength(3);
    await userEvent.click(button("Bot"));
    await userEvent.click(button(/^Saved image/));
    expect((button("Save icon") as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(button("Automatic"));
    await save();
    expect(onSave).toHaveBeenCalledWith(null);
  });

  it("restores the saved symbol and color, and keeps edits after a failed save", async () => {
    const { onSave, onClose } = open("symbol:game:blue");
    expect(button("Game").getAttribute("aria-pressed")).toBe("true");
    expect(button("Blue").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("group", { name: "Symbol" }).childElementCount).toBe(ICON_SYMBOLS.length);
    expect(screen.getByRole("group", { name: "Symbol color" }).childElementCount).toBe(ICON_COLORS.length);
    await userEvent.click(button("Violet"));
    await userEvent.click(button("Bot"));
    onSave.mockRejectedValueOnce(new Error("Passkey cancelled."));
    await save();
    expect((await screen.findByRole("alert")).textContent).toBe("Passkey cancelled.");
    expect(onClose).not.toHaveBeenCalled();
    await save();
    expect(onSave.mock.calls).toEqual([["symbol:bot:violet"], ["symbol:bot:violet"]]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("accepts one emoji with a modifier and joiner, but rejects text and extra emoji", async () => {
    const { onSave } = open();
    await userEvent.click(button("Custom"));
    const field = screen.getByLabelText("Emoji");
    for (const value of ["a", "1", "🍋🐦", "👩🏽‍💻"]) {
      fireEvent.change(field, { target: { value } });
      await save();
    }
    expect(onSave.mock.calls).toEqual([["emoji:👩🏽‍💻"]]);
  });

  it("rejects unsuitable files and sends the exact file at the size limit", async () => {
    const { onSave, unmount } = open();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    await userEvent.click(button("Custom"));
    changeFile(new File(["<svg/>"], "icon.svg", { type: "image/svg+xml" }));
    expect(screen.getByRole("alert").textContent).toContain("PNG");
    await save();
    changeFile(new File([new Uint8Array(102401)], "large.jpg", { type: "image/jpeg" }));
    expect(screen.getByRole("alert").textContent).toContain("100 KB");
    await save();
    const file = new File([new Uint8Array(100_000)], "small.webp", { type: "image/webp" });
    changeFile(file);
    const preview = document.querySelector("img")?.getAttribute("src");
    expect(preview).toMatch(/^blob:/);
    await userEvent.click(button("Automatic"));
    await userEvent.click(button("Custom"));
    expect(document.querySelector("img")?.getAttribute("src")).toBe(preview);
    await save();
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0]?.[0]).toBe(file);
    unmount();
    expect(revoke).toHaveBeenCalledWith(preview);
    revoke.mockRestore();
  });

  it("can still choose a symbol if the Wire forbids uploads", async () => {
    const { onSave } = open(null, false, ALLOW, { kind: "deny", reason: "Uploads blocked." });
    await userEvent.click(button("Custom"));
    expect((button("Upload image") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Uploads blocked.")).toBeTruthy();
    await userEvent.click(button("Cloud"));
    await save();
    expect(onSave).toHaveBeenCalledWith("symbol:cloud:yellow");
  });

  it("displays the gate and permits cancellation without a write", async () => {
    const { onSave, onClose } = open("emoji:🍋", false, { kind: "deny", reason: "Needs control." });
    expect(screen.getByText("Blocked")).toBeTruthy();
    await userEvent.click(button("Automatic"));
    await save();
    await userEvent.click(button("Cancel"));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("waits for the save before it closes and prevents a duplicate submission", async () => {
    const { onSave, onClose } = open("builtin");
    const pending = Promise.withResolvers<void>();
    onSave.mockReturnValueOnce(pending.promise);
    await userEvent.click(button("Automatic"));
    await save();
    await userEvent.click(button("Saving…"));
    const dialog = screen.getByRole("dialog");
    expect(fireEvent(dialog, new Event("cancel", { cancelable: true }))).toBe(false);
    await userEvent.click(dialog);
    expect(onSave).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    pending.resolve();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });
});
