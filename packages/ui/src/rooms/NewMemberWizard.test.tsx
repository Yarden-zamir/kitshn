import {
  buildGraph,
  roomTarget,
  type GraphInput,
  type MemberId,
  type OpName,
  type OpResult,
  type RoomId,
} from "@kitshn/core/client";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DevicesSource } from "./devices.ts";
import { demoGraph } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { emailError, newShare, NewMemberWizard, type NewMemberWizardProps } from "./NewMemberWizard.tsx";
import { WireEditor, type NewShare } from "./WireEditor.tsx";
import type { Call, RoomsSnapshot } from "./source.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const ok = (data: object): OpResult<OpName> => ({ ok: true, data }) as OpResult<OpName>;

function setup(
  props: Partial<NewMemberWizardProps> = {},
  input: GraphInput = demoGraph(NOW),
  paused = false,
) {
  const snapshot: RoomsSnapshot = {
    graph: input,
    pauseMode: paused ? "pause" : "off",
    viewer: "you" as MemberId,
    admin: true,
    layout: EMPTY_LAYOUT,
    recipeNeeds: {},
    cardHealth: {},
    cardAlerts: {},
    siteReleases: {},
  };
  const store = {
    run: vi.fn(async () => ok({ memberId: "new-1", changeId: "c1" })),
    runBatch: vi.fn(async (calls: readonly Call[]) => calls.map(() => ok({ wireId: "w1", changeId: "c2" }))),
    setNotice: vi.fn(),
  };
  const devices: DevicesSource = {
    invite: vi.fn(async (name: string, memberSetId: MemberId | null) => ({
      code: "0".repeat(32),
      link: null,
      name,
      memberSetId: memberSetId ?? ("owners" as MemberId),
      memberSetName: memberSetId ?? "owners",
      identityId: null,
      identityName: null,
      expiresAt: Date.now() + 60_000,
    })),
    revoke: vi.fn(),
    askAgain: vi.fn(),
  };
  const onClose = vi.fn();
  const onCreated = vi.fn();
  const view = render(
    <NewMemberWizard
      graph={buildGraph(input)}
      snapshot={snapshot}
      now={NOW}
      store={store as unknown as NewMemberWizardProps["store"]}
      devices={devices}
      onClose={onClose}
      onCreated={onCreated}
      {...props}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: /Add someone/ });
  const rerenderWith = (nextInput: GraphInput) =>
    view.rerender(
      <NewMemberWizard
        graph={buildGraph(nextInput)}
        snapshot={{ ...snapshot, graph: nextInput }}
        now={NOW}
        store={store as unknown as NewMemberWizardProps["store"]}
        devices={devices}
        onClose={onClose}
        onCreated={onCreated}
        {...props}
      />,
    );
  return { store, devices, onClose, onCreated, dialog, rerenderWith };
}

const pick = (dialog: HTMLElement, kind: RegExp) =>
  userEvent.click(within(dialog).getByRole("button", { name: kind }));

