import { buildGraph, type CardId } from "@kitshn/core/client";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import { EnvPanel } from "./EnvPanel.tsx";
import { RecipePanel } from "./RecipePanel.tsx";

beforeEach(() => localStorage.clear());

function renderEnv(cardId = "notes", names: Record<string, string> = {}) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const input = demoGraph(Date.now());
  const graph = buildGraph({
    ...input,
    cards: input.cards.map((card) => ({ ...card, name: names[card.id] ?? card.name })),
  });
  const card = graph.cards.get(cardId as CardId)!;
  const setBindings = vi.spyOn(source.stores, "setBindings");
  const set = vi.spyOn(source.stores, "set");
  const onOpenCard = vi.fn();
  render(
    <EnvPanel
      card={card}
      graph={graph}
      stores={source.stores}
      recipes={source.recipes}
      nav={{ onOpenCard }}
    />,
  );
  return { source, setBindings, set, onOpenCard };
}

const row = (key: string) => screen.findByRole("listitem", { name: new RegExp(`^${key}:`) });

describe("Env & Stores panel", () => {
  it("splits the keys that block the next deploy from those that only break previews, from stores.check", async () => {
    renderEnv();
    const summary = await screen.findByRole("status");
    expect(summary.textContent).toContain("Next deploy of notes fails: 3 keys need you.");
    const chips = within(summary)
      .getAllByRole("button")
      .map((chip) => chip.textContent);
    expect(chips).toEqual([
      "SESSION_KEY Invalid",
      "MAIL_PASS Missing",
      "API_TOKEN Ambiguous",
      "OAUTH_KEY Preview off",
    ]);
    expect((await row("SESSION_KEY")).textContent).toContain("does not match ^[0-9a-f]{64}$");
    // A secret value never shows; a value-store value does.
    expect((await row("DB_PASSWORD")).textContent).not.toContain("Xq7p");
    expect((await row("MAX_UPLOAD")).textContent).toContain("25");
  });

  it("shows what a PR preview gets in the preview mode", async () => {
    renderEnv();
    await row("LOG_LEVEL");
    await userEvent.click(screen.getByRole("button", { name: "PR preview" }));
    expect((await row("LOG_LEVEL")).textContent).toContain("debug");
    expect((await row("STRIPE_KEY")).getAttribute("aria-label")).toBe("STRIPE_KEY: Preview off");
  });

  it("pins the store that wins an ambiguous key, with Undo", async () => {
    const { setBindings } = renderEnv("notes", { "shared-smtp": "Outbound mail" });
    const ambiguous = await row("API_TOKEN");
    const pick = within(ambiguous).getByRole("group", { name: "Pick which store wins for API_TOKEN" });
    await waitFor(() => expect(within(pick).getAllByText("passes")).toHaveLength(2));
    await userEvent.click(within(pick).getByRole("button", { name: "Outbound mail (shared-smtp) passes" }));
    expect(setBindings).toHaveBeenLastCalledWith(
      "notes",
      expect.objectContaining({ stores: [], pins: { API_TOKEN: "shared-smtp" } }),
      { stores: [], keys: ["API_TOKEN"] },
    );
    expect(await screen.findByRole("listitem", { name: "API_TOKEN: Valid" })).toBeTruthy();
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(setBindings).toHaveBeenLastCalledWith(
        "notes",
        { stores: [], pins: {}, aliases: {} },
        { stores: [], keys: ["API_TOKEN"] },
      ),
    );
  });

  it("maps a missing key to a similar key of a wired store", async () => {
    const { setBindings } = renderEnv();
    const missing = await row("MAIL_PASS");
    const suggestion = await within(missing).findByRole("button", { name: /Map ← shared-smtp.SMTP_PASS/ });
    await waitFor(() => expect(suggestion.textContent).toContain("passes"));
    await userEvent.click(suggestion);
    expect(setBindings).toHaveBeenLastCalledWith(
      "notes",
      expect.objectContaining({ aliases: { MAIL_PASS: { storeId: "shared-smtp", key: "SMTP_PASS" } } }),
      { stores: [], keys: ["MAIL_PASS"] },
    );
    expect(await screen.findByRole("listitem", { name: "MAIL_PASS: Valid" })).toBeTruthy();
  });

  it("shows the impact of a store before it is attached, and a store that leaves Private", async () => {
    renderEnv();
    await row("MAIL_PASS");
    await userEvent.click(screen.getByRole("button", { name: /Attach store/ }));
    const item = await screen.findByRole("menuitem", { name: /unused-secrets/ });
    await waitFor(() =>
      expect(item.textContent).toContain("fixes 1 · makes 1 ambiguous · blooms out of Private"),
    );
  });

  it("sets an invalid secret with a typed editor that the Worker checks before the save", async () => {
    const { set } = renderEnv();
    await userEvent.click(within(await row("SESSION_KEY")).getByRole("button", { name: "Fix" }));
    const editor = screen.getByRole("group", { name: "Set SESSION_KEY" });
    const save = within(editor).getByRole("button", { name: "Save to notes-secrets" }) as HTMLButtonElement;
    await userEvent.type(within(editor).getByLabelText("New value for SESSION_KEY"), "nothex");
    expect(save.disabled).toBe(true);
    await userEvent.click(within(editor).getByRole("button", { name: /Generate 64 random hex/ }));
    expect(await within(editor).findByText("Valid")).toBeTruthy();
    await userEvent.click(save);
    expect(set).toHaveBeenCalledWith(
      "notes-secrets",
      "SESSION_KEY",
      expect.stringMatching(/^[0-9a-f]{64}$/),
      false,
      true,
    );
    expect(await screen.findByRole("listitem", { name: "SESSION_KEY: Valid" })).toBeTruthy();
  });

  it("names the card of the app as the place of a key, and sets a missing one there before a shared store", async () => {
    const { source, set } = renderEnv("notes-api");
    expect((await row("WEBHOOK_SECRET")).textContent).toContain("on this card");
    expect((await row("WEBHOOK_SECRET")).getAttribute("aria-label")).toBe("WEBHOOK_SECRET: Valid");
    await source.stores.delete("notes-api" as CardId, "WEBHOOK_SECRET", false, true);
    cleanup();
    render(
      <EnvPanel
        card={buildGraph(demoGraph(Date.now())).cards.get("notes-api" as CardId)!}
        graph={buildGraph(demoGraph(Date.now()))}
        stores={source.stores}
        recipes={source.recipes}
      />,
    );
    await userEvent.click(within(await row("WEBHOOK_SECRET")).getByRole("button", { name: "Fix" }));
    const editor = screen.getByRole("group", { name: "Set WEBHOOK_SECRET" });
    // A preview does not read this card, so the editor offers no preview value and says how to share the key.
    expect(editor.textContent).toContain(
      'Previews take no key from this card. To share it, add from: "notes-api"',
    );
    await userEvent.type(within(editor).getByLabelText("New value for WEBHOOK_SECRET"), "whsec_new_value");
    // The check of the unsaved value already counts it as a key of this card.
    expect(await within(editor).findByText("Valid")).toBeTruthy();
    await userEvent.click(within(editor).getByRole("button", { name: "Save to notes-api" }));
    expect(set).toHaveBeenCalledWith("notes-api", "WEBHOOK_SECRET", "whsec_new_value", false, true);
    expect(await screen.findByRole("listitem", { name: "WEBHOOK_SECRET: Valid" })).toBeTruthy();
  });

  it("says that the workflow gives a key, and offers no write to the card of the app, which loses", async () => {
    renderEnv("notes-api");
    const mailer = await row("MAILER_TOKEN");
    expect(mailer.getAttribute("aria-label")).toBe("MAILER_TOKEN: Workflow");
    expect(mailer.textContent).toContain("so MAILER_TOKEN of notes-api is not used: remove the parameter");
    expect(within(mailer).queryByText("on this card")).toBeNull();
    // It stops no deploy, so it is no key that needs the viewer.
    expect((await screen.findByRole("status")).textContent).not.toContain("MAILER_TOKEN");
    await userEvent.click(within(mailer).getByRole("button", { name: "Set" }));
    const editor = screen.getByRole("group", { name: "Set MAILER_TOKEN" });
    expect(within(editor).queryByRole("button", { name: "Save to notes-api" })).toBeNull();
  });

  it("detaches a convention store by turning the convention off, after a dialog that lists the keys", async () => {
    const { setBindings } = renderEnv("notes-api");
    await row("CACHE_TTL");
    await userEvent.click(screen.getByRole("button", { name: "Detach notes-api-values" }));
    const dialog = await screen.findByRole("dialog", { name: "Detach notes-api-values?" });
    expect(dialog.textContent).toContain("noConvention");
    await userEvent.click(within(dialog).getByRole("button", { name: "Detach" }));
    expect(setBindings).toHaveBeenLastCalledWith(
      "notes-api",
      { stores: [], pins: {}, aliases: {}, noConvention: true },
      { stores: [], keys: [] },
    );
  });
});

describe("Recipe panel", () => {
  it("diffs the stored recipe against the previous deploy, in a summary and as JSON", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const graph = buildGraph(demoGraph(Date.now()));
    render(<RecipePanel cardId={"notes" as CardId} recipes={source.recipes} graph={graph} />);
    const banner = await screen.findByText(/since/);
    expect(banner.textContent).toContain("STRIPE_KEY added");
    expect(banner.textContent).toContain("MAX_UPLOAD rules changed");
    expect(banner.textContent).toContain("BUILT_AT new value");
    expect(screen.getByText("new each deploy")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "JSON" }));
    await userEvent.click(screen.getByRole("switch", { name: "Only changes (±3 lines)" }));
    const code = screen.getByLabelText("Compiled recipe JSON");
    expect(within(code).getAllByLabelText("added").length).toBeGreaterThan(0);
    expect(code.textContent).toContain("unchanged lines");
  });
});
