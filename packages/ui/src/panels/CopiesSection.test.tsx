// "Copies" in Settings (issue #759): what an owner reads on each kind of day, and that the recovery key stays here.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopiesSection } from "./CopiesSection.tsx";
import { httpCopies, type CopiesSource, type MayCopy } from "./copies.ts";
import { demoCopies, type CopyState } from "./demo-copies.ts";
import { useLoad } from "./load.tsx";
import { REFUSED_INSTALLATION, type InstallationRead } from "./source.ts";

const DAY = 24 * 60 * 60_000;
const KEY = "c2VjcmV0LXJlY292ZXJ5LWtleS1mb3ItdGhlLXRlc3Q=";
type Status = InstallationRead["copies"];

const saved: { name: string; text: Promise<string> }[] = [];
beforeEach(() => {
  saved.length = 0;
  let file: File | null = null;
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (each: File) => ((file = each), "blob:x") }));
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, text: file!.text() });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const OWNER: MayCopy = { owner: true, list: true, make: true };
function Section({
  source,
  status,
  may = OWNER,
}: {
  readonly source: CopiesSource;
  readonly status: () => Status;
  readonly may?: MayCopy;
}) {
  const { state, reload } = useLoad(async () => ({ copies: status() }) as InstallationRead);
  return (
    <CopiesSection
      source={source}
      may={may}
      read={state}
      onReload={reload}
      now={Date.now()}
      onInfrastructure={() => {}}
    />
  );
}

