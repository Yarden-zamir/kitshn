import { buildGraph, type CardId } from "@kitshn/core/client";
import type { StoreConsumers } from "@kitshn/edge/reads";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import { DEMO_KEY_ACTIONS } from "../rooms/demo-keys.ts";
import type { RunAction } from "../rooms/actions.ts";
import { presetAction, presetOf, type PresetDraft } from "./key-health.ts";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import type { StoreList } from "./stores.ts";
import { StoreEditor, type AddRequest } from "./StoreEditor.tsx";

beforeEach(() => localStorage.clear());

function renderStore(
  cardId: string,
  usage = (answer: StoreConsumers) => answer,
  list = (answer: StoreList) => answer,
) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const { list: askList } = source.stores;
  vi.spyOn(source.stores, "list").mockImplementation(async (...args) => list(await askList(...args)));
  const { consumers: askConsumers } = source.stores;
  const consumers = vi
    .spyOn(source.stores, "consumers")
    .mockImplementation(async (...args) => usage(await askConsumers(...args)));
  const now = Date.now();
  const graph = buildGraph(demoGraph(now));
  const card = graph.cards.get(cardId as CardId)!;
  const run = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, data: {} }));
  const runAction = vi.fn<RunAction>(async () => ({
    ok: true,
    data: { kind: "done", jobId: "j1", exitCode: 0 },
  }));
  const setBindings = vi.spyOn(source.stores, "setBindings");
  const read = vi.spyOn(source.stores, "read");
  const del = vi.spyOn(source.stores, "delete");
  const set = vi.spyOn(source.stores, "set");
  const configureActions = vi.spyOn(source.stores, "configureActions");
  const editor = (addRequest: AddRequest | null) => (
    <StoreEditor
      addRequest={addRequest}
      card={card}
      stores={source.stores}
      run={run as never}
      graph={graph}
      nav={{ onOpenCard: vi.fn() }}
      schedules={source.actionSchedules}
      runAction={runAction}
      now={now}
    />
  );
  const { rerender } = render(editor(null));
  return {
    consumers,
    start: (secret: boolean) => rerender(editor({ secret })),
    link: (...names: string[]) =>
      rerender(
        editor({
          keys: names.map((name) => ({
            key: name.replace(":plain", ""),
            secret: !name.endsWith(":plain"),
          })),
        }),
      ),
    setBindings,
    read,
    del,
    set,
    run,
    runAction,
    configureActions,
  };
}

const key = (name: string) => screen.findByRole("listitem", { name });

describe("the keys that a link asks for", () => {
  const form = () => within(screen.getByRole("form", { name: "Add a key" }));
  const name = () => form().getByLabelText("Key") as HTMLInputElement;
  const value = () => form().getByLabelText("Value") as HTMLInputElement;
  const secret = () => (form().getByRole("switch", { name: "Secret" }) as HTMLInputElement).checked;
  const save = () => userEvent.click(form().getByRole("button", { name: "Add key" }));
  const asks = async (wanted: string, sealed: boolean) => {
    await waitFor(() => expect(name().value).toBe(wanted));
    await waitFor(() => expect(document.activeElement).toBe(value()));
    expect([secret(), value().value, value().type]).toEqual([sealed, "", sealed ? "password" : "text"]);
  };

  it("come one after the other, with the cursor in the value, and only Save saves", async () => {
    const shown = vi.spyOn(Element.prototype, "scrollIntoView");
    const { link, set } = renderStore("secrets");
    link("STRIPE_KEY", "CF_API_TOKEN", "SITE_URL:plain");
    await asks("STRIPE_KEY", true);
    expect(set).not.toHaveBeenCalled();
    await userEvent.type(value(), "sk");
    await save();
    // The card holds CF_API_TOKEN.
    await asks("SITE_URL", false);
    expect(screen.queryByText(/That was all/)).toBeNull();
    await userEvent.type(value(), "https://example.com");
    await save();
    const done = await screen.findByText("That was all. The deploy can run again.");
    // On a phone it would stand below the fold.
    expect(shown.mock.contexts.at(-1)).toBe(done);
    expect(name().value).toBe("");
    expect(set.mock.calls).toEqual([
      ["secrets", "STRIPE_KEY", "sk", false, true],
      ["secrets", "SITE_URL", "https://example.com", false, false],
    ]);
  });

  it("say so when the card holds all of them", async () => {
    const { link } = renderStore("secrets");
    link("CF_API_TOKEN");
    await screen.findByText("This card holds these keys already. The deploy can run again.");
    expect(name().value).toBe("");
  });

  it("leave a draft as it is, and come after it", async () => {
    const { link } = renderStore("secrets");
    await key("CF_API_TOKEN");
    await userEvent.type(name(), "MINE");
    await userEvent.type(value(), "draft");
    link("SITE_URL:plain");
    await screen.findByText("Your draft stays. Save it, and the form asks for SITE_URL.");
    expect([name().value, value().value, value().type]).toEqual(["MINE", "draft", "password"]);
    await save();
    await asks("SITE_URL", false);
  });

  it("stay after a save that failed, and start over with another link", async () => {
    const { link, set } = renderStore("secrets");
    link("STRIPE_KEY", "SITE_URL:plain");
    await asks("STRIPE_KEY", true);
    set.mockRejectedValueOnce(new Error("needs an approval"));
    await userEvent.type(value(), "sk");
    await save();
    await screen.findByText("needs an approval");
    expect([name().value, value().value]).toEqual(["STRIPE_KEY", "sk"]);
    await userEvent.clear(value());
    link("OTHER");
    await asks("OTHER", true);
  });
});

