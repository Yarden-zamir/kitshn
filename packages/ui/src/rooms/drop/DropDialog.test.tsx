import { buildGraph, isZoneCard } from "@kitshn/core/client";
import { demoGraph } from "../demo.ts";
import type { CardId, RoomId } from "@kitshn/core/client";
import { onLateAnswer } from "../../lib/map-requests.ts";
import { act, cleanup, render, screen } from "@testing-library/react";
import { domainList, failed, fakeOps, storageCheck } from "../../panels/infrastructure.testkit.ts";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callPluginOp, refusedAs } from "../../lib/plugin-op.ts";
import { DropFailed } from "./deploy.ts";
import { DropDialog } from "./DropDialog.tsx";
import type { DropCandidate, DropMachine, DropOps } from "./types.ts";

// A `fetch` spy and its unused `mockResolvedValueOnce` answers must not reach the next test.
afterEach(() => {
  vi.restoreAllMocks();
});

const ROOM = "team" as RoomId;
const machine = (id: string): DropMachine => ({
  id: id as CardId,
  name: id,
  online: true,
  plugins: null,
  accepts: [],
});
const ops: DropOps = {
  kernel: vi.fn() as unknown as DropOps["kernel"],
  plugin: vi.fn(),
  deployBundle: vi.fn(),
};

const choice = (extra: Partial<DropCandidate>): DropCandidate => ({
  plugin: "files",
  id: "files:file",
  cardLook: "file",
  label: "File",
  description: "Keep the file as a file card.",
  priority: 60,
  needsInput: [],
  defaultTitle: "notes.txt",
  run: vi.fn(async () => ({ cardIds: ["c1" as CardId] })),
  ...extra,
});

function setup(candidates: readonly DropCandidate[]) {
  const onDone = vi.fn();
  const onClose = vi.fn();
  render(<DropDialog candidates={candidates} roomId={ROOM} ops={ops} onDone={onDone} onClose={onClose} />);
  return { onDone, onClose, user: userEvent.setup() };
}