async function show(state: CopyState, over: Partial<CopiesSource> = {}) {
  const demo = demoCopies(async () => {}, state);
  const view = render(<Section source={{ ...demo.source, ...over }} status={demo.status} />);
  await waitFor(() => expect(screen.queryByText("Loading the copies…")).toBeNull());
  return view;
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const row = (text: string | RegExp) => within(screen.getByText(text).closest("li")!);

describe("Copies", () => {
  it("says on a normal day in one line when the last copy was made, with Download beside it", async () => {
    await show("normal");
    const last = row("Last copy");
    expect(last.getByText(/^(Today|Yesterday) 0?3:00.*, 0\.4\sMB$/)).toBeTruthy();
    await userEvent.click(last.getByRole("button", { name: "Download" }));
    expect(await last.findByText("Saved. Every owner gets a message about it.")).toBeTruthy();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toMatch(/^kitshn-.+-daily\.json$/);
    expect(screen.queryByText(/did not work|missing|stay closed/)).toBeNull();
  });

  it("offers the first copy on a fresh installation, and shows it once it is made", async () => {
    await show("fresh");
    await userEvent.click(row("No copy yet").getByRole("button", { name: "Make a copy now" }));
    expect(await screen.findByText(/^Today /)).toBeTruthy();
    expect(screen.getByText("Made a copy.")).toBeTruthy();
    expect(screen.queryByText("No copy yet")).toBeNull();
  });

  it("shows the new state also when a copy made by hand fails", async () => {
    const { source, status } = demoCopies(async () => {}, "normal");
    let problem: Status["problem"] = null;
    const make = async () => {
      problem = { at: 1, since: 1, beforeUpdate: false, message: "The storage refused the copy." };
      throw new Error("The storage refused the copy.");
    };
    render(<Section source={{ ...source, make }} status={() => ({ ...status(), problem })} />);
    await userEvent.click(await screen.findByRole("button", { name: "Make a copy now" }));
    expect(await screen.findByText("The last copy did not work")).toBeTruthy();
  });

  it.each([
    ["failed", "The last copy did not work", /^The storage refused the copy\. No new one works since .+\.$/],
    [
      "update-failed",
      "The copy before an update is missing",
      /^It did not reach the storage\. No new one works since/,
    ],
    ["no-storage", "No new copies: kitshn has no storage", /^Connect the storage under Infrastructure\.$/],
    ["no-key", "No new copies: kitshn has no recovery key", /^Run the installer again\. It makes one\.$/],
    ["unknown-entry", "Last copy", /Without 2 entries that this version does not know\. Update kitshn/],
    ["key-unseen", "Save the recovery key", /^Nobody looked at it yet\. Without it, the secrets/],
  ] as const)("says what is wrong and what to do: %s", async (state, name, text) => {
    await show(state);
    expect(row(name).getByText(text)).toBeTruthy();
  });

  it("says since when copies fail, not when a quiet kitshn made its last one", async () => {
    const { source, status } = demoCopies(async () => {}, "failed");
    const { last, problem } = status();
    const old = { ...last!, at: Date.now() - 90 * DAY };
    const now = { ...problem!, since: new Date().setHours(0, 0, 0, 0) };
    render(<Section source={source} status={() => ({ ...status(), last: old, problem: now })} />);
    expect((await screen.findByText(/No new one works since/)).textContent).toMatch(/ since today /);
  });

  it("offers nothing that cannot work without storage", async () => {
    const { source, status } = demoCopies(async () => {}, "normal");
    render(<Section source={source} status={() => ({ ...status(), missing: "storage" })} />);
    expect(await screen.findByText("Last copy")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Download|Make a copy now|Older copies/ })).toBeNull();
    expect(button("Infrastructure")).toBeTruthy();
  });

  it("says why an owner may not have a copy now, and offers nothing", async () => {
    await show("not-now");
    expect(screen.getByText(/stricter check than a passkey login.*Ask another owner/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows somebody who owns nothing only what their share gives", async () => {
    const demo = demoCopies(async () => {}, "normal");
    const names = () => screen.getAllByRole("button").map((each) => each.textContent);
    const open = async (may: Omit<MayCopy, "owner">, status = demo.status) => {
      const view = render(<Section source={demo.source} status={status} may={{ owner: false, ...may }} />);
      await waitFor(() => expect(screen.queryByText("Loading the copies…")).toBeNull());
      return view;
    };
    const both = await open({ list: true, make: true });
    expect(names()).toEqual(["Make a copy now", "Older copies"]);
    await userEvent.click(button("Older copies"));
    await screen.findByRole("list", { name: "Older copies" });
    expect(screen.queryByText(/ecovery key|on a machine|Download/)).toBeNull();
    both.unmount();
    const one = await open({ list: false, make: true });
    expect(names()).toEqual(["Make a copy now"]);
    one.unmount();
    // Without the right to read the state of this installation.
    await open({ list: true, make: true }, () => {
      throw new Error(REFUSED_INSTALLATION);
    });
    expect(names()).toEqual(["Make a copy now", "Show the copies"]);
    await userEvent.click(button("Make a copy now"));
    expect(await screen.findByText(/^The last copy is from today .*It holds everything\.$/)).toBeTruthy();
  });

  it("says that nothing changed when kitshn answers the last copy", async () => {
    const { source, status } = demoCopies(async () => {}, "normal");
    const [newest] = await source.list();
    await show("normal", { make: async () => newest! });
    const last = status().last!.at;
    expect(newest!.at).toBe(last);
    await userEvent.click(button("Make a copy now"));
    expect(
      await screen.findByText("Nothing changed since the last copy, so there is no new one."),
    ).toBeTruthy();
  });

  it.each([
    ["passkey-declined", "Passkey confirmation cancelled."],
    ["passkey-timeout", "Passkey confirmation timed out. Try again."],
    ["download-stops", "The download stopped before the end, so nothing is saved. Try again."],
  ] as const)("keeps the button for another try: %s", async (state, says) => {
    await show(state);
    await userEvent.click(button("Download"));
    expect(await screen.findByText(says)).toBeTruthy();
    expect((button("Download") as HTMLButtonElement).disabled).toBe(false);
    expect(saved).toEqual([]);
  });

  it("downloads the newest copy at that moment, not the one that the page knew", async () => {
    const newest = { name: "newer.json", at: Date.now(), bytes: 2, reason: "daily" as const };
    const read = vi.fn(async () => new Blob(["{}"]));
    await show("normal", { list: async () => [newest], read });
    await userEvent.click(button("Download"));
    await waitFor(() => expect(read).toHaveBeenCalledWith(newest, expect.any(Function)));
  });

  it("lists the older copies on one tap, with a few of many first", async () => {
    await show("many");
    await userEvent.click(button("Older copies"));
    const list = within(await screen.findByRole("list", { name: "Older copies" }));
    expect(list.getAllByRole("listitem")).toHaveLength(6);
    expect(list.getByText(/, before an update$/)).toBeTruthy();
    expect(list.getByText(/, before a return$/)).toBeTruthy();
    await userEvent.click(button(/^Show \d+ more$/));
    expect(list.getAllByRole("listitem")).toHaveLength(32);
    await userEvent.click(list.getAllByRole("button", { name: "Download" })[0]!);
    await waitFor(() => expect(saved).toHaveLength(1));
  });
});

describe("a file that waits for a tap, as on a phone", () => {
  const shared: string[] = [];
  beforeEach(() => {
    shared.length = 0;
    // The first tap is too old once the file is here.
    let allowed = false;
    Object.assign(navigator, {
      standalone: true,
      canShare: () => true,
      share: async ({ files }: { readonly files: readonly File[] }) => {
        if (!allowed) {
          allowed = true;
          throw new DOMException("no tap", "NotAllowedError");
        }
        shared.push(files[0]!.name);
      },
    });
  });
  afterEach(() => {
    for (const name of ["standalone", "canShare", "share"]) Reflect.deleteProperty(navigator, name);
  });

  it("goes when a newer copy takes the place of its row", async () => {
    await show("normal");
    await userEvent.click(button("Download"));
    expect(await screen.findByRole("button", { name: "Save the file" })).toBeTruthy();
    await userEvent.click(button("Make a copy now"));
    expect(await screen.findByText("Made a copy.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save the file" })).toBeNull();
    await userEvent.click(button("Download"));
    await waitFor(() => expect(shared).toEqual([expect.stringMatching(/-asked\.json$/)]));
  });

  it("goes with the list that it stands in", async () => {
    await show("normal");
    await userEvent.click(button("Older copies"));
    const list = within(await screen.findByRole("list", { name: "Older copies" }));
    await userEvent.click(list.getAllByRole("button", { name: "Download" })[0]!);
    expect(await list.findByRole("button", { name: "Save the file" })).toBeTruthy();
    await userEvent.click(button("Older copies"));
    await userEvent.click(button("Older copies"));
    await screen.findByRole("list", { name: "Older copies" });
    expect(screen.queryByRole("button", { name: "Save the file" })).toBeNull();
  });
});