describe("Store editor consumers", () => {
  it("seals a draft immediately and never exposes it through the Value shortcut", async () => {
    const { start } = renderStore("secrets");
    await key("CF_API_TOKEN");
    start(false);
    const input = () => screen.getByLabelText("Value") as HTMLInputElement;
    expect(input().type).toBe("text");
    await userEvent.type(screen.getByPlaceholderText("API_TOKEN"), "EXAMPLE");
    await userEvent.type(input(), "draft");
    start(true);
    await waitFor(() => expect(input().type).toBe("password"));
    start(false);
    await waitFor(() => expect(input().type).toBe("password"));
    expect(input().value).toBe("draft");
    expect(screen.getByText(/draft is still secret/)).toBeTruthy();
  });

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

  it("shows a key on the card of an app as read by that app, not as unused", async () => {
    renderStore("notes-api");
    const own = await key("WEBHOOK_SECRET");
    expect(await within(own).findByText("ok for 1 app")).toBeTruthy();
    expect(within(own).queryByText("unused")).toBeNull();
    expect(within(own).getByRole("list", { name: "Apps that read WEBHOOK_SECRET" }).textContent).toContain(
      "its own card, not in previews",
    );
  });

  it("says that a key of the card is not used while the workflow gives it, also before a save", async () => {
    renderStore("notes-api");
    const mailer = await key("MAILER_TOKEN");
    expect(await within(mailer).findByText("not used")).toBeTruthy();
    expect(within(mailer).queryByText(/^ok for/)).toBeNull();
    expect(within(mailer).getByRole("list", { name: "Apps that read MAILER_TOKEN" }).textContent).toContain(
      "KITSHN_MAILER_TOKEN of the workflow gives it, so MAILER_TOKEN of notes-api is not used",
    );
    await userEvent.click(within(mailer).getByRole("button", { name: "Edit" }));
    await userEvent.type(within(mailer).getByLabelText("Value"), "mail_new_value");
    expect(await within(mailer).findByText("No app takes this value:")).toBeTruthy();
    expect(within(mailer).getByRole("button", { name: "Save" })).toBeTruthy();
  });

  it("calls no key unused on a card whose every key an app takes, and names that app", async () => {
    const { consumers } = renderStore("unused-secrets", (answer) => ({
      ...answer,
      all: [{ cardId: "notes", appKey: "web" }],
    }));
    const pass = await key("MAIL_PASS");
    await waitFor(() => expect(consumers).toHaveBeenCalled());
    expect(await screen.findByText("Read by")).toBeTruthy();
    expect(screen.getByRole("button", { name: "notes" })).toBeTruthy();
    expect(within(pass).queryByText("unused")).toBeNull();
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

  it("covers a plain value that the viewer may not read, and never takes it for an empty one", async () => {
    const { read } = renderStore("flags", undefined, (answer) => ({ ...answer, values: {} }));
    const row = await key("MAX_UPLOAD");
    expect(row.textContent).toContain("••••");
    await userEvent.click(within(row).getByRole("button", { name: "Edit" }));
    expect(within(row).getByPlaceholderText("Type a new value")).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    await userEvent.click(within(row).getByRole("button", { name: "Reveal" }));
    await waitFor(() => expect(read).toHaveBeenCalledWith("flags", "MAX_UPLOAD"));
    await waitFor(() => expect(row.textContent).not.toContain("••••"));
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

describe("What somebody typed", () => {
  const adding = () => within(screen.getByRole("form", { name: "Add a key" }));
  const typeNew = async (name: string, value: string) => {
    await userEvent.type(adding().getByLabelText("Key"), name);
    await userEvent.type(adding().getByLabelText("Value"), value);
  };
  /** A save that waits for the test. */
  const held = () => {
    const wait: { resolve: () => void; reject: (error: Error) => void } = {} as never;
    const save = () => new Promise<void>((resolve, reject) => Object.assign(wait, { resolve, reject }));
    return { save, wait };
  };

  it("says at once that a key which steers programs keeps whole-store runs from starting", async () => {
    renderStore("secrets");
    await key("API_KEY").catch(() => null);
    await typeNew("GIT_TOKEN", "x");
    expect(adding().queryByRole("note")).toBeNull();
    await userEvent.clear(adding().getByLabelText("Key"));
    await typeNew("BASH_ENV", "x");
    expect(adding().getByRole("note").textContent).toContain("BASH_ENV changes how programs start");
    expect(adding().getByRole("button", { name: "Add key" })).toHaveProperty("disabled", false);
  });

  it("never replaces a key that is there: the form leads to Edit, with the value", async () => {
    const { set } = renderStore("secrets");
    await key("CF_API_TOKEN");
    await typeNew("CF_API_TOKEN", "new");
    expect(adding().getByText("This card has CF_API_TOKEN already. Use Edit to change it.")).toBeTruthy();
    expect(adding().getByRole("button", { name: "Add key" }).matches(":disabled")).toBe(true);
    await userEvent.type(adding().getByLabelText("Value"), "{Enter}");
    expect(set).not.toHaveBeenCalled();
    await userEvent.click(adding().getByRole("button", { name: "Edit CF_API_TOKEN" }));
    const edit = within(await screen.findByRole("group", { name: "Edit CF_API_TOKEN" }));
    expect((edit.getByLabelText("Value") as HTMLInputElement).value).toBe("new");
    expect((adding().getByLabelText("Key") as HTMLInputElement).value).toBe("");
    await userEvent.click(edit.getByRole("button", { name: "Save" }));
    expect(set.mock.calls).toEqual([["secrets", "CF_API_TOKEN", "new", false, true]]);
  });

  it("says so where the keys are not to be seen", async () => {
    renderStore("secrets", undefined, () => {
      throw new Error("no");
    });
    await screen.findByText(/Could not list the keys/);
    await typeNew("CF_API_TOKEN", "new");
    expect(adding().getByText(/If it has CF_API_TOKEN, this replaces it/)).toBeTruthy();
  });

  it("asks before a secret goes, also one that no app reads", async () => {
    const { del } = renderStore("secrets", (answer) => ({ ...answer, consumers: [], all: [] }));
    const token = await key("CF_API_TOKEN");
    await userEvent.click(within(token).getByRole("button", { name: "Edit" }));
    await userEvent.click(within(token).getByRole("button", { name: "Delete key" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete CF_API_TOKEN?" });
    expect(dialog.textContent).toContain("Nobody can bring a deleted secret back.");
    expect(del).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("secrets", "CF_API_TOKEN", false, true));
  });

  it("stays in the form until it is saved, and is sent once", async () => {
    const { set } = renderStore("secrets");
    const token = await key("CF_API_TOKEN");
    const { save, wait } = held();
    set.mockImplementation(save);
    await userEvent.click(within(token).getByRole("button", { name: "Edit" }));
    const edit = within(token);
    await userEvent.type(edit.getByLabelText("Value"), "long secret");
    await userEvent.click(edit.getByRole("button", { name: "Save" }));
    await userEvent.click(edit.getByRole("button", { name: "Saving…" }));
    expect(set).toHaveBeenCalledOnce();
    wait.reject(new Error("Passkey confirmation cancelled."));
    await screen.findByText("Passkey confirmation cancelled.");
    expect((edit.getByLabelText("Value") as HTMLInputElement).value).toBe("long secret");
    await userEvent.click(edit.getByRole("button", { name: "Save" }));
    wait.resolve();
    await waitFor(() => expect(edit.queryByLabelText("Value")).toBeNull());
  });

  it("keeps the preview value when only that one was refused", async () => {
    const { set } = renderStore("secrets");
    const token = within(await key("CF_API_TOKEN"));
    set.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("no"));
    await userEvent.click(token.getByRole("button", { name: "Edit" }));
    await userEvent.type(token.getByLabelText("Value"), "one");
    await userEvent.type(token.getByLabelText(/^Preview value/), "two");
    await userEvent.click(token.getByRole("button", { name: "Save" }));
    await screen.findByText("no");
    expect((token.getByLabelText("Value") as HTMLInputElement).value).toBe("");
    expect((token.getByLabelText(/^Preview value/) as HTMLInputElement).value).toBe("two");
  });

  it("leaves the form when it goes on by itself after its approvals", async () => {
    const { set } = renderStore("secrets");
    const token = within(await key("CF_API_TOKEN"));
    set.mockRejectedValueOnce(
      new PluginOpRefused("This waits for an approval.", false, null, { askId: "a", combined: true }),
    );
    await userEvent.click(token.getByRole("button", { name: "Edit" }));
    await userEvent.type(token.getByLabelText("Value"), "one");
    await userEvent.click(token.getByRole("button", { name: "Save" }));
    await screen.findByText("This waits for an approval.");
    expect(token.queryByLabelText("Value")).toBeNull();
  });

  it("shows whether previews get a key from the list, where the map says nothing about it", async () => {
    let allowInPreviews = false;
    const bare = (answer: StoreList) => ({
      ...answer,
      keys: answer.keys.map((each) => (each.key === "NO_SETTINGS" ? { ...each, allowInPreviews } : each)),
    });
    const { run } = renderStore("secrets", undefined, (answer) =>
      bare({ ...answer, keys: [...answer.keys, { ...answer.keys[0]!, key: "NO_SETTINGS" }] }),
    );
    const previews = () =>
      within(screen.getByRole("listitem", { name: "NO_SETTINGS" })).getByLabelText<HTMLInputElement>(
        "Previews",
      );
    await key("NO_SETTINGS");
    expect(previews().checked).toBe(false);
    allowInPreviews = true;
    await userEvent.click(previews());
    expect(run).toHaveBeenCalledWith("card.set_capability", {
      cardId: "secrets",
      capability: "values_meta",
      config: { keys: { NO_SETTINGS: { allowInPreviews: true } } },
    });
    await waitFor(() => expect(previews().checked).toBe(true));
  });

  it("adds a new key once, however often somebody presses", async () => {
    const { set } = renderStore("secrets");
    await key("CF_API_TOKEN");
    const { save, wait } = held();
    set.mockImplementation(save);
    await typeNew("NEW_ONE", "v");
    const add = adding().getByRole("button", { name: "Add key" });
    fireEvent.click(add);
    fireEvent.submit(screen.getByRole("form", { name: "Add a key" }));
    expect(set).toHaveBeenCalledOnce();
    expect((adding().getByLabelText("Key") as HTMLInputElement).value).toBe("NEW_ONE");
    wait.resolve();
    await waitFor(() => expect((adding().getByLabelText("Key") as HTMLInputElement).value).toBe(""));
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

describe("The health of each key", () => {
  const health = async (name: string) =>
    within(await key(name)).findByRole("group", { name: `Health of ${name}` });

  it("shows expiry and test stickers, with the scrubbed error of a failing test in a tooltip, and nothing on a plain key", async () => {
    renderStore("secrets");
    expect((await health("ANTHROPIC_API_KEY")).textContent).toContain("Expires in 5d");
    const cf = await health("CF_API_TOKEN");
    expect(cf.textContent).toContain("Expired");
    await waitFor(() => expect(cf.textContent).toContain("Test failed · 2h ago"));
    const failed = within(cf).getByText("Test failed · 2h ago").closest("[aria-describedby]")!;
    expect(document.getElementById(failed.getAttribute("aria-describedby")!)?.textContent).toBe(
      "HTTP 401, expected 200 to 299.",
    );
    await waitFor(async () => expect((await health("GITHUB_TOKEN")).textContent).toContain("OK · 3h ago"));
    expect(
      within(await key("DATABASE_URL")).queryByRole("group", { name: "Health of DATABASE_URL" }),
    ).toBeNull();
  });

  it("runs the test and rotate Actions of a key, and links its rotate page safely", async () => {
    const { runAction } = renderStore("secrets");
    const cf = await health("CF_API_TOKEN");
    await userEvent.click(within(cf).getByRole("button", { name: "Test now" }));
    await waitFor(() =>
      expect(runAction).toHaveBeenCalledWith(
        "secrets",
        expect.objectContaining({ name: "test_key_c4f9q2" }),
        {},
        { passkey: false },
      ),
    );
    expect(await screen.findByText("Key test passed.")).toBeTruthy();
    const rotate = within(cf).getByRole("link", { name: "Rotate →" });
    expect(rotate.getAttribute("href")).toBe("https://dash.cloudflare.com/profile/api-tokens");
    expect(rotate.getAttribute("rel")).toBe("noopener noreferrer");
    // The tooltip names the host that the link opens.
    expect(
      document.getElementById(rotate.closest("[aria-describedby]")!.getAttribute("aria-describedby")!)
        ?.textContent,
    ).toBe("Opens dash.cloudflare.com");
    await userEvent.click(within(await health("GITHUB_TOKEN")).getByRole("button", { name: "Rotate now" }));
    await waitFor(() =>
      expect(runAction).toHaveBeenLastCalledWith(
        "secrets",
        expect.objectContaining({ name: "rotate_github_token" }),
        {},
        { passkey: false },
      ),
    );
  });

  it("saves a one-click test as a hidden http Action with its schedule, then names it as the testAction of the key", async () => {
    const { run, configureActions } = renderStore("secrets");
    const db = await key("DATABASE_URL");
    await userEvent.click(within(db).getByRole("button", { name: "Details" }));
    const preset = within(db).getByRole("group", { name: "One-click test of DATABASE_URL" });
    await userEvent.click(within(preset).getByRole("button", { name: "GitHub token" }));
    await userEvent.click(within(preset).getByRole("button", { name: "Save test" }));
    await waitFor(() => expect(configureActions).toHaveBeenCalled());
    const [cardId, actions] = configureActions.mock.calls[0]!;
    expect(cardId).toBe("secrets");
    // A new random name and a neutral title: neither names the key, which they would show to people who may not.
    const name = Object.keys(actions ?? {}).find((each) => !Object.hasOwn(DEMO_KEY_ACTIONS, each));
    expect(name).toMatch(/^test_key_[a-z0-9]{6}$/);
    expect(actions?.[name!]).toEqual({
      kind: "http",
      title: "Key test",
      level: "control",
      hidden: true,
      url: "https://api.github.com/user",
      headers: {
        Authorization: "Bearer {secret:DATABASE_URL}",
        Accept: "application/vnd.github+json",
        "User-Agent": "kitshn",
      },
      schedule: "0 */8 * * *",
    });
    // The Actions that the card holds stay, without what only kitshn writes.
    expect(Object.keys(actions ?? {})).toContain("test_key_c4f9q2");
    expect(JSON.stringify(actions)).not.toContain("grantedBy");
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("card.set_capability", {
        cardId: "secrets",
        capability: "values_meta",
        config: { keys: { DATABASE_URL: { testAction: name } } },
      }),
    );
  });

  it("goes on with a one-click test whose Action waited for the passkey", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const card = buildGraph(demoGraph(Date.now())).cards.get("secrets" as CardId)!;
    const run = vi.fn(async () => ({ ok: true, data: { changeId: "chg-1" } }));
    const configureActions = vi.fn(async (_cardId: CardId, _actions: unknown): Promise<void> => {
      throw new Error("It waits for your passkey.");
    });
    const view = (shown: typeof card) => (
      <StoreEditor card={shown} stores={{ ...source.stores, configureActions }} run={run as never} />
    );
    const { rerender } = render(view(card));
    const db = await key("DATABASE_URL");
    await userEvent.click(within(db).getByRole("button", { name: "Details" }));
    const preset = () => within(within(db).getByRole("group", { name: "One-click test of DATABASE_URL" }));
    await userEvent.click(preset().getByRole("button", { name: "GitHub token" }));
    await userEvent.click(preset().getByRole("button", { name: "Save test" }));
    await screen.findByText("It waits for your passkey.");
    // After the passkey the page sends that call again by itself, so the card has the Action now.
    const [, actions] = configureActions.mock.calls[0]!;
    const name = Object.keys(actions as object).find((each) => !Object.hasOwn(DEMO_KEY_ACTIONS, each))!;
    const held = { version: 9, grantedBy: null, config: actions } as never;
    rerender(view({ ...card, capabilities: { ...card.capabilities, actions: held } }));
    await userEvent.click(preset().getByRole("button", { name: "Save test" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        "card.set_capability",
        expect.objectContaining({
          config: expect.objectContaining({
            keys: expect.objectContaining({ DATABASE_URL: { testAction: name } }),
          }),
        }),
      ),
    );
    expect(configureActions).toHaveBeenCalledTimes(1);
  });

  it("reads the health of the Actions once one starts on its own, by a trigger too", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const schedules = vi.fn(source.actionSchedules);
    const graph = buildGraph(demoGraph(Date.now()));
    const card = graph.cards.get("notes-secrets" as CardId)!;
    const view = (shown: typeof card) => (
      <StoreEditor
        card={shown}
        stores={source.stores}
        run={vi.fn() as never}
        graph={graph}
        nav={{ onOpenCard: vi.fn() }}
        schedules={schedules}
        runAction={vi.fn<RunAction>()}
      />
    );
    const { actions: _, ...rest } = card.capabilities;
    const { rerender } = render(view({ ...card, capabilities: rest }));
    await key("DB_PASSWORD");
    expect(schedules).not.toHaveBeenCalled();
    // As after Save test: the card now holds an Action that a webhook starts.
    const hook = {
      kind: "http",
      title: "Hook",
      level: "control",
      url: "https://x.example",
      trigger: "webhook",
    };
    const actions = { version: 1, config: { hook }, grantedBy: null };
    rerender(view({ ...card, capabilities: { ...rest, actions } }));
    await waitFor(() => expect(schedules).toHaveBeenCalledWith("notes-secrets", { interactive: false }));
  });

  it("updates the own test of a key in place, and keeps every other Action", async () => {
    const { run, configureActions } = renderStore("secrets");
    const cf = await key("CF_API_TOKEN");
    await userEvent.click(within(cf).getByRole("button", { name: "Details" }));
    const preset = within(cf).getByRole("group", { name: "One-click test of CF_API_TOKEN" });
    expect(preset.textContent).toContain("test_key_c4f9q2");
    await userEvent.click(within(preset).getByRole("button", { name: "Save test" }));
    await waitFor(() => expect(configureActions).toHaveBeenCalled());
    const [, actions] = configureActions.mock.calls[0]!;
    expect(Object.keys(actions ?? {}).sort()).toEqual(Object.keys(DEMO_KEY_ACTIONS).sort());
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        "card.set_capability",
        expect.objectContaining({
          // The key names that test already, so nothing about it changes.
          config: { keys: { CF_API_TOKEN: {} } },
        }),
      ),
    );
  });

  it("opens Details on the saved test, and offers the Actions of the card", async () => {
    renderStore("secrets");
    const gh = await key("GITHUB_TOKEN");
    await userEvent.click(within(gh).getByRole("button", { name: "Details" }));
    const preset = within(gh).getByRole("group", { name: "One-click test of GITHUB_TOKEN" });
    expect(within(preset).getByRole("button", { name: "GitHub token" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    await userEvent.click(within(gh).getByRole("button", { name: "Rotate Action from card" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "rotate_github_token" }));
    expect((within(gh).getByLabelText("Rotate Action") as HTMLInputElement).value).toBe(
      "rotate_github_token",
    );
  });

  it("refuses a custom test whose header holds no reference to the key", async () => {
    const { configureActions } = renderStore("secrets");
    const db = await key("DATABASE_URL");
    await userEvent.click(within(db).getByRole("button", { name: "Details" }));
    const preset = within(db).getByRole("group", { name: "One-click test of DATABASE_URL" });
    await userEvent.click(within(preset).getByRole("button", { name: "Custom HTTPS" }));
    await userEvent.type(within(preset).getByLabelText("URL"), "https://api.example.com/v1/me");
    await userEvent.clear(within(preset).getByLabelText("Value"));
    await userEvent.type(within(preset).getByLabelText("Value"), "Bearer pasted-raw-key");
    const save = within(preset).getByRole("button", { name: "Save test" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(preset.textContent).toContain("{secret:DATABASE_URL}");
    await userEvent.type(within(preset).getByLabelText("Value"), " {{secret:DATABASE_URL}");
    expect(save.disabled).toBe(false);
    expect(configureActions).not.toHaveBeenCalled();
  });

  it("edits the metadata of a key and refuses a rotate URL that is not https", async () => {
    const { run } = renderStore("secrets");
    const session = await key("SESSION_KEY");
    await userEvent.click(within(session).getByRole("button", { name: "Details" }));
    const details = within(session).getByRole("group", { name: "Details of SESSION_KEY" });
    await userEvent.type(within(details).getByLabelText("Rotate URL"), "http://example.com");
    // The problem shows next to its field.
    const rotateUrl = within(details).getByLabelText("Rotate URL");
    expect(rotateUrl.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(rotateUrl.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "https://",
    );
    expect(
      (within(details).getByRole("button", { name: "Save details" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await userEvent.clear(within(details).getByLabelText("Rotate URL"));
    await userEvent.type(within(details).getByLabelText("Description"), "Cookie signing key");
    await userEvent.type(within(details).getByLabelText("Expires on (UTC)"), "2031-01-31");
    await userEvent.click(within(details).getByRole("button", { name: "Save details" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        "card.set_capability",
        expect.objectContaining({
          config: {
            keys: {
              SESSION_KEY: {
                description: "Cookie signing key",
                expiresAt: Date.UTC(2031, 0, 31, 23, 59, 59),
              },
            },
          },
        }),
      ),
    );
  });
});

describe("presetOf", () => {
  it("reads back every preset that a one-click test saves, with its URL and header", () => {
    const drafts: PresetDraft[] = [
      { preset: "cloudflare", url: "", header: "Authorization", value: "" },
      { preset: "github", url: "", header: "Authorization", value: "" },
      { preset: "bearer", url: "https://api.example.com/me", header: "Authorization", value: "" },
      { preset: "custom", url: "https://api.example.com/v1", header: "X-Api-Key", value: "{secret:API_KEY}" },
    ];
    for (const draft of drafts) {
      const read = presetOf(presetAction(draft, "API_KEY", true), "API_KEY", true);
      expect(read?.preset).toBe(draft.preset);
      if (draft.preset === "bearer" || draft.preset === "custom") expect(read?.url).toBe(draft.url);
      if (draft.preset === "custom") expect([read?.header, read?.value]).toEqual([draft.header, draft.value]);
    }
    expect(presetOf({ kind: "command", run: "true" }, "API_KEY", true)).toBeNull();
  });
});
