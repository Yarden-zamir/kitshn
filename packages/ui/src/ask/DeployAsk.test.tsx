import { line } from "@kitshn/core/client";
import { cleanup, render, screen, within } from "@testing-library/react";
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
const title = () => screen.getByRole("heading", { level: 2 }).textContent;
/** Who gets access, on the first screen. */
const gets = () =>
  [...screen.getByRole("list", { name: "Who gets access" }).children].map(
    (row) => row.querySelector("strong")?.textContent ?? row.textContent,
  );
/** All that the new app gets with the choices on the screen. */
const summary = () => screen.getByRole("region", { name: "What the new app gets" }).textContent;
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
    expect(screen.queryByRole("group", { name: "Approval counts" })).toBeNull();
    expect(title()).toBe("Create pantry in the new Room Homelab");
    expect(screen.getByText("studio", { selector: ".pill span" })).toBeTruthy();
    expect(gets()).toEqual(["everyone", "alice@example.com", "t3 on studio", "example/other-app"]);
    expect(within(wire("ops-team")).getByText("skipped")).toBeTruthy();
    expect((within(wire("ops-team")).getByRole("switch") as HTMLInputElement).disabled).toBe(true);
    expect(summary()).toContain(
      "The person alice@example.com may use it, with a passkey. This makes a new Member.",
    );
    expect(summary()).toContain("The workflows of example/other-app may use it, only for action.migrate");
    expect(summary()).toContain(
      "Gets the secrets: DB_PASSWORD, SESSION_KEY, MAIL_PASS, STRIPE_KEY (if it is set)",
    );
    expect(summary()).not.toContain("ops-team");
  });

  it("says why a connected app approves nothing, and offers it as the one who gets a Wire", async () => {
    const deploy = missingRoom.deploy!;
    const app = { ...deploy.members[0]!, id: "app" as never, name: "Calendar", verifier: "oauth" as const };
    const skipped = {
      ...deploy.wires[4]!,
      label: app.name,
      memberId: app.id,
      skipped: "A connected app or a proxy token cannot approve requests.",
    };
    renderDeploy({
      ...missingRoom,
      deploy: { ...deploy, members: [...deploy.members, app], wires: [skipped] },
    });
    expect(within(wire(app.name)).getByRole("switch")).toHaveProperty("disabled", true);
    expect(within(wire(app.name)).getByText(/cannot approve requests/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Add wire" }));
    await userEvent.click(screen.getByRole("button", { name: "Pick a Member" }));
    expect(screen.getByRole("menuitem", { name: /family/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Calendar/ })).toBeTruthy();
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
    expect(summary()).toContain("t3-studio");
    expect(summary()).toContain(second);
    await userEvent.click(screen.getByRole("switch", { name: "Grant t3 on studio (t3-studio) use" }));
    expect(summary()).not.toContain("t3-studio");
    // One name is left, so it needs no ID.
    expect(summary()).toContain('The machine "t3 on studio" may use it.');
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
    expect(gets()).toEqual(["t3 on studio", "example/other-app", "bob@example.com"]);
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

  it("names what opens to the internet: a Wire of any level, a group with Everyone and an open Room", async () => {
    const open = () => screen.queryByRole("region", { name: "Open to the internet" })?.textContent;
    renderDeploy(missingRoom);
    expect(open()).toContain("Anyone, also without a login, may open it.");
    await userEvent.click(within(wire("everyone")).getByRole("switch"));
    expect(open()).toBeUndefined();
    cleanup();

    const deploy = existingRoom.deploy!;
    const inOpenRoom = (over: Partial<typeof deploy>) =>
      renderDeploy({ ...existingRoom, deploy: { ...deploy, wires: [], ...over } });
    inOpenRoom({ rooms: deploy.rooms.map((room) => ({ ...room, open: room.id === deploy.roomId })) });
    expect(open()).toContain("Anyone on the internet can open what is in the Room Sites.");
    cleanup();
    inOpenRoom({
      wires: deploy.wires.slice(1, 2),
      members: deploy.members.map((member) => ({ ...member, open: member.id === "family" })),
    });
    expect(open()).toContain("The person or group family may open it, for 7d. That includes anyone");
  });

  it("reads the guard of the picked machine by its id, not its name", async () => {
    const machine = (id: string, composeGuard: boolean) => ({
      ...missingRoom.choices![0]!,
      id: id as never,
      label: "studio",
      detail: id,
      composeGuard,
    });
    renderDeploy({ ...missingRoom, choices: [machine("safe", true), machine("old", false)] });
    const outside = () => screen.queryByRole("region", { name: "Reaches outside its own containers" });
    expect(outside()).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: /old/ }));
    expect(outside()).toBeTruthy();
  });

  it("starts at the existing suggested Room and warns when everyone gets more than a view", async () => {
    renderDeploy(existingRoom);
    expect(screen.getByRole("button", { name: "Room: Sites" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Open to the internet" }).textContent).toContain(
      "Anyone, also without a login, may use it.",
    );
    expect(title()).toBe("Create riffle-api in Sites");
    expect(gets()).toEqual(["everyone", "family"]);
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
      const toggle = await screen.findByText("Details");
      expect(toggle.closest("details")?.open).toBe(false);
      expect(title()).toBe("Move blog to a Site");
      const asksFor = screen.getByRole("region", { name: "New version" });
      expect(asksFor.closest("details")).toBeNull();
      const { things, lines } = moveToSite.decision;
      for (const { name, short } of things!) expect(asksFor.textContent).toContain(name + short);
      // Each line is in one row, one tap away, or open.
      for (const { kind, text, row } of lines)
        if (kind === "decides") expect(document.body.textContent).toContain(row ?? text);
      expect(screen.getByRole("region", { name: "Cannot be undone" }).closest("details")).toBeNull();
    },
  );

  it("shows retained volumes and omits the deletion warning for a Compose move", () => {
    const deploy = moveToSite.deploy!;
    renderDeploy({
      ...moveToSite,
      decision: { ...moveToSite.decision, lines: [line.final("Retire Compose app blog")] },
      deploy: {
        ...deploy,
        transition: {
          ...deploy.transition!,
          from: "compose",
          retire: "Compose app blog",
          deletes: [],
          hostnames: [],
        },
      },
    });
    expect(screen.getByText("Compose app")).toBeTruthy();
    expect(screen.getByText(/its Wires and its keys, and the volumes/)).toBeTruthy();
    expect(screen.getByText("No hostname")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Cannot be undone" }).textContent).toBe(
      "Cannot be undoneRetire Compose app blog",
    );
  });

  it("shows the driver and place before and after, what kitshn retires and the hostnames, and approves once", async () => {
    const onAnswer = renderDeploy(moveToSite);
    const move = within(screen.getByTestId("deploy-move"));
    expect(move.getByText("Worker")).toBeTruthy();
    expect(move.getByText("Site")).toBeTruthy();
    expect(move.getAllByText("Cloudflare edge")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "blog.example.com" }).getAttribute("href")).toBe(
      "https://blog.example.com/",
    );
    // What the move retires and deletes for good, named before the approval.
    const final = screen.getByRole("region", { name: "Cannot be undone" });
    expect([...final.querySelectorAll("li")].map((line) => line.textContent)).toEqual([
      "Retire Worker script kitshn-blog",
      "Permanently delete KV namespace CACHE",
      "Permanently delete any Durable Object data of the Worker",
    ]);
    expect(screen.getByText(moveToSite.command).closest("details")?.open).toBe(false);
    // Nothing to pick: no Room menu, no Wires, no Duration strip.
    expect(screen.queryByRole("button", { name: /^Room:/ })).toBeNull();
    expect(screen.queryByRole("group", { name: "Approval counts" })).toBeNull();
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
    const reaches = screen.getByRole("region", { name: "Reaches outside its own containers" }).textContent;
    expect(reaches).toContain("Direct access to a device of the machine (devices:/dev/dri)");
    expect(reaches).toContain("Full root privileges on the machine (privileged)");
    expect(reaches).toContain("does not confirm that it checks Compose files");
    expect(summary()).toContain('Calls outside APIs through: "Anthropic API", "OpenAI API"');
    expect(screen.getByRole("region", { name: "Open to the internet" }).textContent).toContain(
      'Anyone can already call "Anthropic API" and spend its key.',
    );
  });
});