describe("the recovery key", () => {
  it("leaves the page on Hide, when the tab goes away, and with the section", async () => {
    const view = await show("key-unseen", { recoveryKey: async () => KEY });
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const open = async () => {
      await userEvent.click(button("Show"));
      expect(await screen.findByText(KEY)).toBeTruthy();
    };
    await open();
    expect(screen.getByText("Keep it in your password manager, apart from the copy.")).toBeTruthy();
    await userEvent.click(button("Hide"));
    expect(document.documentElement.outerHTML).not.toContain(KEY);
    // Somebody has seen it now.
    expect(screen.queryByText("Save the recovery key")).toBeNull();

    await open();
    visible.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      // A picture of the page, or the page that Back brings, can come right after the event.
      expect(document.documentElement.outerHTML).not.toContain(KEY);
    });

    visible.mockReturnValue("visible");
    await open();
    view.unmount();
    expect(document.documentElement.outerHTML).not.toContain(KEY);
  });

  it("does not show a key that arrives after the owner went to another tab", async () => {
    const answer = Promise.withResolvers<string>();
    await show("normal", { recoveryKey: () => answer.promise });
    await userEvent.click(button("Show"));
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => answer.resolve(KEY));
    visible.mockReturnValue("visible");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(document.documentElement.outerHTML).not.toContain(KEY);
    expect(button("Show")).toBeTruthy();
  });

  it("stands in no address, no browser storage and no log", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const stored = vi.spyOn(Storage.prototype, "setItem");
    const addresses = (["pushState", "replaceState"] as const).map((name) => vi.spyOn(history, name));
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ ok: true, data: { key: KEY } }),
    );
    vi.stubGlobal("fetch", fetched);
    const demo = demoCopies(async () => {}, "key-unseen");
    const view = render(<Section source={httpCopies} status={demo.status} />);
    await userEvent.click(await screen.findByRole("button", { name: "Show" }));
    expect(await screen.findByText(KEY)).toBeTruthy();
    await userEvent.click(button("Copy the recovery key"));
    await userEvent.click(button("Hide"));
    view.unmount();

    expect(fetched.mock.calls.some(([url]) => url === "/op/passkey/copies.recovery_key")).toBe(true);
    for (const spy of [...logs, stored, ...addresses, fetched])
      expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
    expect(location.href + document.cookie + document.title).not.toContain(KEY);
    for (const storage of [localStorage, sessionStorage]) expect(JSON.stringify(storage)).not.toContain(KEY);
  });
});

describe("the calls behind it", () => {
  const copy = { name: "2026-12-22-daily.json", at: Date.now() - DAY, bytes: 6, reason: "daily" as const };
  const file = (...parts: readonly string[]) =>
    new Response(
      new ReadableStream({
        start(stream) {
          for (const part of parts) stream.enqueue(new TextEncoder().encode(part));
          stream.close();
        },
      }),
      { headers: { "content-disposition": `attachment; filename="kitshn-${copy.name}"` } },
    );
  const answer = (response: Response) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

  it("reads a whole copy with the passkey, and tells how far it is", async () => {
    answer(file("{abc", "d}"));
    const progress = vi.fn();
    expect(await (await httpCopies.read(copy, progress)).text()).toBe("{abcd}");
    expect(progress.mock.calls).toEqual([[4], [6]]);
    expect(vi.mocked(fetch).mock.calls[0]).toMatchObject([
      "/op/passkey/copies.read",
      { method: "POST", body: JSON.stringify({ name: copy.name }) },
    ]);
  });

  it("lists a copy whose reason it does not know", async () => {
    const copies = ["return", "moon"].map((reason) => ({ ...copy, reason }));
    answer(Response.json({ ok: true, data: { copies } }));
    expect(await httpCopies.list()).toEqual(copies);
  });

  it("never takes a part of a copy for the copy", async () => {
    answer(file("{abc"));
    await expect(httpCopies.read(copy, () => {})).rejects.toThrow("stopped before the end");
  });

  it("says in plain words that the passkey login ended", async () => {
    const message = "This op needs a passkey: retry on /op/passkey/copies.read.";
    const refuse = () => Response.json({ ok: false, error: { code: "passkey", message } }, { status: 403 });
    for (const each of [() => httpCopies.read(copy, () => {}), () => httpCopies.list(true)]) {
      answer(refuse());
      await expect(each()).rejects.toThrow("Your passkey login ended. Try again.");
    }
  });

  it("gives the words of the Worker when it refuses", async () => {
    answer(
      Response.json(
        { ok: false, error: { code: "not-found", message: "This copy is gone." } },
        { status: 404 },
      ),
    );
    await expect(httpCopies.read(copy, () => {})).rejects.toThrow("This copy is gone.");
  });
});

