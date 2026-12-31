import {
  AT_PAGE,
  buildGraph,
  type GraphInput,
  type MemberId,
  type OpName,
  type OpResult,
} from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { makeAsk } from "../ask/fixture.ts";
import { isPausedView, pauseView } from "../lib/page-questions.ts";
import { demoGraph } from "../rooms/demo.ts";
import { EMPTY_LAYOUT } from "../rooms/grid.ts";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";
import { WhoPanel, type WhoPanelProps } from "./WhoPanel.tsx";

const NOW = Date.UTC(2026, 11, 1, 12);
const M = (id: string) => id as MemberId;
const ok = (data: object): OpResult<OpName> => ({ ok: true, data }) as OpResult<OpName>;

it("says who sees the address of a person that this viewer does not", async () => {
  const demo = demoGraph(NOW);
  const members = demo.members.map((member) =>
    member.id === "sam" && member.kind === "leaf" ? { ...member, externalId: "" } : member,
  );
  const { inspector, open } = setup({}, { ...demo, members });
  await open("sam");
  expect(inspector.textContent).toContain("Only they and whoever manages all Members see the address.");
  expect(within(inspector).queryByRole("button", { name: /^Copy / })).toBeNull();
});

it("says nobody has no access to a viewer who sees only a part of the shares", async () => {
  const demo = demoGraph(NOW);
  // Nothing in this part of the map is shared with noor.
  const noor = { id: "noor", name: "noor", kind: "leaf", verifier: "person", externalId: "noor@example.com" };
  const wires = demo.wires.filter(({ who }) => who === "you");
  const input = { ...demo, members: [...demo.members, noor], wires } as GraphInput;
  const row = () => screen.getByRole("option", { name: /^noor/ }).textContent;
  const whole = setup({}, input);
  expect(row()).toContain("No access");
  await whole.open("noor");
  expect(whole.inspector.textContent).toContain("No active access yet.");
  cleanup();
  const part = setup({ snapshot: { ...SNAPSHOT, graph: input, admin: false } }, input);
  expect(row()).toContain("Nothing that you can see");
  await part.open("noor");
  expect(part.inspector.textContent).toContain("Nothing that you can see. They can have access");
  expect(part.inspector.textContent).not.toContain("No active access");
});

const SNAPSHOT: Omit<RoomsSnapshot, "graph"> = {
  pauseMode: "off",
  viewer: M("you"),
  admin: true,
  layout: EMPTY_LAYOUT,
  recipeNeeds: {},
  cardHealth: {},
  cardAlerts: {},
  siteReleases: {},
};
function setup(props: Partial<WhoPanelProps> = {}, input: GraphInput = demoGraph(NOW)) {
  const snapshot: RoomsSnapshot = { ...SNAPSHOT, graph: input };
  const store = {
    run: vi.fn(),
    runBatch: vi.fn(async (calls: readonly Call[]) => calls.map(() => ok({ changeId: "c1" }))),
    setNotice: vi.fn(),
  };
  const devices = {
    invite: vi.fn(),
    revoke: vi.fn(async () => ({ changeId: "c2", serviceTokenDeleted: true })),
    askAgain: vi.fn(async () => {}),
  };
  const handlers = {
    onFocusMember: vi.fn(),
    onOpenNewMember: vi.fn(),
    onEditMember: vi.fn(),
    onOpenInbox: vi.fn(),
    onJumpRoom: vi.fn(),
    onClose: vi.fn(),
  };
  const element = (extra: Partial<WhoPanelProps>): ReactElement => (
    <WhoPanel
      graph={buildGraph(input)}
      snapshot={snapshot}
      now={NOW}
      store={store as unknown as WhoPanelProps["store"]}
      devices={devices}
      asks={[]}
      initialMemberId={null}
      focused={null}
      nav={{}}
      {...handlers}
      {...props}
      {...extra}
    />
  );
  const { rerender } = render(element({}));
  const panel = screen.getByRole("dialog", { name: /^Who/ });
  const list = within(panel).getByRole("listbox", { name: "Members" });
  const inspector = within(panel).getByRole("region", { name: "Member Inspector" });
  const open = (name: string) =>
    userEvent.click(within(list).getByRole("option", { name: new RegExp(`^${name}`) }));
  return {
    panel,
    list,
    inspector,
    open,
    store,
    devices,
    rerender: (extra: Partial<WhoPanelProps>) => rerender(element(extra)),
    ...handlers,
  };
}

