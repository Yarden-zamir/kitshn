import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ApprovalCard } from "./ApprovalCard.tsx";
import { AskApp } from "./AskApp.tsx";
import DeployAsk from "./DeployAsk.tsx";
import { demoDeployAsks } from "./demo-deploy.ts";
import { fakeSource, NOW } from "./fixture.ts";
import type { AskView } from "./model.ts";

function renderDeploy(ask: AskView) {
  const onAnswer = vi.fn();
  render(
    <ApprovalCard
      ask={ask}
      position={0}
      total={1}
      now={NOW}
      busy={false}
      onAnswer={onAnswer}
      onRevoke={() => {}}
      onGo={() => {}}
      deployOf={(props) => <DeployAsk {...props} />}
    />,
  );
  return onAnswer;
}

const [missingRoom, existingRoom, moveToSite] = demoDeployAsks(NOW) as [AskView, AskView, AskView];
const summary = () => screen.getByTestId("deploy-summary").textContent;
const wire = (label: string) =>
  within(screen.getByRole("list", { name: "Wires of the new card" }))
    .getByText(label)
    .closest("li")!;

describe("first-deploy Ask", () => {
  it("keeps Folder destinations under their Room and honors placement limits", async () => {
    const deploy = existingRoom.deploy!;
    const rooms = [
      { id: "media" as never, name: "Media", parentRoomId: deploy.roomId, canPlace: true },
      { id: "locked" as never, name: "Locked", parentRoomId: deploy.roomId, canPlace: false },
      ...deploy.rooms,
    ];
    renderDeploy({ ...existingRoom, deploy: { ...deploy, rooms } });
    await userEvent.click(screen.getByRole("button", { name: /^Room:/ }));
    expect(screen.queryByRole("menuitem", { name: "Sites / Media" })).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "Folders in Sites", expanded: false }));
    expect(screen.getByRole("menuitem", { name: /Sites .*Locked/ })).toHaveProperty("disabled", true);
    await userEvent.click(screen.getByRole("menuitem", { name: "Sites / Media" }));
    expect(screen.getByRole("button", { name: "Room: Sites / Media" })).toBeTruthy();
  });
  it("defaults a missing suggested Room to Create, keeps each Wire apart, and has no Duration strip", async () => {
    renderDeploy(missingRoom);
    expect(screen.getByRole("button", { name: "Room: Create new Room Homelab" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Duration" })).toBeNull();
    expect(summary()).toBe("pantry → new Room Homelab · studio · 4 Wires · 2 new Members");
    expect(within(wire("ops-team")).getByText("skipped")).toBeTruthy();
    expect((within(wire("ops-team")).getByRole("switch") as HTMLInputElement).disabled).toBe(true);
    // The access diff of the new card: the kept Wires gain access.
    const diff = await screen.findByRole("group", { name: "Access after the change" });
    expect(within(diff).getByText("alice@example.com")).toBeTruthy();
  });

  it("shows skipped connected apps without offering them in the Wire picker", async () => {
    const deploy = missingRoom.deploy!;
    const app = { ...deploy.members[0]!, id: "app" as never, name: "Calendar", verifier: "oauth" as const };
    const skipped = {
      ...deploy.wires[4]!,
      label: app.name,
      memberId: app.id,
      skipped: "Connected apps cannot receive new Wires",
    };
    renderDeploy({
      ...missingRoom,
      deploy: { ...deploy, members: [...deploy.members, app], wires: [skipped] },
    });
    expect(within(wire(app.name)).getByRole("switch")).toHaveProperty("disabled", true);
    expect(within(wire(app.name)).getByText(/Connected apps cannot/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Add wire" }));
    await userEvent.click(screen.getByRole("button", { name: "Pick a Member" }));
    expect(screen.getByRole("menuitem", { name: /family/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Calendar/ })).toBeNull();
  });

  it("distinguishes same-name recipients before selecting and granting a Wire", async () => {
    const deploy = missingRoom.deploy!;
    renderDeploy({
      ...missingRoom,
      deploy: { ...deploy, members: deploy.members.map((m) => ({ ...m, name: "T3 thread on Studio" })) },
    });
    expect(within(wire("t3 on studio")).getByText("t3-studio")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Add wire" }));
    await userEvent.click(screen.getByRole("button", { name: "Pick a Member" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /T3 thread on Studio.*family/ }));
    expect(within(screen.getByRole("group", { name: "New Wire" })).getByText("family")).toBeTruthy();
  });

  it("keeps each same-name machine suggestion independent and identifies the recipient in the summary", async () => {
    const deploy = missingRoom.deploy!;
    const machine = deploy.wires.find((w) => w.whoKind === "machine")!;
    const second = deploy.members.find((m) => m.id === "family")!.id;
    renderDeploy({
      ...missingRoom,
      deploy: { ...deploy, wires: [machine, { ...machine, memberId: second }] },
    });
    const group = screen.getByRole("group", { name: "Access after the change" });
    expect(group.textContent).toContain("t3-studio");
    expect(group.textContent).toContain(second);
    await userEvent.click(screen.getByRole("switch", { name: "Grant t3 on studio (t3-studio) use" }));
    expect(group.textContent).not.toContain("t3-studio");
    expect(group.textContent).toContain(second);
    expect(
      (screen.getByRole("switch", { name: "Grant t3 on studio (family) use" }) as HTMLInputElement).checked,
    ).toBe(true);
  });

  it("sends the Room, the exact Wires and the machine that the approver picked", async () => {
    const onAnswer = renderDeploy(missingRoom);
    await userEvent.click(within(wire("everyone")).getByRole("switch"));
    await userEvent.click(within(wire("alice@example.com")).getByRole("button", { name: "✓ Create Member" }));
    await userEvent.click(
      within(wire("t3 on studio")).getByRole("button", { name: "Level for t3 on studio (t3-studio): use" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: "control" }));
    await userEvent.click(screen.getByRole("button", { name: "Add wire" }));
    const adding = screen.getByRole("group", { name: "New Wire" });
    await userEvent.click(within(adding).getByRole("button", { name: "email" }));
    await userEvent.type(within(adding).getByLabelText(/Email/), "bob@example.com");
    await userEvent.click(within(adding).getByRole("button", { name: "Add Wire" }));
    expect(summary()).toBe("pantry → new Room Homelab · studio · 3 Wires · 2 new Members");
    await userEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    const common = { ops: null, needsPasskey: false, asks: null, expiresIn: null };
    expect(onAnswer).toHaveBeenCalledWith({
      askId: "ask-first-deploy",
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
      choice: "studio",
      room: { create: "Homelab" },
      wires: [
        { ...common, who: { memberId: "t3-studio" }, level: "control" },
        {
          ...common,
          who: { create: { verifier: "repo", externalId: "example/other-app" } },
          level: "use",
          ops: ["action.migrate"],
        },
        { ...common, who: { create: { verifier: "person", externalId: "bob@example.com" } }, level: "view" },
      ],
    });
  });

  it("places the card in an existing Room, or a new Room with another name", async () => {
    const onAnswer = renderDeploy(missingRoom);
    await userEvent.click(screen.getByRole("button", { name: /^Room:/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "New Room with another name…" }));
    const approve = screen.getByRole("button", { name: /^Approve/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText("Name of the new Room"), "Kitchen");
    await userEvent.click(screen.getByRole("button", { name: /^Room:/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Sites" }));
    await userEvent.click(approve);
    expect(onAnswer.mock.lastCall?.[0]).toMatchObject({ room: { roomId: "sites" } });
  });

  it("keeps the custom Room name input open while typing through the missing suggested Room name", async () => {
    const onAnswer = renderDeploy(missingRoom);
    await userEvent.click(screen.getByRole("button", { name: /^Room:/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "New Room with another name…" }));
    const input = screen.getByLabelText("Name of the new Room");
    await userEvent.type(input, "Homelab 2");
    expect((screen.getByLabelText("Name of the new Room") as HTMLInputElement).value).toBe("Homelab 2");
    await userEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    expect(onAnswer.mock.lastCall?.[0]).toMatchObject({ room: { create: "Homelab 2" } });
  });

  it("allows adding an email or repo Wire when no existing Members are listed, and shows approvedRoom once answered", async () => {
    const noMembers: AskView = {
      ...missingRoom,
      deploy: { ...missingRoom.deploy!, members: [] },
    };
    const onAnswer = renderDeploy(noMembers);
    await userEvent.click(screen.getByRole("button", { name: "Add wire" }));
    const adding = screen.getByRole("group", { name: "New Wire" });
    await userEvent.type(within(adding).getByLabelText(/Email/), "new@example.com");
    await userEvent.click(within(adding).getByRole("button", { name: "Add Wire" }));
    await userEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    expect(onAnswer.mock.lastCall?.[0].wires).toContainEqual(
      expect.objectContaining({ who: { create: { verifier: "person", externalId: "new@example.com" } } }),
    );
  });

  it("shows the approved Room on an already answered first-deploy Ask", () => {
    const answered: AskView = {
      ...missingRoom,
      state: {
        status: "approved",
        by: "yarden",
        byYou: true,
        choice: { duration: "once", targetScope: "card", opScope: "op" },
        wire: { kind: "none" },
      },
      deploy: { ...missingRoom.deploy!, approvedRoom: { roomId: "sites" as never } },
    };
    renderDeploy(answered);
    expect(screen.getByRole("button", { name: "Room: Sites" })).toBeTruthy();
  });

  it("starts at the existing suggested Room and warns when everyone gets more than a view", async () => {
    renderDeploy(existingRoom);
    expect(screen.getByRole("button", { name: "Room: Sites" })).toBeTruthy();
    expect(await screen.findByText(/Anyone on the internet gets USE/)).toBeTruthy();
    expect(summary()).toBe("riffle-api → Sites · 2 Wires");
  });
});

describe("move-to-site Ask", () => {
  it.each(["standalone", "Inbox"])(
    "shows the release effects before opening details in %s",
    async (surface) => {
      const asks = [{ ...moveToSite, expiresAt: Date.now() + 60_000 }];
      render(
        <AskApp
          askId={moveToSite.id}
          source={fakeSource(asks).source}
          {...(surface === "Inbox" && { embedded: asks })}
          deployOf={(props) => <DeployAsk {...props} />}
        />,
      );
      const toggle = await screen.findByText("Command and permissions");
      expect(toggle.closest("details")?.open).toBe(false);
      expect(screen.getByRole("heading", { name: "Move blog" })).toBeTruthy();
      expect(screen.getByText("blog-prod")).toBeTruthy();
      for (const line of ["Replace Active Site config", "Use api", "Read secret TOKEN from blog (blog-prod)"])
        expect(screen.getByText(line).closest("details")).toBeNull();
      expect(screen.getByText("cannot be undone").closest("details")).toBeNull();
      expect(screen.getByText("control on blog · secrets.read.TOKEN").closest("details")?.open).toBe(false);
    },
  );

  it("shows retained volumes and omits the deletion warning for a Compose move", () => {
    const deploy = moveToSite.deploy!;
    renderDeploy({
      ...moveToSite,
      deploy: {
        ...deploy,
        transition: {
          ...deploy.transition!,
          additionalEffects: [],
          from: "compose",
          retire: "Compose app blog",
          deletes: [],
          hostnames: [],
        },
      },
    });
    expect(screen.getByText("Compose app")).toBeTruthy();
    expect(screen.getByText(/Wires, keys, volumes/)).toBeTruthy();
    expect(screen.getByText("No hostname")).toBeTruthy();
    expect(screen.queryByTestId("deploy-deletes")).toBeNull();
    expect(screen.queryByText("Replace Active Site config")).toBeNull();
  });

  it("shows the driver and place before and after, what kitshn retires and the hostnames, and approves once", async () => {
    const onAnswer = renderDeploy(moveToSite);
    expect(screen.getByRole("heading", { name: "Move blog" })).toBeTruthy();
    const move = within(screen.getByTestId("deploy-move"));
    expect(move.getByText("Worker")).toBeTruthy();
    expect(move.getByText("Site")).toBeTruthy();
    expect(move.getAllByText("place-edge")).toHaveLength(2);
    expect(screen.getByText("Worker script kitshn-blog")).toBeTruthy();
    expect(screen.getByRole("link", { name: "blog.example.com" }).getAttribute("href")).toBe(
      "https://blog.example.com/",
    );
    const toggle = screen.getByText("Command and permissions");
    expect(toggle.closest("details")?.open).toBe(false);
    expect(screen.getByTestId("deploy-deletes").closest("details")).toBeNull();
    await userEvent.click(toggle);
    expect(toggle.closest("details")?.open).toBe(true);
    expect(screen.getByText(moveToSite.command)).toBeTruthy();
    expect(screen.getByText("control on Sites · release.deploy")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Approve · Move.*Passkey/ })).toBeTruthy();
    // The data that the move deletes for good, named before the approval.
    const deletes = screen.getByTestId("deploy-deletes").textContent;
    expect(deletes).toContain("cannot be undone");
    expect(deletes).toContain("KV namespace CACHE");
    expect(deletes).toContain("any Durable Object data of the Worker");
    // Nothing to pick: no Room menu, no Wires, no Duration strip.
    expect(screen.queryByRole("button", { name: /^Room:/ })).toBeNull();
    expect(screen.queryByRole("group", { name: "Duration" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^Approve · Move/ }));
    expect(onAnswer).toHaveBeenCalledWith({
      askId: "ask-move-to-site",
      answer: "approve",
      duration: "once",
      targetScope: "room",
      opScope: "op",
      room: { roomId: "sites" },
      wires: [],
    });
  });

  it("shows exact hostAccess settings, unguarded machine warnings, and linked proxies with public spend risk", () => {
    const deploy = existingRoom.deploy!;
    const askWithContainment: AskView = {
      ...existingRoom,
      choices: [
        {
          id: "studio" as never,
          label: "studio",
          detail: "linux x64",
          sets: ["Deploy machines"],
          online: true,
          canApprove: true,
          composeGuard: false,
        },
      ],
      chosenPlaceId: "studio" as never,
      deploy: {
        ...deploy,
        hostAccess: ["devices:/dev/dri", "privileged"],
        proxies: [
          { cardId: "anthropic-7f3a1b", name: "Anthropic API", publicSpend: true },
          { cardId: "openai-2c9d41", name: "OpenAI API", publicSpend: false },
        ],
      } as AskView["deploy"],
    };
    renderDeploy(askWithContainment);
    const hostAccess = screen.getByRole("region", { name: "Host access" });
    expect(hostAccess.textContent).toContain("Direct access to the host device /dev/dri");
    expect(hostAccess.textContent).toContain("Full root privileges on host");
    expect(hostAccess.textContent).toContain("does not check Compose files");
    const proxies = screen.getByRole("region", { name: "Proxies" });
    expect(proxies.textContent).toContain("Anthropic API");
    expect(proxies.textContent).toContain("OpenAI API");
    expect(proxies.textContent).toContain("Public spend");
  });
});

it("shows the original proposal with environment metadata and skipped Wires", async () => {
  renderDeploy(missingRoom);
  const title = screen.getByText("Proposed recipe changes");
  await userEvent.click(title);
  await screen.findByText("DB_PASSWORD · secret · required");
  const proposal = title.parentElement!;
  expect(proposal.textContent).toContain("DB_PASSWORD · secret · required");
  expect(proposal.textContent).toContain("Skipped · ops-team");
  expect(proposal.textContent).toContain("action.migrate");
});