describe("NewMemberWizard", () => {
  it("stores an email in lower case, names the person after it, and creates with Just create", async () => {
    const { dialog, store, onClose, onCreated } = setup();
    await pick(dialog, /^Person/);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "Alex@Example.COM");
    expect((within(dialog).getByLabelText("Display name") as HTMLInputElement).value).toBe("alex");
    expect(within(dialog).getByText("Stored as alex@example.com to match Cloudflare Access.")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Just create" }));
    expect(store.run).toHaveBeenCalledWith("member.set", {
      memberId: null,
      name: "alex",
      kind: "leaf",
      verifier: "person",
      externalId: "alex@example.com",
    });
    expect(onCreated).toHaveBeenCalledWith("new-1");
    expect(onClose).toHaveBeenCalled();
  });

  it("takes the emails that a recipe takes", () => {
    for (const email of ["", " alex@example.com ", "alex@localhost"]) expect(emailError(email)).toBeNull();
    for (const email of ["alex", "a@b@example.com", "al ex@example.com", `${"a".repeat(65)}@example.com`])
      expect(emailError(email)).toBe("An email looks like alex@example.com.");
  });

  it("refuses a duplicate identity before it calls member.set", async () => {
    const { dialog, store } = setup();
    await pick(dialog, /^Person/);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "DANA@example.com");
    expect(within(dialog).getByText(/Already exists: dana/)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Just create" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(store.run).not.toHaveBeenCalled();
  });

  it("shows the normalized repository before creating its Member", async () => {
    const { dialog, store } = setup();
    await pick(dialog, /^GitHub repo/);
    const field = within(dialog).getByLabelText("Repository (owner/name)");
    const create = within(dialog).getByRole("button", { name: "Just create" }) as HTMLButtonElement;
    await userEvent.type(field, "https://other/sample");
    expect(create.disabled).toBe(true);
    await userEvent.clear(field);
    await userEvent.type(field, "https://github.com/Example/Sample/tree/main");
    expect(within(dialog).getByText("Normalized to example/sample")).toBeTruthy();
    expect((within(dialog).getByLabelText("Display name") as HTMLInputElement).value).toBe("example/sample");
    expect(store.run).not.toHaveBeenCalled();
    expect(store.runBatch).not.toHaveBeenCalled();
    await userEvent.click(create);
    expect(store.run).toHaveBeenCalledWith("member.set", {
      memberId: null,
      name: "example/sample",
      kind: "leaf",
      verifier: "repo",
      externalId: "example/sample",
    });
  });

  it("filters the group picker and shows the leaves that the picks resolve to", async () => {
    const { dialog } = setup();
    await pick(dialog, /^Group/);
    await userEvent.type(within(dialog).getByLabelText("Filter members"), "fam");
    const picks = within(dialog).getByRole("group", { name: "Members of this group" });
    expect(within(picks).getAllByRole("checkbox")).toHaveLength(1);
    await userEvent.click(within(picks).getByRole("checkbox", { name: /^family/ }));
    await userEvent.clear(within(dialog).getByLabelText("Filter members"));
    await userEvent.click(within(picks).getByRole("checkbox", { name: /^you/ }));
    expect(within(dialog).getByRole("status").textContent).toContain("Resolves to 3 identities");
    // everyone is a Member like any other, with a warning when it is picked.
    await userEvent.click(within(picks).getByRole("checkbox", { name: /^Everyone/ }));
    expect(within(picks).getByText("Public · anyone on the internet")).toBeTruthy();
  });

  it("sends a valid service token id, blocks a bad one and omits an empty one", async () => {
    const { dialog, store } = setup();
    await pick(dialog, /^Service token/);
    await userEvent.type(within(dialog).getByLabelText("Display name"), "ci-bot");
    await userEvent.type(within(dialog).getByLabelText("Service token client id"), "abc.access");
    const tokenId = within(dialog).getByLabelText(/Access service token id/);
    await userEvent.type(tokenId, "bad id!");
    const create = within(dialog).getByRole("button", { name: "Just create" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    await userEvent.clear(tokenId);
    await userEvent.click(create);
    expect(store.run).toHaveBeenCalledWith(
      "member.set",
      expect.not.objectContaining({ serviceTokenId: expect.anything() }),
    );
  });

  it("pairs a device in a new group: the group, its Wires, then the invite", async () => {
    const { dialog, store, devices } = setup({ initialKind: "device" });
    await userEvent.type(within(dialog).getByLabelText("Device name"), "Pixel 9");
    await userEvent.click(within(dialog).getByRole("button", { name: "New group for this device" }));
    await userEvent.click(within(dialog).getByRole("button", { name: /^Next: Grant access/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "+ Add Room or card" }));
    await userEvent.click(
      within(within(dialog).getByRole("group", { name: "Add a target" })).getByRole("button", {
        name: /^Games/,
      }),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Grant & make invite" }));
    expect(store.run).toHaveBeenCalledWith("member.set", {
      memberId: null,
      name: "Pixel 9",
      kind: "set",
      memberIds: [],
    });
    expect(store.runBatch.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        name: "wire.set",
        input: expect.objectContaining({ who: "new-1", targetId: "games" }),
      }),
    ]);
    expect(devices.invite).toHaveBeenCalledWith("Pixel 9", "new-1");
    expect(await screen.findByRole("dialog", { name: "Pair Pixel 9" })).toBeTruthy();
  });

  it("warns that Wires on an existing group reach all of its members", async () => {
    const { dialog } = setup({ initialKind: "device" });
    await userEvent.type(within(dialog).getByLabelText("Device name"), "tab");
    await userEvent.click(within(dialog).getByRole("button", { name: /^family · / }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Next: Add access →" }));
    expect(within(dialog).getByRole("note").textContent).toContain(
      "go on the group family, so all 2 members",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: 'Switch to new group "tab"' }));
    expect(within(dialog).queryByText(/go on the group family/)).toBeNull();
  });

  it("starts from the Access Matrix with the target pill, a draft Wire and its diff", async () => {
    const { dialog } = setup({ initialShare: newShare(roomTarget("games" as RoomId), "use") });
    expect(within(dialog).getByText("For Games · USE")).toBeTruthy();
    await pick(dialog, /^Person/);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "alex@example.com");
    await userEvent.click(within(dialog).getByRole("button", { name: /^Next: Grant access/ }));
    expect(within(dialog).getByRole("listitem", { name: "Wire on Games" })).toBeTruthy();
    const diff = within(dialog).getByRole("region", { name: "Access of Games" });
    expect(diff.querySelector(".chip.diff-gain")?.textContent).toContain("alex");
  });

  it("takes over everything that somebody chose in the share editor, up to the call", async () => {
    const onNewMember = vi.fn<(share: NewShare) => void>();
    const { unmount } = render(
      <WireEditor
        graph={buildGraph(demoGraph(NOW))}
        target={roomTarget("games" as RoomId)}
        wire={null}
        level="use"
        now={NOW}
        memberIcon={() => "person"}
        onSend={() => {}}
        onNewMember={onNewMember}
        onClose={() => {}}
      />,
    );
    const form = within(document.body);
    const press = (name: string | RegExp) => userEvent.click(form.getByRole("button", { name }));
    // A passkey needs a person, so somebody chose one first and then thought again.
    await userEvent.type(form.getAllByRole("searchbox")[0]!, "dana");
    await userEvent.click(form.getAllByRole("button", { name: /^dana/ })[0]!);
    await userEvent.click(form.getByText("Operations, approval and passkey"));
    await press("+ exec.run");
    await press("+ compose.logs");
    await userEvent.click(form.getByLabelText("Needs a passkey"));
    const asks = within(form.getByRole("group", { name: "Asks" }));
    await userEvent.type(asks.getByRole("searchbox"), "dana");
    await userEvent.click(asks.getAllByRole("button", { name: /^dana/ })[0]!);
    await press("24h");
    await userEvent.click(form.getByRole("button", { name: "+ Someone new…" }));
    const [share] = onNewMember.mock.calls[0]!;
    unmount();

    const { dialog, store } = setup({ initialShare: share });
    await pick(dialog, /^Person/);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "alex@example.com");
    await userEvent.click(within(dialog).getByRole("button", { name: /^Next: Grant access/ }));
    const row = within(dialog).getByRole("listitem", { name: "Wire on Games" });
    expect(within(row).getByText("exec.run, compose.logs · Approval by dana · Passkey")).toBeTruthy();
    expect(within(row).getByText("24h")).toBeTruthy();
    const before = Date.now();
    await userEvent.click(within(dialog).getByRole("button", { name: /^Create & grant 1 Wire/ }));
    await waitFor(() => expect(store.runBatch).toHaveBeenCalled());
    const [{ input }] = store.runBatch.mock.calls[0]![0] as unknown as [{ input: Record<string, unknown> }];
    expect(input).toMatchObject({
      who: "new-1",
      targetId: "games",
      level: "use",
      ops: ["exec.run", "compose.logs"],
      needsPasskey: true,
      asks: "dana",
    });
    expect(Number(input["endsAt"]) - before).toBeGreaterThanOrEqual(24 * 3_600_000);
    expect(Number(input["endsAt"]) - before).toBeLessThan(24 * 3_600_000 + 10_000);
  });

  it("keeps the exact end, and says when a passkey cannot go with it", async () => {
    const end = Date.now() + 5 * 3_600_000;
    const { dialog, store } = setup({
      initialShare: {
        ...newShare(roomTarget("games" as RoomId)),
        needsPasskey: true,
        expiry: "custom",
        end,
      },
    });
    await pick(dialog, /^GitHub repo/);
    await userEvent.type(within(dialog).getByLabelText("Repository (owner/name)"), "acme/web");
    await userEvent.click(within(dialog).getByRole("button", { name: /^Next: Grant access/ }));
    const row = within(within(dialog).getByRole("listitem", { name: "Wire on Games" }));
    expect(row.getByRole("alert").textContent).toContain("this Wire asks for none");
    expect(row.getByText(/^Ends /)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: /^Create & grant 1 Wire/ }));
    await waitFor(() => expect(store.runBatch).toHaveBeenCalled());
    expect(store.runBatch.mock.calls[0]![0][0]!.input).toMatchObject({ endsAt: end, needsPasskey: false });
  });

  it("lets only a person or a group with a person prove a passkey", async () => {
    const draft = async (kind: RegExp, fill: (dialog: HTMLElement) => Promise<void>) => {
      const { dialog } = setup({ initialShare: newShare(roomTarget("games" as RoomId)) });
      await pick(dialog, kind);
      await fill(dialog);
      await userEvent.click(within(dialog).getByRole("button", { name: /^Next: Grant access/ }));
      await userEvent.click(within(dialog).getByRole("button", { name: /^Options/ }));
      const box = within(dialog).getByRole("checkbox", { name: "Needs a passkey" }) as HTMLInputElement;
      const disabled = box.disabled;
      cleanup();
      return disabled;
    };
    expect(
      await draft(/^Person/, (d) => userEvent.type(within(d).getByLabelText("Email address"), "a@b.co")),
    ).toBe(false);
    expect(
      await draft(/^GitHub repo/, (d) =>
        userEvent.type(within(d).getByLabelText("Repository (owner/name)"), "acme/web"),
      ),
    ).toBe(true);
    expect(
      await draft(/^Group/, async (d) => {
        await userEvent.type(within(d).getByLabelText("Display name"), "bots");
        await userEvent.click(within(d).getByRole("checkbox", { name: /^claude-laptop/ }));
      }),
    ).toBe(true);
  });

  it("shows the diff of a Room with no card instead of No Wire changes", async () => {
    const input = demoGraph(NOW);
    const empty: GraphInput = {
      ...input,
      rooms: [...input.rooms, { id: "empty" as RoomId, parentRoomId: null, name: "Empty" }],
    };
    const { dialog } = setup({ initialShare: newShare(roomTarget("empty" as RoomId)) }, empty);
    await pick(dialog, /^Person/);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "alex@example.com");
    await userEvent.click(within(dialog).getByRole("button", { name: /^Next: Grant access/ }));
    const diff = within(dialog).getByRole("region", { name: "Access of Empty" });
    expect(within(diff).getByText("Empty Room · future cards here inherit this Wire.")).toBeTruthy();
    expect(diff.querySelector(".chip.diff-gain")?.textContent).toContain("alex");
  });

  it("keeps the made Member after a failed Wire and retries only the Wires that did not run", async () => {
    const { dialog, store } = setup({ initialShare: newShare(roomTarget("games" as RoomId)) });
    store.runBatch.mockResolvedValueOnce([
      ok({ wireId: "w1", changeId: "c2" }),
      { ok: false, error: { code: "refused", message: "Needs control on Sites." } },
    ]);
    await pick(dialog, /^Person/);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "alex@example.com");
    await userEvent.click(within(dialog).getByRole("button", { name: /^Next: Grant access/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "+ Add Room or card" }));
    await userEvent.click(
      within(within(dialog).getByRole("group", { name: "Add a target" })).getByRole("button", {
        name: /^Sites \d+$/,
      }),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Create & grant 2 Wires" }));
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "Created alex, but the Wire on Sites did not run",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Retry 1 Wire" }));
    expect(store.run).toHaveBeenCalledTimes(1);
    expect(store.runBatch.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ input: expect.objectContaining({ who: "new-1", targetId: "sites" }) }),
    ]);
  });

  it("keeps the spaces of a typed name", async () => {
    const { dialog, store } = setup();
    await pick(dialog, /^Group/);
    await userEvent.type(within(dialog).getByLabelText("Display name"), "Home lab crew");
    expect((within(dialog).getByLabelText("Display name") as HTMLInputElement).value).toBe("Home lab crew");
    await userEvent.click(within(dialog).getByRole("button", { name: "Just create" }));
    expect(store.run).toHaveBeenCalledWith("member.set", expect.objectContaining({ name: "Home lab crew" }));
  });

  it("adds a made Member to the group that it was opened from, and reports a failed add", async () => {
    const { dialog, store, onCreated } = setup({ addToSetId: "family" as MemberId });
    store.runBatch.mockResolvedValueOnce([{ ok: false, error: { code: "refused", message: "No." } }]);
    await pick(dialog, /^Person/);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "alex@example.com");
    await userEvent.click(within(dialog).getByRole("button", { name: "Just create" }));
    expect(store.runBatch.mock.calls[0]?.[0]).toEqual([
      {
        name: "member.set",
        input: { memberId: "family", name: "family", kind: "set", memberIds: ["dana", "sam", "new-1"] },
      },
    ]);
    expect(within(dialog).getByRole("alert").textContent).toContain("adding it to family did not run");
    // Closing still hands over the made Member.
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(onCreated).toHaveBeenCalledWith("new-1");
  });

  it("pairs a device straight into the group that it was opened from, with no second group", async () => {
    const { dialog, store, devices } = setup({ initialKind: "device", addToSetId: "family" as MemberId });
    expect(within(dialog).queryByRole("button", { name: "New group for this device" })).toBeNull();
    expect(within(dialog).getByText("The device joins the group family.")).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText("Device name"), "tab");
    await userEvent.click(within(dialog).getByRole("button", { name: "Make invite" }));
    expect(devices.invite).toHaveBeenCalledWith("tab", "family");
    expect(store.run).not.toHaveBeenCalled();
    expect(store.runBatch).not.toHaveBeenCalled();
  });

  it("locks the kind and details of a made device group after a failed invite", async () => {
    const { dialog, store, devices } = setup({ initialKind: "device" });
    vi.mocked(devices.invite).mockRejectedValueOnce(new Error("No Cloudflare token."));
    await userEvent.type(within(dialog).getByLabelText("Device name"), "tab");
    await userEvent.click(within(dialog).getByRole("button", { name: "New group for this device" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Make invite without access" }));
    expect(within(dialog).getByRole("alert").textContent).toContain("No Cloudflare token.");
    expect((within(dialog).getByRole("button", { name: "← Back" }) as HTMLButtonElement).disabled).toBe(true);
    // A disabled fieldset disables its inputs, which `:disabled` matches.
    expect(within(dialog).getByLabelText("Device name").closest("fieldset")?.disabled).toBe(true);
    expect((within(dialog).getByRole("button", { name: /1\s*Kind/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Make invite without access" }));
    expect(store.run).toHaveBeenCalledTimes(1);
    expect(devices.invite).toHaveBeenLastCalledWith("tab", "new-1");
  });

  it("disables every create while kitshn is paused", async () => {
    const { dialog } = setup({ initialKind: "person" }, demoGraph(NOW), true);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "alex@example.com");
    expect(within(dialog).getByRole("alert").textContent).toContain("kitshn is paused");
    expect((within(dialog).getByRole("button", { name: "Just create" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("keeps step-2 group-join retry enabled after the map reloads with the made Member", async () => {
    const base = demoGraph(NOW);
    const { dialog, store, onClose, onCreated, rerenderWith } = setup(
      { initialKind: "person", addToSetId: "family" as MemberId },
      base,
    );
    expect(within(dialog).getByText("After it is made, this Member joins the group family.")).toBeTruthy();
    vi.mocked(store.runBatch).mockResolvedValueOnce([
      { ok: false, error: { code: "refused", message: "Needs approval." } },
    ] as unknown as OpResult<OpName>[]);
    await userEvent.type(within(dialog).getByLabelText("Email address"), "alex@example.com");
    await userEvent.click(within(dialog).getByRole("button", { name: "Just create" }));
    expect(within(dialog).getByRole("alert").textContent).toContain("adding it to family did not run");

    // Map reloads with the newly created person: duplicate check must not disable retry.
    const reloaded: GraphInput = {
      ...base,
      members: [
        ...base.members,
        {
          id: "new-1" as MemberId,
          kind: "leaf",
          name: "alex",
          verifier: "person",
          externalId: "alex@example.com",
        },
      ],
    };
    rerenderWith(reloaded);
    const retry = within(dialog).getByRole("button", { name: "Add to family" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(within(dialog).queryByText(/Already exists/)).toBeNull();

    await userEvent.click(retry);
    expect(store.run).toHaveBeenCalledTimes(1);
    expect(store.runBatch).toHaveBeenCalledTimes(2);
    expect(onCreated).toHaveBeenCalledWith("new-1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("refuses a group-join cycle on step 2 and previews inherited group access on step 3", async () => {
    const { dialog, store } = setup({ initialKind: "set", addToSetId: "family" as MemberId });
    await userEvent.type(within(dialog).getByLabelText("Display name"), "sub-family");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /family/i }));
    expect(within(dialog).getByText(/breaks the map|cycle/i)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Just create" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(store.run).not.toHaveBeenCalled();

    // Uncheck family, pick alex? Pick dana (a person) instead and preview step 3: family's reached targets appear.
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /family/i }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /you/i }));
    await userEvent.click(within(dialog).getByRole("button", { name: /Next: Grant access/ }));
    expect(within(dialog).getByRole("region", { name: "Access of Home lab" })).toBeTruthy();
  });

  it("never lists everyone as a kind", () => {
    const { dialog } = setup();
    const kinds = within(within(dialog).getByRole("group", { name: "Kind" })).getAllByRole("button");
    expect(kinds.map((each) => each.textContent)).not.toContain(expect.stringMatching(/everyone/i));
    expect(kinds).toHaveLength(6);
  });
});