describe("the machine that also keeps them", () => {
  const chosen = {
    online: true,
    looked: true,
    folder: "~/copies/x",
    newest: 1,
    lacksSince: null,
    problem: null,
  };
  const withMachine = (over: object) => async () => {
    const demo = demoCopies(async () => {}, "machine");
    const status = () => ({
      ...demo.status(),
      machine: { cardId: "studio", name: "studio", ...chosen, ...over },
    });
    const view = render(<Section source={demo.source} status={status} />);
    await screen.findByText("Last copy");
    return view;
  };

  it("names everybody who can read the files before an owner chooses it, and then what lies there", async () => {
    const { source, status } = demoCopies(async () => {}, "normal");
    const keepOn = vi.spyOn(source, "keepOn");
    render(<Section source={source} status={status} />);
    await userEvent.click(await screen.findByRole("button", { name: "Choose a machine" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Keep the copies on a machine" }));
    await userEvent.click(await dialog.findByRole("button", { name: "studio" }));
    const text = dialog.getByRole("status").textContent!;
    expect(text).toContain("studio keeps the last 14 copies, and one of each of the last 14 days.");
    expect(text).toContain("can run commands on studio can read them: Dana and the group family.");
    expect(text).toContain("After an approval also claude-laptop.");
    expect(text).toContain("The secrets stay locked without the recovery key.");
    expect(keepOn).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Keep them on studio" }));
    expect(keepOn.mock.calls).toEqual([["studio"]]);
    expect(await screen.findByText("It fetches the copies now.")).toBeTruthy();
    expect(screen.getByText("On studio")).toBeTruthy();
  });

  it("says why a machine cannot do it, and nobody can choose it", async () => {
    await show("normal");
    await userEvent.click(button("Choose a machine"));
    const dialog = within(await screen.findByRole("dialog"));
    for (const [name, why] of [
      ["pi", "It is offline. Turn it on first."],
      ["vps", "kitshn there is too old for this. Update it first."],
    ] as const) {
      const choice = await dialog.findByRole<HTMLButtonElement>("button", { name });
      expect(choice.disabled).toBe(true);
      expect(choice.closest("li")!.textContent).toContain(why);
    }
    expect(dialog.getAllByRole<HTMLButtonElement>("button", { name: "Choose a machine" })[0]!.disabled).toBe(
      true,
    );
  });

  it("says after Stop where the files lie", async () => {
    await show("machine");
    expect(row("On studio").getByText(/^The newest one there: (today|yesterday) 0?3:00/)).toBeTruthy();
    await userEvent.click(row("On studio").getByRole("button", { name: "Stop" }));
    expect(
      await screen.findByText(/^Stopped\. The copies stay on studio in ~\/Library.+kitshn-copies/),
    ).toBeTruthy();
    expect(screen.getByText("Also keep them on a machine")).toBeTruthy();
  });

  it.each([
    ["disk-full", "The disk of studio is full."],
    ["folder", "studio cannot write into its folder for the copies, ~/copies/x."],
    ["download", "studio could not load the newest copy."],
    ["other-computer", "Another computer took the place of studio and gets no copies."],
    ["cut-off", "studio was cut off from kitshn."],
    ["old-program", "kitshn on studio is too old to keep copies."],
    ["a-later-reason", "studio did not take the newest copy."],
  ])("says what is wrong: %s", async (problem, words) => {
    await withMachine({ problem })();
    expect(screen.getByText(new RegExp(words.replace(/[.~/]/g, "\\$&")))).toBeTruthy();
  });

  it("says that a removed machine gets nothing, and offers another one", async () => {
    await withMachine({ cardId: null, name: null, online: false, problem: "removed" })();
    expect(row("The machine is gone").getByText(/Choose another one/)).toBeTruthy();
    expect(button("Change")).toBeTruthy();
  });
});