it("turns the questions of a view on and off, for each of its shares", async () => {
  const demo = demoGraph(NOW);
  const view = demo.members.find((each) => each.kind === "leaf" && each.verifier === "view")!;
  const { inspector, store } = setup({ initialMemberId: view.id }, demo);
  const questions = () => within(within(inspector).getByRole("region", { name: "Questions" }));
  const [wire] = demo.wires.filter(({ who }) => who === view.id);
  const first = () => within(questions().getAllByRole("group", { name: /^Questions for/ })[0]!);
  expect(first().getByRole("button", { name: "Do not ask" }).getAttribute("aria-pressed")).toBe("true");
  await userEvent.click(first().getByRole("button", { name: "Ask me first" }));
  const { level, ops, targetId } = wire!;
  expect(store.runBatch.mock.calls[0]![0]).toMatchObject([
    { name: "wire.set", input: { wireId: wire!.id, who: view.id, level, ops, targetId, asks: AT_PAGE } },
  ]);
  expect(questions().getByText("Everything in kitshn")).toBeTruthy();
  // kitshn refuses each of these for a view that it brings, so none is there.
  for (const never of [/Add to group/, /Delete member/, /^Rename$/])
    expect(within(inspector).queryByRole("button", { name: never })).toBeNull();
  expect(inspector.textContent).toContain("kitshn brings this view, so it stays.");
  // A view that somebody paused goes on from here too.
  act(() => pauseView(view.id));
  fireEvent.click(questions().getByRole("button", { name: "Let it go on" }));
  expect(isPausedView(view.id)).toBe(false);
  cleanup();
  expect(setup({ initialMemberId: M("sam") }).inspector.textContent).not.toContain("Ask me first");
});

it("offers no question for a share that only lets a view look", () => {
  const demo = demoGraph(NOW);
  const view = demo.members.find((each) => each.kind === "leaf" && each.verifier === "view")!;
  const wires = demo.wires.map((each) => (each.who === view.id ? { ...each, level: "view" as const } : each));
  const { inspector } = setup({ initialMemberId: view.id }, { ...demo, wires });
  const questions = within(inspector).getByRole("region", { name: "Questions" });
  expect(questions.textContent).toContain("See everything in kitshn");
  expect(questions.textContent).toContain("Nothing to ask. It only looks.");
  expect(within(questions).queryByRole("button", { name: "Ask me first" })).toBeNull();
});

const names = (list: HTMLElement) =>
  within(list)
    .getAllByRole("option")
    .map((option) => option.querySelector("strong")?.textContent);

