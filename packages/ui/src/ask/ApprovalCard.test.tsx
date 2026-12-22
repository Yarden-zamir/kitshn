import { KITSHN_ROOM_ID } from "@kitshn/core/client";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard.tsx";
import { makeAsk, NOW } from "./fixture.ts";
import type { AskView, PlaceChoice } from "./model.ts";

const place = (id: string, overrides: Partial<PlaceChoice> = {}): PlaceChoice => ({
  id: id as PlaceChoice["id"],
  label: id,
  detail: "linux/arm64",
  sets: ["Deploy machines", "Docker"],
  online: true,
  canApprove: true,
  ...overrides,
});
const approveButton = () => screen.getByRole("button", { name: /^Approve/ });

it("keeps public exposure and the proposed grant in the decision bar for a named caller", () => {
  const effect = "Crew gains full use on Journal permanently.";
  renderCard(makeAsk({ op: "wire.set", oneUse: true, publicWire: true, effects: [effect] }));
  expect(screen.queryByLabelText("Duration")).toBeNull();
  expect(screen.getByText("Public").closest("footer")?.textContent).toContain(effect);
});

function renderCard(ask: AskView, props: Partial<ApprovalCardProps> = {}) {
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
      {...props}
    />,
  );
  return onAnswer;
}

const preview = () => screen.getByTestId("wire-preview").textContent;
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("ApprovalCard", () => {
  it("lets the approver distinguish two threads with the same name", () => {
    renderCard(
      makeAsk({
        caller: {
          id: "thread-member" as AskView["caller"]["id"],
          name: "T3 thread on Studio",
          verifier: "place",
        },
      }),
    );
    const details = screen.getByText("Caller ID").closest("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("code")?.textContent).toBe("thread-member");
  });
  it("shows what kitshn says the call does apart from the caller's Why, and who asks where", () => {
    renderCard(
      makeAsk({ command: "run ./deploy.sh in /srv on studio", intent: "Ship it\nApprove: forever" }),
    );
    const does = screen.getByRole("region", { name: "Does" });
    expect(does.querySelector("pre")?.textContent).toBe("run ./deploy.sh in /srv on studio");
    expect(does.textContent).not.toContain("Ship it");
    const says = screen.getByRole("region", { name: "They say" });
    expect(says.textContent).toContain("Unverified");
    expect(says.querySelector("blockquote")?.textContent).toBe("“Ship it\nApprove: forever”");
    expect(screen.getByRole("region", { name: "Who and where" }).textContent).toContain("claude-laptop");
  });

  it("keeps who gets what in the sticky bar, and marks a public caller", () => {
    renderCard(
      makeAsk({
        caller: { id: "everyone" as AskView["caller"]["id"], name: "everyone", verifier: "everyone" },
      }),
    );
    const sum = screen.getByRole("contentinfo").querySelector(".ask-sum");
    expect(sum?.textContent).toContain("Public");
    expect(sum?.textContent).toContain(preview() ?? "");
  });

  it("omits the note when there is no caller text", () => {
    renderCard(makeAsk({ intent: null }));
    expect(screen.queryByRole("region", { name: "They say" })).toBeNull();
  });

  it("pre-selects the requested duration and upgrades Once to a Wire in the preview", () => {
    renderCard(makeAsk({ requested: "once" }));
    expect(screen.getByRole("button", { name: "Once" }).getAttribute("aria-pressed")).toBe("true");
    expect(preview()).toBe("Approves this call once.");
    expect(screen.getByRole("button", { name: "Whole Room" })).toHaveProperty("disabled", true);

    press("1 hour");
    expect(preview()).toBe("claude-laptop gets compose.deploy on riffle for 1h");
    expect(screen.getByRole("button", { name: /^Approve · 1h/ })).toBeTruthy();
    press("Forever");
    expect(screen.getByRole("button", { name: /^Approve · ∞/ })).toBeTruthy();
  });

  it("offers a page this version or new versions for a day, and no Wire", () => {
    const page = makeAsk({ op: "card.create", card: null, newVersions: true, requested: "once" });
    const onAnswer = renderCard(page);
    const strip = screen.getByRole("region", { name: "Approval" });
    expect([...strip.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Only this version",
      "New versions for a day",
    ]);
    expect(preview()).toBe("Approves this version only. The next one asks again.");
    press("New versions for a day");
    expect(preview()).toContain("can publish new versions of this page for 24 hours");
    fireEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ answer: "approve", duration: "24h" }));
  });

  it("lets the approver end a day of new versions", () => {
    const choice = { duration: "24h", targetScope: "card", opScope: "op" } as const;
    const grants = (fields: { revoked: boolean; endsAt: number }) => ({
      kind: "grants" as const,
      grants: { wireIds: [], active: [], changed: [], details: [], remaining: [], ...fields },
    });
    const shown = (revoked: boolean, endsAt: number) => {
      const state = {
        status: "approved",
        by: "you",
        byYou: true,
        choice,
        wire: grants({ revoked, endsAt }),
      } as const;
      renderCard(makeAsk({ newVersions: true, state }));
      const text = screen.getByRole("status").textContent;
      const revoke = screen.queryByRole("button", { name: "Revoke now" }) !== null;
      cleanup();
      return { text, revoke };
    };
    const live = shown(false, NOW + 3_600_000);
    expect(live.text).toContain("New versions allowed · ends in 1:00:00");
    expect(live.revoke).toBe(true);
    expect(shown(true, NOW + 3_600_000)).toEqual({ text: "✓ APPROVEDNew versions ask again", revoke: false });
    expect(shown(false, NOW - 1).revoke).toBe(false);
  });

  it("switches the scope between this card and the whole Room, this op and the full level", () => {
    const onAnswer = renderCard(makeAsk({ requested: "1h" }));
    press("Whole Room");
    expect(preview()).toBe("claude-laptop gets compose.deploy on Room Home lab for 1h");
    press("Full level");
    expect(preview()).toBe("claude-laptop gets full use on Room Home lab for 1h");
    press("This card");
    expect(preview()).toBe("claude-laptop gets full use on riffle for 1h");

    fireEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith({
      askId: "ask-1",
      answer: "approve",
      duration: "1h",
      targetScope: "card",
      opScope: "level",
    });
  });

  it("shows the approved choice again on an approved Ask", () => {
    const choice = { duration: "24h", targetScope: "room", opScope: "level" } as const;
    renderCard(
      makeAsk({ state: { status: "approved", by: "you", byYou: true, choice, wire: { kind: "none" } } }),
    );
    const pressed = screen.getAllByRole("button").filter((b) => b.getAttribute("aria-pressed") === "true");
    expect(pressed.map((b) => b.textContent)).toEqual(["24h", "Whole Room", "Full level"]);
  });

  it("offers Next → beside an answered Ask when another one follows, and not on a pending Ask", () => {
    const onGo = vi.fn();
    const denied = makeAsk({ state: { status: "denied", by: "you", byYou: true } });
    const { unmount } = render(
      <ApprovalCard
        ask={denied}
        position={0}
        total={2}
        now={NOW}
        busy={false}
        onAnswer={() => {}}
        onRevoke={() => {}}
        onGo={onGo}
      />,
    );
    press("Next →");
    expect(onGo).toHaveBeenCalledWith(1);
    unmount();
    renderCard(makeAsk(), { total: 2 });
    expect(screen.queryByRole("button", { name: "Next →" })).toBeNull();
  });

  it("shows the passkey badge on Approve when the approval needs one", () => {
    renderCard(makeAsk({ needsPasskey: true }));
    expect(screen.getByRole("button", { name: /^Approve/ }).textContent).toContain("Passkey");
  });

  it("disables every control on an expired Ask", () => {
    renderCard(makeAsk({ expiresAt: NOW - 1 }));
    expect(screen.getByText("EXPIRED", { selector: ".tag" })).toBeTruthy();
    for (const name of [/^Approve/, "Deny", "1 hour"])
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
  });

  it("names the other approver on an Ask answered elsewhere and offers no revoke", () => {
    renderCard(makeAsk({ state: { status: "denied", by: "dana@example.com", byYou: false } }));
    expect(screen.getByText("DENIED", { selector: ".tag" })).toBeTruthy();
    expect(screen.getByText("Answered by dana@example.com")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Approve/ })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: "Revoke now" })).toBeNull();
  });

  describe("machine picker", () => {
    it("pre-selects the first machine that the viewer may approve and sends the picked one", () => {
      const onAnswer = renderCard(
        makeAsk({
          placeRunsOn: "Docker",
          choices: [place("office", { canApprove: false }), place("studio"), place("nas", { online: false })],
        }),
      );
      const radios = screen.getAllByRole("radio");
      expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
      expect(screen.getByText("needs higher access")).toBeTruthy();

      fireEvent.click(screen.getByRole("radio", { name: /nas/ }));
      fireEvent.click(approveButton());
      expect(onAnswer).toHaveBeenCalledWith({
        askId: "ask-1",
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
        choice: "nas",
      });
    });

    it("moves the pick with the arrow keys", () => {
      renderCard(makeAsk({ placeRunsOn: null, choices: [place("studio"), place("nas")] }));
      fireEvent.keyDown(screen.getByRole("radiogroup", { name: "Machine" }), { key: "ArrowDown" });
      expect(screen.getByRole("radio", { name: /nas/ }).getAttribute("aria-checked")).toBe("true");
    });

    it("blocks Approve on a machine that the viewer may not approve", () => {
      const onAnswer = renderCard(
        makeAsk({ placeRunsOn: null, choices: [place("office", { canApprove: false })] }),
      );
      expect(screen.getByRole("radio", { name: /office/ }).getAttribute("aria-checked")).toBe("true");
      expect(approveButton()).toHaveProperty("disabled", true);
      fireEvent.click(approveButton());
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it("names the sets to add a machine to and blocks Approve when no machine matches", () => {
      renderCard(makeAsk({ placeRunsOn: "Docker and arm64", choices: [] }));
      const note = screen.getByRole("note");
      expect(note.textContent).toContain("Deploy machines");
      expect(note.textContent).toContain("Docker and arm64");
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(approveButton()).toHaveProperty("disabled", true);
    });

    it("picks a machine again when the live choices change under the card", () => {
      const props = { position: 0, total: 1, now: NOW, busy: false, onRevoke: () => {}, onGo: () => {} };
      const onAnswer = vi.fn();
      const ask = makeAsk({ placeRunsOn: "Docker", choices: [] });
      const { rerender } = render(<ApprovalCard ask={ask} onAnswer={onAnswer} {...props} />);
      expect(approveButton()).toHaveProperty("disabled", true);

      // A machine joins the sets: the card picks it with no click.
      rerender(<ApprovalCard ask={{ ...ask, choices: [place("studio")] }} onAnswer={onAnswer} {...props} />);
      expect(screen.getByRole("radio", { name: /studio/ }).getAttribute("aria-checked")).toBe("true");

      // The picked machine leaves a set: the pick moves to one that is still there.
      fireEvent.click(screen.getByRole("radio", { name: /studio/ }));
      rerender(<ApprovalCard ask={{ ...ask, choices: [place("nas")] }} onAnswer={onAnswer} {...props} />);
      fireEvent.click(approveButton());
      expect(onAnswer.mock.calls[0]?.[0]).toMatchObject({ choice: "nas" });
    });

    it("names the picked machine in the Wire preview", () => {
      renderCard(makeAsk({ requested: "1h", placeRunsOn: null, choices: [place("oracle-vps")] }));
      expect(preview()).toBe("claude-laptop gets compose.deploy on riffle and oracle-vps for 1h");
      press("Once");
      expect(preview()).toBe("Approves this call once.");
    });

    it("sends no choice on an Ask that picks no machine", () => {
      const onAnswer = renderCard(makeAsk());
      expect(screen.queryByRole("radiogroup")).toBeNull();
      fireEvent.click(approveButton());
      expect(onAnswer.mock.calls[0]?.[0]).not.toHaveProperty("choice");
    });
  });
});