describe("DropDialog", () => {
  it("keeps the address optional and offers all visible domains without deploying", async () => {
    const site = choice({
      id: "files:site",
      label: "Site",
      optionalInput: ["hostname"],
      suggestHostnames: () => ["lunch.example.org", "lunch.example.net"],
    });
    const { user } = setup([site]);
    const address = screen.getByLabelText("Address (optional)") as HTMLInputElement;
    expect(address.value).toBe("");
    await user.click(screen.getByText("Suggested addresses (2)"));
    await user.click(screen.getByRole("button", { name: "Use lunch.example.net" }));
    expect(address.value).toBe("lunch.example.net");
    expect(document.activeElement).toBe(address);
    expect(site.run).not.toHaveBeenCalled();
  });
  it("omits missing address help on an unavailable Site", () => {
    setup([choice({ id: "files:site", optionalInput: ["hostname"], unavailable: "Too many files." })]);
    expect(screen.getByPlaceholderText("app.example.com").hasAttribute("aria-describedby")).toBe(false);
  });
  it.each(["files:file", "files:site", "files:folder", "files:files"])(
    "updates the %s warning before uploading to a public Room",
    async (id) => {
      const user = userEvent.setup();
      const open = "open" as RoomId;
      const candidate = choice({ id });
      render(
        <DropDialog
          candidates={[candidate]}
          roomId={ROOM}
          rooms={[
            { id: ROOM, parentRoomId: null, name: "Team" },
            { id: open, parentRoomId: null, name: "Open" },
          ]}
          publicRooms={new Set([open])}
          audienceComplete
          ops={ops}
          onDone={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(screen.getByText(/inherits existing access/)).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Team" }));
      await user.click(screen.getByRole("button", { name: "Open" }));
      expect(screen.getByText(/Everyone can view/)).toBeTruthy();
      expect(candidate.run).not.toHaveBeenCalled();
    },
  );
  it.each(["files:file", "files:site", "files:folder", "files:files"])(
    "does not infer a private audience for %s from missing Room visibility",
    (id) => {
      render(
        <DropDialog
          candidates={[choice({ id })]}
          roomId={ROOM}
          rooms={[{ id: ROOM, parentRoomId: null, name: "Team" }]}
          ops={ops}
          onDone={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(screen.getByText(/cannot verify/i)).toBeTruthy();
    },
  );
  it("picks the first available choice, and a switch takes the defaults of the new one", async () => {
    const site = choice({
      plugin: "files",
      id: "files:site",
      label: "Static site",
      description: "Publish the folder as a site.",
      priority: 100,
      defaultTitle: "blog",
      optionalInput: ["hostname"],
    });
    const cf = choice({
      plugin: "cf-app",
      id: "cf-app:assets",
      label: "Cloudflare static site",
      description: "Deploy as Workers static assets.",
      note: "Note for Cloudflare.",
      defaultTitle: "blog-cf",
    });
    const blocked = choice({ id: "cf-app:build", label: "Worker", unavailable: "Needs a build first." });
    const { user } = setup([site, cf, blocked]);
    expect(screen.getByRole("button", { name: /^Static site/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Publish the folder as a site.")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("blog");
    expect(screen.getByLabelText("Address (optional)")).toBeTruthy();
    // Focusable with its reason, but a click does not pick it.
    const worker = screen.getByRole("button", { name: /^Worker/ });
    expect(worker.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Needs a build first.")).toBeTruthy();
    await user.click(worker);
    expect(worker.getAttribute("aria-pressed")).toBe("false");

    await user.click(screen.getByRole("button", { name: /^Cloudflare static site/ }));
    expect(screen.getByText("Deploy as Workers static assets.")).toBeTruthy();
    expect(screen.getByText("Note for Cloudflare.")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("blog-cf");
    expect(screen.queryByLabelText("Address (optional)")).toBeNull();

    // A name the person typed stays when they switch.
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "my blog");
    await user.click(screen.getByRole("button", { name: /^Static site/ }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("my blog");
  });

  it("asks for the machine and the address, then runs the choice with them and closes", async () => {
    const run = vi.fn(async () => ({ cardIds: ["c9" as CardId] }));
    const compose = choice({
      plugin: "compose",
      id: "compose:folder",
      label: "Compose app",
      needsInput: ["machine", "hostname"],
      optionalInput: ["port"],
      machines: [machine("vps"), machine("pi")],
      defaultTitle: "shop",
      defaultPort: 8080,
      run,
    });
    const { user, onDone, onClose } = setup([compose]);
    await user.click(screen.getByRole("button", { name: "Deploy Compose app" }));
    expect(screen.getByText("Pick a machine.")).toBeTruthy();
    expect(screen.getByText("Give it an address.")).toBeTruthy();
    expect(run).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "pi" }));
    await user.type(screen.getByLabelText("Address"), "Shop.Example.com");
    await user.clear(screen.getByLabelText("Port (optional)"));
    await user.type(screen.getByLabelText("Port (optional)"), "9000");
    await user.click(screen.getByRole("button", { name: "Deploy Compose app" }));
    expect(run).toHaveBeenCalledWith(
      { title: "shop", roomId: ROOM, machineId: "pi", hostname: "shop.example.com", port: 9000 },
      expect.objectContaining({ progress: expect.any(Function) }),
    );
    expect(onDone).toHaveBeenCalledWith({ cardIds: ["c9"] }, compose);
    expect(onClose).toHaveBeenCalled();
  });

  it("shows the progress and the error of a failed run and stays open", async () => {
    const run = vi.fn(async (_input: unknown, deps: DropOps) => {
      deps.progress?.("Uploading 1 of 2: a.txt");
      throw new Error("The machine pi is not connected.");
    });
    const { user, onDone, onClose } = setup([choice({ run })]);
    await user.click(screen.getByRole("button", { name: "Deploy File" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The machine pi is not connected.");
    expect(screen.queryByRole("status")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open while it uploads, whoever wants to close it, and then shows what went wrong", async () => {
    let fail: (error: Error) => void = () => {};
    const run = () => new Promise<never>((_, reject) => (fail = reject));
    const { user, onClose } = setup([choice({ run })]);
    await user.click(screen.getByRole("button", { name: "Deploy File" }));
    const dialog = screen.getByRole<HTMLDialogElement>("dialog");
    act(() => dialog.close());
    expect(dialog.open).toBe(true);
    expect(screen.getByRole("button", { name: "Cancel" }).closest("fieldset")!.disabled).toBe(true);
    await act(async () => fail(new Error("The machine pi is not connected.")));
    expect(screen.getByRole("alert").textContent).toBe("The machine pi is not connected.");
    expect(onClose).not.toHaveBeenCalled();
    act(() => dialog.close());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("tells the map what went wrong when somebody left before that", async () => {
    let fail: (error: Error) => void = () => {};
    const told = vi.fn();
    const stop = onLateAnswer(told);
    const { user } = setup([choice({ run: () => new Promise<never>((_, reject) => (fail = reject)) })]);
    await user.click(screen.getByRole("button", { name: "Deploy File" }));
    cleanup();
    await act(async () => fail(new Error("The machine pi is not connected.")));
    expect(told.mock.calls).toEqual([["notes.txt: The machine pi is not connected."]]);
    stop();
  });

  it("does not deploy again after a failed drop left a card that it could not take back", async () => {
    const run = vi.fn(async () => {
      throw new DropFailed("Upload failed. The drop could not take back c7: delete it on the map.", [
        "c7" as CardId,
      ]);
    });
    const { user } = setup([choice({ run })]);
    const deploy = screen.getByRole("button", { name: "Deploy File" }) as HTMLButtonElement;
    await user.click(deploy);
    expect((await screen.findByRole("alert")).textContent).toContain("c7");
    expect(deploy.disabled).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("offers the next step of a refusal as a button, and keeps what somebody typed until it can go on", async () => {
    const needs = {
      what: "You may not use the domain of lunch.example.org here yet.",
      where: "https://home.example.com/",
      next: "Make the same call again.",
      call: { op: "zones.lend", input: { hostname: "lunch.example.org" } },
    };
    const run = vi
      .fn(async () => ({ cardIds: ["c1" as CardId] }))
      .mockRejectedValueOnce(refusedAs("Ask for it with zones.lend.", failed("refused", "", needs) as never));
    const { user, onDone } = setup([choice({ needsInput: ["hostname"], run })]);
    const { answers, calls } = fakeOps({ "zones.lend": { ok: false, askId: "ask-1" } });
    await user.type(screen.getByRole("textbox", { name: "Address" }), "lunch.example.org");
    await user.click(screen.getByRole("button", { name: "Deploy File" }));
    expect(await screen.findByText(needs.what)).toBeTruthy();
    expect(document.body.textContent).not.toContain("zones.lend");
    expect(calls).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Fix this" }));
    const link = await screen.findByRole("link", { name: /^See the request/ });
    expect(link.getAttribute("href")).toBe("/ask/ask-1?request=1");
    expect(calls.at(-1)).toMatchObject({ op: "zones.lend", input: needs.call.input, noAsk: false });
    answers["zones.lend"] = { ok: true, data: {} };
    await user.click(screen.getByRole("button", { name: "Go on" }));
    expect(await screen.findByText("Done. You can go on now.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Deploy File" }));
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({ hostname: "lunch.example.org" }),
      expect.anything(),
    );
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("never shows the name of an operation in the message of a refusal with a next step", async () => {
    const needs = { what: "You may not use this domain.", where: "https://a.example/", next: "Again." };
    fakeOps({ "zones.lend": failed("refused", "You may not use this domain. Ask with zones.lend.", needs) });
    expect(await callPluginOp("zones.lend" as never, {})).toMatchObject({
      error: { message: needs.what, needs },
    });
  });

  it("links the place of a step that kitshn cannot do, also of the step that the button runs into", async () => {
    const elsewhere = {
      what: "The account has no such domain.",
      where: "https://dash.cloudflare.com/?to=/:account/domains",
      next: "Then try again.",
    };
    const needs = { ...elsewhere, what: "No domain yet.", call: { op: "zones.lend", input: {} } };
    const run = vi.fn().mockRejectedValue(refusedAs("No.", failed("refused", "", needs) as never));
    const { user } = setup([choice({ optionalInput: ["hostname"], run })]);
    fakeOps({ "zones.lend": failed("refused", "No domain.", elsewhere) });
    await user.click(screen.getByRole("button", { name: "Deploy File" }));
    await user.click(await screen.findByRole("button", { name: "Fix this" }));
    expect(await screen.findByText(elsewhere.what)).toBeTruthy();
    expect(screen.getByRole("link", { name: /dash\.cloudflare\.com/ }).getAttribute("href")).toBe(
      elsewhere.where,
    );
    expect(screen.queryByRole("button", { name: "Fix this" })).toBeNull();
    // Another address is another question.
    await user.type(screen.getByRole("textbox", { name: /^Address/ }), "a");
    expect(screen.queryByText(elsewhere.what)).toBeNull();
  });

  it("refuses a bad address and an out-of-range port", async () => {
    const run = vi.fn(async () => ({ cardIds: [] }));
    const { user } = setup([
      choice({ needsInput: ["hostname", "port"], defaultHostname: "bad_host", defaultPort: 70000, run }),
    ]);
    await user.click(screen.getByRole("button", { name: "Deploy File" }));
    expect(screen.getByText("Use a lower-case name such as app.example.com.")).toBeTruthy();
    expect(screen.getByText("A port is a number from 1 to 65535.")).toBeTruthy();
    // A top label of digits is no domain.
    await user.clear(screen.getByLabelText("Address"));
    await user.type(screen.getByLabelText("Address"), "app.example.123");
    expect(screen.getByText("Use a lower-case name such as app.example.com.")).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
  });
});

it("explains alternatives without selecting on focus or hover and keeps a disabled tap passive", async () => {
  const file = choice({});
  const app = choice({
    id: "app",
    label: "App",
    description: "Run on a machine.",
    needsInput: ["machine", "hostname"],
    machines: [machine("one"), machine("two")],
  });
  const blocked = choice({ id: "blocked", label: "Worker", unavailable: "Build first." });
  const { user } = setup([file, app, blocked]);
  const alternative = screen.getByRole("button", { name: /App Needs machine, address/ });
  const visible = (text: string) => screen.getByText(text).closest("[hidden]") === null;
  await user.hover(alternative);
  expect(visible(app.description)).toBe(true);
  await user.unhover(alternative);
  expect(visible(app.description)).toBe(false);
  await user.tab({ shift: true });
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(alternative);
  expect(visible(app.description)).toBe(true);
  const worker = screen.getByRole("button", { name: /Worker Unavailable/ });
  await user.pointer({ keys: "[TouchA]", target: worker });
  expect(visible("Build first.")).toBe(true);
  await user.click(screen.getByLabelText("Name"));
  expect(visible("Build first.")).toBe(false);
  expect(screen.getByRole("button", { name: /File Available/ }).getAttribute("aria-pressed")).toBe("true");
  expect(file.run).not.toHaveBeenCalled();
  expect(blocked.run).not.toHaveBeenCalled();
});

it("returns from a storage test to the same Room, address, audience and name without publishing", async () => {
  const user = userEvent.setup();
  const site = choice({ id: "files:site", label: "Site", optionalInput: ["hostname"] });
  const open = "open" as RoomId;
  const fake = fakeOps({
    "domains.list": domainList(),
    "storage.check": storageCheck({ storage: "readable" }),
    "storage.test": () => {
      fake.answers["storage.check"] = storageCheck({ storage: "verified", verifiedAt: 1 });
      return { ok: true, data: { verifiedAt: 1 } };
    },
  });
  render(
    <DropDialog
      roomId={ROOM}
      ops={ops}
      candidates={[{ ...site, unavailable: "Enable R2", afterStorageRepair: site }]}
      publicRooms={new Set([open])}
      audienceComplete
      rooms={[
        { id: ROOM, parentRoomId: null, name: "Team" },
        { id: open, parentRoomId: null, name: "Open" },
      ]}
      onDone={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Team" }));
  await user.click(screen.getByRole("button", { name: "Open" }));
  await user.clear(screen.getByLabelText("Name"));
  await user.type(screen.getByLabelText("Name"), "Lunch");
  await user.type(screen.getByLabelText("Address (optional)"), "lunch.garden.example");
  await user.click(screen.getByText("Review Site storage"));
  await user.click(await screen.findByText("Test upload"));
  expect(fake.sent()).toMatchObject([{ op: "storage.test" }]);
  await user.click(await screen.findByText("Return to draft"));
  expect(screen.getByText(/Everyone can view/)).toBeTruthy();
  expect(site.run).not.toHaveBeenCalled();
  await user.click(screen.getByText("Deploy Site"));
  expect(site.run).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Lunch", roomId: open, hostname: "lunch.garden.example" }),
    expect.anything(),
  );
});

it("keeps the draft blocked when another member must ask an owner", async () => {
  const site = choice({ id: "files:site", label: "Site" });
  fakeOps({ "domains.list": failed("approval"), "storage.check": failed("approval") });
  const { user } = setup([{ ...site, unavailable: "Check storage", afterStorageRepair: site }]);
  await user.click(screen.getByText("Review Site storage"));
  await screen.findAllByRole("button", { name: "Ask" });
  expect(screen.queryByText("Cloudflare permissions")).toBeNull();
  await user.click(screen.getByText("Keep draft"));
  expect(screen.getByText("Deploy Site").hasAttribute("disabled")).toBe(true);
  expect(site.run).not.toHaveBeenCalled();
});

it("keeps the suggestions for somebody who sees no domains, and offers repair only on the selected upload", async () => {
  const site = choice({
    id: "files:site",
    label: "Site",
    optionalInput: ["hostname"],
    suggestHostnames: (_, zones = ["garden.example"]) => zones.map((z) => "lunch." + z),
  });
  const worker = choice({ id: "worker", label: "Worker" });
  fakeOps({ "domains.list": failed("approval"), "storage.check": storageCheck({ storage: "verified" }) });
  const { user } = setup([worker, { ...site, unavailable: "Check storage", afterStorageRepair: site }]);
  expect(screen.queryByText("Review Site storage")).toBeNull();
  await user.click(screen.getByRole("button", { name: /Site Unavailable/ }));
  await user.click(screen.getByText("Review Site storage"));
  await screen.findByText("Verified");
  await user.click(screen.getByText("Return to draft"));
  await user.click(screen.getByText("Publishing domains"));
  await screen.findByRole("button", { name: "Ask" });
  await user.click(screen.getByText("Return to draft"));
  expect(screen.getByRole("button", { name: "Use lunch.garden.example" })).toBeTruthy();
  expect(site.run).not.toHaveBeenCalled();
});

it("keeps a verified repair on native dialog dismissal", async () => {
  const site = choice({ id: "files:site", label: "Site" });
  fakeOps({ "domains.list": domainList(), "storage.check": storageCheck({ storage: "verified" }) });
  const { user } = setup([{ ...site, unavailable: "Check storage", afterStorageRepair: site }]);
  await user.click(screen.getByText("Review Site storage"));
  await screen.findByText("Verified");
  (screen.getByRole("dialog") as HTMLDialogElement).close();
  expect((await screen.findByText("Deploy Site")).hasAttribute("disabled")).toBe(false);
  expect(site.run).not.toHaveBeenCalled();
});

it("uses only live visible Zone Cards and the current storage binding after a map refresh", async () => {
  const source = demoGraph(Date.UTC(2026, 11, 1));
  const original = buildGraph({ ...source, cards: source.cards.filter((c) => !isZoneCard(c)) });
  const site = choice({
    id: "files:site",
    label: "Site",
    optionalInput: ["hostname"],
    suggestHostnames: (_, zones = []) => zones.map((z) => "lunch." + z),
  });
  const props = {
    candidates: [{ ...site, unavailable: "Check storage", afterStorageRepair: site }],
    roomId: ROOM,
    ops,
    onClose: vi.fn(),
    onDone: vi.fn(),
  };
  const view = render(<DropDialog {...props} graph={original} />);
  expect(screen.getByText("Review Site storage")).toBeTruthy();
  view.rerender(<DropDialog {...props} storageBound graph={original} />);
  expect(screen.queryByText("Review Site storage")).toBeNull();
  const user = userEvent.setup();
  fakeOps({ "domains.list": failed("approval"), "storage.check": failed("approval") });
  await user.click(screen.getByText("Publishing domains"));
  await screen.findByText("Storage is connected.");
  view.rerender(<DropDialog {...props} storageBound graph={buildGraph(source)} />);
  (screen.getByRole("dialog") as HTMLDialogElement).close();
  expect(await screen.findByRole("button", { name: "Use lunch.example.com" })).toBeTruthy();
  view.rerender(<DropDialog {...props} storageBound graph={original} />);
  expect(screen.queryByRole("button", { name: "Use lunch.example.com" })).toBeNull();
  expect(site.run).not.toHaveBeenCalled();
});

it("offers what fits the Room that the person picks, and runs only that", async () => {
  const user = userEvent.setup();
  const cards = choice({ id: "files:files", label: "2 file cards" });
  const page = choice({ id: "files:site", label: "Shared folder site", optionalInput: ["hostname"] });
  const other = "ask-first" as RoomId;
  const waiting = Promise.withResolvers<readonly DropCandidate[]>();
  render(
    <DropDialog
      candidates={[cards]}
      candidatesIn={(id) => (id === other ? waiting.promise : Promise.resolve([cards]))}
      roomId={ROOM}
      rooms={[
        { id: ROOM, parentRoomId: null, name: "Team" },
        { id: other, parentRoomId: null, name: "Ask first" },
      ]}
      ops={ops}
      onDone={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  const pick = async (from: string, to: string) => {
    await user.click(screen.getByRole("button", { name: from }));
    await user.click(screen.getByRole("button", { name: to }));
  };
  await pick("Team", "Ask first");
  // Nothing of the first Room can start while the choices of the other one are on their way.
  const early = screen.getByRole<HTMLButtonElement>("button", { name: /^Deploy/ });
  expect(early.disabled).toBe(true);
  waiting.resolve([page]);
  await user.type(await screen.findByLabelText("Address (optional)"), "docs.example.com");
  await user.click(screen.getByRole("button", { name: "Deploy Shared folder site" }));
  expect(cards.run).not.toHaveBeenCalled();
  expect(page.run).toHaveBeenCalledWith(
    expect.objectContaining({ roomId: other, hostname: "docs.example.com" }),
    expect.anything(),
  );
});