describe("WhoPanel", () => {
  it("treats a connected app like a Member, and disconnects it instead of editing its identity", async () => {
    const demo = demoGraph(NOW);
    const id = M("connected-app");
    const { inspector, list, store } = setup(
      { initialMemberId: id },
      {
        ...demo,
        members: [
          ...demo.members,
          { kind: "leaf", id, name: "Lunch helper", verifier: "oauth", externalId: "oauth:fixture" },
        ],
      },
    );
    expect(within(list).getByRole("group", { name: "Connected apps" }).textContent).toContain("Lunch helper");
    expect(within(inspector).getByText(/It signs in with its own connection/)).toBeTruthy();
    expect(within(inspector).getAllByRole("button", { name: /Grant access/ }).length).toBeGreaterThan(0);
    expect(within(inspector).queryByRole("button", { name: /Rename/ })).toBeNull();
    await userEvent.click(within(inspector).getByRole("button", { name: "More actions" }));
    expect(screen.getByText("Add to group…")).toBeTruthy();
    expect(screen.queryByText(/Edit identity|Delete member/)).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "Disconnect app…" }));
    const zone = within(within(inspector).getByRole("group", { name: "Disconnect app" }));
    expect(zone.getByText(/connect it again from the app/)).toBeTruthy();
    await userEvent.click(zone.getByRole("button", { name: "Disconnect" }));
    expect(JSON.stringify([...store.run.mock.calls, ...store.runBatch.mock.calls])).toContain(
      '"name":"member.delete","input":{"memberId":"connected-app"}',
    );
  });
  it("shows a no on the Member of the repository, and the button only to who may take it back", async () => {
    const no = { request: "ask-1", memberId: M("riffle-repo"), by: M("dana"), at: NOW - 86_400_000 };
    const graph = demoGraph(NOW);
    const show = (text: string | null, by = no.by as MemberId | null) =>
      setup({ snapshot: { ...SNAPSHOT, graph, noes: [{ ...no, by, text }] } });
    const { open, inspector, devices } = show('Create Worker app "api".');
    await open("dana");
    expect(within(inspector).queryByRole("region", { name: "Somebody who may decide said no" })).toBeNull();
    await open("example/riffle");
    const section = within(
      within(inspector).getByRole("region", { name: "Somebody who may decide said no" }),
    );
    expect(section.getByText(/Create Worker app "api"/).textContent).toContain(", dana");
    expect(section.queryByText(/Ask an owner/)).toBeNull();
    await userEvent.click(section.getByRole("button", { name: "Let it ask again" }));
    expect(devices.askAgain).toHaveBeenCalledWith("ask-1");
    expect(section.getByRole("status").textContent).toBe(
      "example/riffle can ask again. Nothing else changed.",
    );
    cleanup();
    const other = show(null, null);
    await other.open("example/riffle");
    const seen = within(
      within(other.inspector).getByRole("region", { name: "Somebody who may decide said no" }),
    );
    expect(seen.getByText(/Something that it asked for/)).toBeTruthy();
    expect(seen.queryByRole("button")).toBeNull();
    expect(seen.getByText(/Ask an owner: they can let it here, or share deploy\.ask_again/)).toBeTruthy();
  });
  it("says why kitshn did not let it ask again", async () => {
    const no = { request: "ask-1", memberId: M("riffle-repo"), by: null, at: NOW, text: "An app." };
    const { open, inspector, devices } = setup({
      snapshot: { ...SNAPSHOT, graph: demoGraph(NOW), noes: [no] },
    });
    devices.askAgain.mockRejectedValue(new Error("Dana has to approve this."));
    await open("example/riffle");
    await userEvent.click(within(inspector).getByRole("button", { name: "Let it ask again" }));
    expect((await within(inspector).findByRole("status")).textContent).toBe("Dana has to approve this.");
  });
  it("groups the directory by kind, and narrows it by search and kind chips", async () => {
    const { panel, list, inspector } = setup();
    expect(
      within(list)
        .getAllByRole("group")
        .map((group) => group.getAttribute("aria-label")),
    ).toEqual([
      "Public",
      "Accounts",
      "Groups",
      "People",
      "Devices & Tokens",
      "Machines",
      "Repos",
      "Views",
      "Auto sets",
    ]);
    expect(within(list).getByRole("option", { name: /^family/ }).textContent).toContain("dana, sam");
    await userEvent.click(within(panel).getByRole("button", { name: /^Groups/ }));
    // A kind filter lists the automated sets with the others.
    expect(names(list)).toEqual([
      "agents",
      "Anyone who signs in",
      "Deploy machines",
      "Docker",
      "family",
      "Linux",
      "Machines",
      "owners",
      "People",
      "Repos",
    ]);
    await userEvent.click(within(panel).getByRole("button", { name: /^All/ }));
    await userEvent.type(within(panel).getByRole("searchbox", { name: "Search members" }), "dana@");
    expect(names(list)).toEqual(["dana"]);
    // The buttons count what the search found, and the Inspector shows the best match while nobody is picked.
    expect(within(panel).getByRole("button", { name: /^All/ }).textContent).toBe("All1");
    expect(within(panel).getByRole("button", { name: /^Machines/ }).textContent).toBe("Machines0");
    expect(within(inspector).getByRole("heading", { name: /dana/ })).toBeTruthy();
  });

  it("finds a token by either ID and shows its IDs on request", async () => {
    const input = demoGraph(NOW);
    const externalId = "t3:thread-12345678-1234-1234-1234-123456789012";
    const { panel, list, inspector, open } = setup(
      {},
      {
        ...input,
        members: [
          ...input.members,
          { kind: "leaf", id: M("token-123"), name: "Fix labels on Mac", verifier: "token", externalId },
        ],
      },
    );
    const search = within(panel).getByRole("searchbox", { name: "Search members" });
    for (const id of [externalId, "token-123"]) {
      fireEvent.change(search, { target: { value: id } });
      expect(names(list)).toEqual(["Fix labels on Mac"]);
      expect(list.textContent).not.toContain(id);
    }
    await open("Fix labels on Mac");
    const toggle = within(inspector).getByRole("button", { name: "Show IDs" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(inspector.textContent).not.toContain(externalId);
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(inspector).getByText("token-123")).toBeTruthy();
    expect(within(inspector).getByText(externalId)).toBeTruthy();
    expect(within(inspector).getByRole("button", { name: "Copy external ID" })).toBeTruthy();
  });

  it("matches the approver by ID and uses the current caller name", async () => {
    const ask = makeAsk({
      approverId: M("sam"),
      approver: "dana",
      caller: { id: M("ops-bot"), name: "ops-bot", verifier: "token" },
    });
    const { inspector, open } = setup({ asks: [ask] });
    await open("sam");
    expect(inspector.textContent).toContain("ops bot wants to deploy riffle");
    await open("dana");
    expect(inspector.textContent).not.toContain("deploy.start");
  });

  it("shows where a Member reaches by Room, with inherited Wires and their tags", async () => {
    const { inspector, open } = setup();
    await open("sam");
    const games = within(inspector).getByRole("group", { name: "Reach in Games" });
    expect(within(games).getByText("via family")).toBeTruthy();
    expect(games.textContent).toContain("3h");
    expect(within(games).getByText("minecraft")).toBeTruthy();
    // A click on `via family` moves the Inspector to the group.
    await userEvent.click(within(games).getByText("via family"));
    expect(within(inspector).getByRole("heading", { name: "family" })).toBeTruthy();
  });

  it("enters Lens mode with Focus on map and leaves it with Directory", async () => {
    const { panel, inspector, open, onFocusMember } = setup();
    await open("sam");
    await userEvent.click(within(inspector).getByRole("button", { name: "Focus on map" }));
    expect(onFocusMember).toHaveBeenCalledWith("sam");
    expect(panel.classList.contains("lens")).toBe(true);
    await userEvent.click(within(inspector).getByRole("button", { name: "◂ Directory" }));
    expect(panel.classList.contains("lens")).toBe(false);
  });

  it("hands a press on a Member row, or on the name in Lens mode, to the map drag, and a click still selects", async () => {
    const onDragMember = vi.fn();
    const { panel, list, inspector, open } = setup({ onDragMember });
    expect(within(panel).getByText("Drag a Member onto a Room, card or tier to wire it.")).toBeTruthy();
    const dana = within(list).getByRole("option", { name: /^dana/ });
    fireEvent.pointerDown(dana, { button: 0 });
    expect(onDragMember).toHaveBeenLastCalledWith("dana", expect.anything());
    await open("dana");
    expect(within(list).getByRole("option", { name: /^dana/ }).getAttribute("aria-selected")).toBe("true");
    // In Split view the Inspector name is selectable text, not a drag handle.
    onDragMember.mockClear();
    fireEvent.pointerDown(within(inspector).getByRole("heading", { name: "dana" }), { button: 0 });
    expect(onDragMember).not.toHaveBeenCalled();
    await userEvent.click(within(inspector).getByRole("button", { name: "Focus on map" }));
    onDragMember.mockClear();
    fireEvent.pointerDown(within(inspector).getByRole("heading", { name: "dana" }), { button: 0 });
    expect(onDragMember).toHaveBeenLastCalledWith("dana", expect.anything());
    // The external id text and copy button stay selectable and clickable without starting a drag.
    onDragMember.mockClear();
    fireEvent.pointerDown(within(inspector).getByText("dana@example.com"), { button: 0 });
    fireEvent.pointerDown(within(inspector).getByRole("button", { name: /^Copy / }), { button: 0 });
    expect(onDragMember).not.toHaveBeenCalled();
  });

  it("edits a group: blocks a cycle, previews the diff and saves member.set", async () => {
    const input = demoGraph(NOW);
    const nested: GraphInput = {
      ...input,
      members: [
        ...input.members,
        { kind: "set", id: M("household"), name: "household", memberIds: [M("family")] },
      ],
    };
    const { inspector, open, store } = setup({}, nested);
    await open("family");
    await userEvent.click(within(inspector).getByRole("button", { name: "+ Add a member" }));
    const tray = within(inspector).getByRole("group", { name: "Add member" });
    const cycle = within(tray).getByRole("button", { name: /^household/ }) as HTMLButtonElement;
    expect(cycle.disabled).toBe(true);
    expect(cycle.textContent).toContain("Holds this group (cycle)");
    await userEvent.click(within(tray).getByRole("button", { name: /^you/ }));
    const staged = within(inspector).getByRole("group", { name: "Staged change" });
    expect(staged.querySelector(".matrix-diff .chip.diff-gain")?.textContent).toContain("you");
    await userEvent.click(within(staged).getByRole("button", { name: "Save group" }));
    expect(store.runBatch).toHaveBeenCalledWith([
      {
        name: "member.set",
        input: { memberId: "family", kind: "set", add: ["you"] },
      },
    ]);
  });

  it("edits the sign-ins of an account: only leaves, none from another account, and saves member.set", async () => {
    const input = demoGraph(NOW);
    const withOther: GraphInput = {
      ...input,
      members: [
        ...input.members,
        { kind: "identity", id: M("sam-account"), name: "Sam", leafIds: [M("sam")] },
      ],
    };
    const { list, inspector, store } = setup({}, withOther);
    expect(within(list).getByRole("group", { name: "Accounts" }).textContent).toContain("dana, Dana's Pixel");
    const [dana] = within(within(list).getByRole("group", { name: "Accounts" })).getAllByRole("option");
    if (dana) await userEvent.click(dana);
    expect(within(inspector).getByRole("heading", { name: "Dana" })).toBeTruthy();
    await userEvent.click(within(inspector).getByRole("button", { name: "+ Link a sign-in" }));
    const tray = within(inspector).getByRole("group", { name: "Add member" });
    // Groups, accounts and everyone are no sign-ins; sam sits in another account.
    expect(within(tray).queryByRole("button", { name: /^family/ })).toBeNull();
    expect(within(tray).queryByRole("button", { name: /^Everyone/ })).toBeNull();
    const taken = within(tray).getByRole("button", { name: /^sam/ }) as HTMLButtonElement;
    expect([taken.disabled, taken.textContent?.trim()]).toEqual([true, "sam · In Sam"]);
    await userEvent.click(within(tray).getByRole("button", { name: /^you/ }));
    const staged = within(inspector).getByRole("group", { name: "Staged change" });
    await userEvent.click(within(staged).getByRole("button", { name: "Save account" }));
    expect(store.runBatch).toHaveBeenCalledWith([
      {
        name: "member.set",
        input: {
          memberId: "dana-account",
          kind: "identity",
          add: ["you"],
        },
      },
    ]);
  });

  it("shows the account of a sign-in, and takes it out with a preview", async () => {
    const { list, inspector, open, store } = setup();
    expect(within(list).getByRole("option", { name: /^dana/ }).textContent).toContain("Dana");
    await open("dana");
    const account = within(inspector).getByRole("group", { name: "Account" });
    expect(within(account).getByText("Dana")).toBeTruthy();
    await userEvent.click(within(account).getByRole("button", { name: "Remove from Dana" }));
    const staged = within(inspector).getByRole("group", { name: "Remove from Dana" });
    await userEvent.click(within(staged).getByRole("button", { name: "Confirm" }));
    expect(store.runBatch).toHaveBeenCalledWith([
      {
        name: "member.set",
        input: { memberId: "dana-account", kind: "identity", remove: ["dana"] },
      },
    ]);
  });

  it("blocks a group edit that locks the owner out (K-105)", async () => {
    const input = demoGraph(NOW);
    const owned: GraphInput = {
      ...input,
      wires: input.wires.map((wire) => (wire.id === "w-owner" ? { ...wire, who: M("owners") } : wire)),
    };
    const { inspector, open } = setup({}, owned);
    await open("owners");
    await userEvent.click(within(inspector).getByRole("button", { name: "Remove you" }));
    const staged = within(inspector).getByRole("group", { name: "Staged change" });
    expect(within(staged).getByRole("alert").textContent).toContain("Blocked by K-105");
    expect((within(staged).getByRole("button", { name: "Save group" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("grants access with a preview, and offers no passkey to a token", async () => {
    const { inspector, open, store } = setup();
    await open("claude-laptop");
    await userEvent.click(within(inspector).getAllByRole("button", { name: "+ Grant access" })[0]!);
    const composer = within(inspector).getByRole("group", { name: "Grant access" });
    await userEvent.click(
      within(within(composer).getByRole("group", { name: "Add a target" })).getByRole("button", {
        name: /^Games/,
      }),
    );
    expect(
      (within(composer).getByRole("checkbox", { name: "Needs a passkey" }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(composer.querySelector(".matrix-diff .chip.diff-gain")?.textContent).toContain("claude-laptop");
    await userEvent.click(within(composer).getByRole("button", { name: "Grant Wire" }));
    expect(store.runBatch).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "wire.set",
        input: expect.objectContaining({ who: "claude-laptop", targetId: "games" }),
      }),
    ]);
  });

  it("blocks the revoke of a token that approves a Wire, and revokes one that approves none", async () => {
    const input = demoGraph(NOW);
    const approver: GraphInput = {
      ...input,
      wires: input.wires.map((wire) => (wire.id === "w-games-you" ? { ...wire, asks: M("ops-bot") } : wire)),
    };
    const { inspector, open, devices } = setup({}, approver);
    await open("ops bot");
    await userEvent.click(within(inspector).getByRole("button", { name: "Revoke device / token…" }));
    const zone = within(inspector).getByRole("region", { name: "Danger zone" });
    expect(zone.textContent).toContain("ops bot approves 1 Wire");
    expect(
      (within(zone).getByRole("button", { name: "Revoke for good" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await open("claude-laptop");
    await userEvent.click(within(inspector).getByRole("button", { name: "Revoke device / token…" }));
    const next = within(inspector).getByRole("region", { name: "Danger zone" });
    expect(next.querySelector(".matrix-diff .chip.diff-lose")?.textContent).toContain("claude-laptop");
    await userEvent.click(within(next).getByRole("button", { name: "Revoke for good" }));
    expect(devices.revoke).toHaveBeenCalledWith("claude-laptop");
  });

  it("keeps the automated sets in a collapsed Auto sets group that opens and closes", async () => {
    const { list } = setup();
    const toggle = within(list).getByRole("button", { name: /Auto sets/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("6");
    const groups = () => within(within(list).getByRole("group", { name: "Groups" })).getAllByRole("option");
    expect(groups().map((option) => option.querySelector("strong")?.textContent)).toEqual([
      "agents",
      "Deploy machines",
      "family",
      "owners",
    ]);
    expect(within(list).queryByRole("option", { name: /^Docker/ })).toBeNull();
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const auto = within(within(list).getByRole("group", { name: "Auto sets" })).getAllByRole("option");
    expect(auto.map((option) => option.querySelector("strong")?.textContent)).toEqual([
      "Anyone who signs in",
      "Docker",
      "Linux",
      "Machines",
      "People",
      "Repos",
    ]);
    await userEvent.click(toggle);
    expect(within(list).queryByRole("option", { name: /^Docker/ })).toBeNull();
  });

  it("folds all views into one group, which says that they give nobody access", async () => {
    const { list } = setup();
    const toggle = within(list).getByRole("button", { name: /^▸?\s*Views/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("they give nobody access");
    expect(within(list).queryByRole("option", { name: /View: Map/ })).toBeNull();
    await userEvent.click(toggle);
    const views = within(within(list).getByRole("group", { name: "Views" })).getAllByRole("option");
    expect(views.map((option) => option.querySelector("strong")?.textContent)).toEqual([
      "View: List",
      "View: Map",
    ]);
  });

  it("opens the Auto sets group when the panel opens on an automated set", () => {
    const { list } = setup({ initialMemberId: M("place:docker") });
    expect(
      within(list)
        .getByRole("button", { name: /Auto sets/ })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      within(list)
        .getByRole("option", { name: /^Docker/ })
        .getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("shows an automated set read-only, and keeps a place set off Wires and Deploy machines from Delete", async () => {
    const { inspector, list, open } = setup();
    await userEvent.click(within(list).getByRole("button", { name: /Auto sets/ }));
    await open("Docker");
    expect(within(inspector).getByText("Kept by kitshn")).toBeTruthy();
    expect(within(inspector).queryByRole("button", { name: "Rename" })).toBeNull();
    expect(within(inspector).queryByRole("button", { name: "+ Add a member" })).toBeNull();
    expect(within(inspector).queryByRole("button", { name: /^Remove / })).toBeNull();
    expect(within(inspector).queryByRole("button", { name: /Delete group/ })).toBeNull();
    expect(within(inspector).queryByRole("button", { name: /Edit identity/ })).toBeNull();
    expect(within(inspector).queryByRole("button", { name: "+ Grant access" })).toBeNull();
    expect(
      within(inspector).getAllByText("Docker picks machines for runOn and holds no Wire.").length,
    ).toBeGreaterThan(0);
    // A kernel set comes from the verifier of each leaf, so a Wire may name it.
    await open("People");
    expect(within(inspector).getByText("Kept by kitshn")).toBeTruthy();
    expect(within(inspector).getAllByRole("button", { name: "+ Grant access" }).length).toBeGreaterThan(0);
    expect(within(inspector).queryByRole("button", { name: "+ Add a member" })).toBeNull();
    await open("Deploy machines");
    expect(within(inspector).getByRole("button", { name: "+ Add a member" })).toBeTruthy();
    expect(within(inspector).queryByRole("button", { name: /Delete group/ })).toBeNull();
  });

  it("says before the press that nobody takes back the end of a connection through a machine", async () => {
    const demo = demoGraph(NOW);
    const id = M("connection");
    const externalId = "studio/t3:client/fixture";
    const { inspector } = setup(
      { initialMemberId: id },
      {
        ...demo,
        members: [...demo.members, { kind: "leaf", id, name: "Orbit", verifier: "place", externalId }],
      },
    );
    await userEvent.click(within(inspector).getByRole("button", { name: "Delete member…" }));
    const { textContent } = within(inspector).getByRole("region", { name: "Danger zone" });
    expect(textContent).toContain("Undo does not bring it back: connect it again from the app.");
    expect(textContent).not.toContain("Undo brings back");
  });

  it("deletes a person through member.delete after its preview", async () => {
    const { inspector, open, store } = setup();
    await open("sam");
    await userEvent.click(within(inspector).getByRole("button", { name: "Delete member…" }));
    const zone = within(inspector).getByRole("region", { name: "Danger zone" });
    await userEvent.click(within(zone).getByRole("button", { name: "Delete for good" }));
    expect(store.runBatch).toHaveBeenCalledWith([{ name: "member.delete", input: { memberId: "sam" } }]);
  });

  it("hands off to the New Member wizard from the header and from a group", async () => {
    const { panel, inspector, open, onOpenNewMember } = setup();
    await userEvent.click(within(panel).getByRole("button", { name: "+ Add member" }));
    expect(onOpenNewMember).toHaveBeenLastCalledWith({ onCreated: expect.any(Function) });
    await open("family");
    await userEvent.click(within(inspector).getByRole("button", { name: "+ Add a member" }));
    await userEvent.click(within(inspector).getByRole("button", { name: "+ Create new member & add…" }));
    expect(onOpenNewMember).toHaveBeenLastCalledWith({ addToSetId: "family" });
    await open("dana");
    await userEvent.click(within(inspector).getByRole("button", { name: "+ Add to group" }));
    await userEvent.click(within(inspector).getByRole("button", { name: "+ New group with dana…" }));
    expect(onOpenNewMember).toHaveBeenLastCalledWith({ initialKind: "set", initialMemberIds: ["dana"] });
  });

  it("follows a new Member request while it is open and moves map highlight in Lens mode", async () => {
    const { inspector, rerender, onFocusMember } = setup({ initialNonce: 1 });
    await userEvent.click(within(inspector).getByRole("button", { name: "Focus on map" }));
    onFocusMember.mockClear();
    rerender({ initialMemberId: M("dana"), initialNonce: 2 });
    expect(within(inspector).getByRole("heading", { name: "dana" })).toBeTruthy();
    expect(onFocusMember).toHaveBeenCalledWith(M("dana"));
  });

  it("keeps the list in a narrow panel on arrow keys, and opens the Inspector on Enter", () => {
    const { panel, list } = setup();
    const split = panel.querySelector(".who-split");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(split?.classList.contains("pane-directory")).toBe(true);
    fireEvent.keyDown(list, { key: "Enter" });
    expect(split?.classList.contains("pane-inspector")).toBe(true);
  });

  it("drops a group draft that is the same members again, and closes the tray on Escape", async () => {
    const { inspector, open, onClose } = setup();
    await open("family");
    await userEvent.click(within(inspector).getByRole("button", { name: "Remove dana" }));
    expect(within(inspector).getByRole("group", { name: "Staged change" })).toBeTruthy();
    await userEvent.click(within(inspector).getByRole("button", { name: "Keep" }));
    expect(within(inspector).queryByRole("group", { name: "Staged change" })).toBeNull();
    await userEvent.click(within(inspector).getByRole("button", { name: "+ Add a member" }));
    fireEvent.keyDown(within(inspector).getByRole("searchbox", { name: "Find a Member to add" }), {
      key: "Escape",
    });
    expect(within(inspector).queryByRole("group", { name: "Add member" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("warns before you delete yourself", async () => {
    const input = demoGraph(NOW);
    // Another permanent owner, and no Wire that asks you, so the delete itself may run.
    const free: GraphInput = {
      ...input,
      wires: [
        ...input.wires.filter((wire) => wire.asks !== M("you")),
        {
          ...input.wires.find((wire) => wire.id === "w-owner")!,
          id: "w-owner-dana" as never,
          who: M("dana"),
          needsPasskey: false,
        },
      ],
    };
    const { inspector, open } = setup({}, free);
    await open("you");
    await userEvent.click(within(inspector).getByRole("button", { name: "Delete member…" }));
    const zone = within(inspector).getByRole("region", { name: "Danger zone" });
    expect(zone.textContent).toContain("This is you");
    expect(
      (within(zone).getByRole("button", { name: "Delete for good" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("moves with arrow keys and closes an inline editor before the panel", async () => {
    const { list, inspector, onClose } = setup();
    expect(within(list).getByRole("option", { selected: true }).textContent).toContain("Everyone");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(within(list).getByRole("option", { selected: true }).textContent).toContain("Dana's Pixel");
    fireEvent.keyDown(list, { key: "End" });
    expect(within(list).getByRole("option", { selected: true }).textContent).toContain("example/riffle");
    await userEvent.click(within(inspector).getByRole("button", { name: "Rename" }));
    const name = within(inspector).getByLabelText("Name");
    fireEvent.keyDown(name, { key: "Escape" });
    expect(within(inspector).queryByLabelText("Name")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(list, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("renames a group and an account without a list, because the page can miss some of them", async () => {
    const { list, inspector, store } = setup();
    for (const [name, call] of [
      [/^family/, { memberId: "family", name: "Clan", kind: "set" }],
      [/^Dana(?!'s)/, { memberId: "dana-account", name: "Clan", kind: "identity" }],
    ] as const) {
      await userEvent.click(within(list).getByRole("option", { name }));
      await userEvent.click(within(inspector).getByRole("button", { name: "Rename" }));
      await userEvent.clear(within(inspector).getByLabelText("Name"));
      await userEvent.type(within(inspector).getByLabelText("Name"), "Clan{Enter}");
      expect(store.runBatch).toHaveBeenLastCalledWith([{ name: "member.set", input: call }]);
    }
  });

  it("marks a guest, keeps them out of groups and approvals, and makes them a full Member", async () => {
    const demo = demoGraph(NOW);
    const guest = {
      kind: "leaf",
      id: M("visitor"),
      name: "Visitor",
      verifier: "person",
      externalId: "visitor@example.com",
      guest: true,
    } as const;
    const { list, inspector, open, store } = setup({}, { ...demo, members: [...demo.members, guest] });
    expect(within(list).getByRole("option", { name: /^Visitor/ }).textContent).toContain("Guest");
    await open("you");
    await userEvent.click(within(inspector).getByRole("button", { name: "+ Grant access" }));
    expect(within(inspector).queryByRole("button", { name: "Visitor" })).toBeNull();
    await open("Visitor");
    expect(within(inspector).queryByRole("region", { name: "Groups" })).toBeNull();
    await userEvent.click(within(inspector).getByRole("button", { name: "Make a full Member" }));
    expect(store.runBatch).toHaveBeenCalledExactlyOnceWith([
      {
        name: "member.set",
        input: {
          memberId: "visitor",
          name: "Visitor",
          kind: "leaf",
          verifier: "person",
          externalId: "visitor@example.com",
          guest: false,
        },
      },
    ]);
  });
});