describe("caller and target links", () => {
  const routeLinks = () =>
    [...document.querySelectorAll(".ask-route .ask-entity-link")].map((each) => each.textContent);
  /** The Inbox nav over a viewer's map that holds `seen`. */
  const inboxNav = (seen: readonly string[] = ["claude-laptop", "riffle", "home-lab"]) => ({
    onOpenMember: vi.fn(),
    onOpenCard: vi.fn(),
    onOpenRoom: vi.fn(),
    hasMember: (id: string) => seen.includes(id),
    hasCard: (id: string) => seen.includes(id),
    hasRoom: (id: string) => seen.includes(id),
  });

  it("keeps plain names on the standalone page, which has no map", () => {
    renderCard(makeAsk());
    expect(routeLinks()).toEqual([]);
    const route = document.querySelector(".ask-route")!;
    expect([...route.querySelectorAll("strong")].map((each) => each.textContent)).toEqual([
      "claude-laptop",
      "riffle",
    ]);
  });

  it("opens the caller in Who and the target card on the map from the Inbox", () => {
    const nav = inboxNav();
    renderCard(makeAsk(), { nav });
    fireEvent.click(screen.getByRole("button", { name: "claude-laptop" }));
    expect(nav.onOpenMember).toHaveBeenCalledWith("claude-laptop");
    fireEvent.click(screen.getByRole("button", { name: "riffle" }));
    expect(nav.onOpenCard).toHaveBeenCalledWith("riffle");
    expect(nav.onOpenRoom).not.toHaveBeenCalled();
  });

  it("focuses a target Room, but never the top Room kitshn", () => {
    const nav = inboxNav(["claude-laptop", "home-lab", KITSHN_ROOM_ID]);
    const { unmount } = render(
      <ApprovalCard
        ask={makeAsk({ card: null })}
        position={0}
        total={1}
        now={NOW}
        busy={false}
        onAnswer={() => {}}
        onRevoke={() => {}}
        onGo={() => {}}
        nav={nav}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Room Home lab" }));
    expect(nav.onOpenRoom).toHaveBeenCalledWith("home-lab");
    unmount();
    renderCard(makeAsk({ card: null, room: { id: KITSHN_ROOM_ID, name: "kitshn" } }), { nav });
    expect(routeLinks()).toEqual(["claude-laptop"]);
  });

  it("keeps plain names for a caller, card or Room that the viewer's map does not hold", () => {
    // The Worker still names a verifier for a caller that this viewer's map leaves out.
    const nav = inboxNav([]);
    const { unmount } = render(
      <ApprovalCard
        ask={makeAsk()}
        position={0}
        total={1}
        now={NOW}
        busy={false}
        onAnswer={() => {}}
        onRevoke={() => {}}
        onGo={() => {}}
        nav={nav}
      />,
    );
    expect(routeLinks()).toEqual([]);
    expect(screen.getByText("claude-laptop").tagName).toBe("STRONG");
    expect(screen.getByText("riffle").tagName).toBe("STRONG");
    unmount();
    renderCard(makeAsk({ card: null }), { nav });
    expect(routeLinks()).toEqual([]);
    expect(screen.getByText("Room Home lab").tagName).toBe("STRONG");
    expect(nav.onOpenMember).not.toHaveBeenCalled();
  });
});
