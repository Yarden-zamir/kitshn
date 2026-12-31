import { KITSHN_ROOM_ID, line } from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard.tsx";
import { makeAsk, NOW } from "./fixture.ts";
import type { AskView, PlaceChoice, WaitingRun } from "./model.ts";
import { screenOf } from "../test-setup.ts";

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

it("shows public exposure and the proposed grant for a named caller", () => {
  const effect = "Crew gets use on Journal, without an end.";
  const open = "This Wire includes Everyone.";
  const decision = {
    headline: effect,
    lines: [line.change(effect), line.open(open)],
    undo: "history",
    access: "forever",
  } as const;
  renderCard(makeAsk({ op: "wire.set", oneUse: true, decision }));
  expect(screen.queryByRole("group", { name: "Approval counts" })).toBeNull();
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(effect);
  expect(screen.getByRole("region", { name: "Open to the internet" }).textContent).toContain(open);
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
    // The reason is on the first screen too.
    const why = screen.getByRole("blockquote", { name: "Reason of the caller" });
    expect(why.textContent).toBe("Ship it\nApprove: forever");
    expect(why.closest("details")).toBeNull();
  });

  it("omits the note when there is no caller text", () => {
    renderCard(makeAsk({ intent: null }));
    expect(screen.queryByRole("region", { name: "They say" })).toBeNull();
    expect(screen.queryByRole("blockquote", { name: "Reason of the caller" })).toBeNull();
  });

  it("pre-selects the requested duration and upgrades Once to a Wire in the preview", () => {
    renderCard(makeAsk({ requested: "once" }));
    expect(screen.getByRole("button", { name: "Once" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("wire-preview")).toBeNull();
    expect(screen.queryByRole("button", { name: "Whole Room" })).toBeNull();

    press("1 hour");
    expect(preview()).toBe("claude-laptop gets deploy.start on riffle for 1h");
    expect(screen.getByRole("button", { name: /^Approve · 1h/ })).toBeTruthy();
    press("Forever");
    expect(screen.getByRole("button", { name: /^Approve · ∞/ })).toBeTruthy();
  });

  it("offers a page this version or new versions for a day, and no Wire", () => {
    const page = makeAsk({ op: "card.create", card: null, newVersions: true, requested: "once" });
    const onAnswer = renderCard(page);
    const strip = screen.getByRole("group", { name: "Approval counts" });
    expect([...strip.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "This version",
      "New versions for a day",
    ]);
    press("New versions for a day");
    expect(preview()).toContain("can publish new versions of this page for 24 hours");
    expect(screen.queryByRole("button", { name: "Whole Room" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ answer: "approve", duration: "24h" }));
  });

  it("offers builds no Once and no wider access, and says how long the access lasts", () => {
    const onAnswer = renderCard(
      makeAsk({ op: "subscriptions.replace", lasting: true, requested: "forever" }),
    );
    const strip = screen.getByRole("group", { name: "Approval counts" });
    expect([...strip.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "15m",
      "1h",
      "24h",
      "∞",
    ]);
    expect(preview()).toBe("This counts until you withdraw it.");
    expect(screen.queryByRole("button", { name: "Whole Room" })).toBeNull();
    press("24 hours");
    expect(preview()).toContain("ends after 24 hours");
    expect(screen.getByText("Access for 1 day")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ duration: "24h", targetScope: "card", opScope: "op" }),
    );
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
    expect(live.text).toContain("New versions allowed · 1:00:00 left");
    expect(live.revoke).toBe(true);
    expect(shown(true, NOW + 3_600_000)).toEqual({ text: "✓ APPROVEDNew versions ask again", revoke: false });
    expect(shown(false, NOW - 1).revoke).toBe(false);
  });

  it("switches the scope between this card and the whole Room, this op and the full level", () => {
    const onAnswer = renderCard(makeAsk({ requested: "1h" }));
    press("Whole Room");
    expect(preview()).toBe("claude-laptop gets deploy.start on Room Home lab for 1h");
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

  it("shows what an approved Ask gave", () => {
    const choice = { duration: "24h", targetScope: "room", opScope: "level" } as const;
    renderCard(
      makeAsk({ state: { status: "approved", by: "you", byYou: true, choice, wire: { kind: "none" } } }),
    );
    expect(screen.getByRole("status").textContent).toContain(
      "claude-laptop gets full use on Room Home lab for 24h",
    );
  });

  it("offers the next Ask only once this one has a result", () => {
    const go = vi.fn();
    const next = { count: 3, go };
    renderCard(makeAsk(), { next });
    expect(screen.queryByRole("button", { name: "Next (3)" })).toBeNull();
    cleanup();
    renderCard(makeAsk({ state: { status: "denied", by: "you", byYou: true } }), { next });
    press("Next (3)");
    expect(go).toHaveBeenCalledOnce();
  });

  it("shows the passkey badge beside the buttons when the approval needs one", () => {
    renderCard(makeAsk({ needsPasskey: true }));
    expect(screen.getByRole("group", { name: "Your decision" }).textContent).toContain("Passkey");
  });

  it("offers no Approve to a person who cannot give it, says why, and still lets them deny", () => {
    const cannotApprove = "A request of your own needs you, not this app.";
    const onAnswer = renderCard(makeAsk({ needsPasskey: true, cannotApprove }));
    const bar = screen.getByRole("group", { name: "Your decision" });
    expect(bar.textContent).toContain(cannotApprove);
    expect(bar.textContent).not.toContain("Passkey");
    for (const name of [/^Approve/, "1 hour"]) expect(screen.queryByRole("button", { name })).toBeNull();
    press("Deny");
    expect(onAnswer).toHaveBeenCalledWith({ askId: "ask-1", answer: "deny" });
  });

  it("says that an Ask expired where the buttons were", () => {
    renderCard(makeAsk({ expiresAt: NOW - 1 }));
    expect(screen.getByRole("status").textContent).toContain("EXPIRED");
    for (const name of [/^Approve/, "Deny", "1 hour"])
      expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("says that a newer request took the place of this one, and links it for who may read it", () => {
    renderCard(makeAsk({ state: { status: "replaced", newer: "ask/2" as AskView["id"] } }));
    expect(screen.getByRole("status").textContent).toContain("A newer request for this app took its place.");
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the newer request" }).getAttribute("href")).toBe(
      "/ask/ask%2F2",
    );
    cleanup();
    renderCard(makeAsk({ state: { status: "replaced", newer: null } }));
    expect(screen.queryByRole("link", { name: "Open the newer request" })).toBeNull();
  });

  it("says before the tap that the request ended after a change, and leads to the new one or the run", () => {
    const outdated = (state: Partial<Extract<AskView["state"], { status: "outdated" }>>) => {
      cleanup();
      renderCard(makeAsk({ state: { status: "outdated", by: null, newer: null, ...state } }));
      for (const name of [/^Approve/, "Deny", "1 hour"])
        expect(screen.queryByRole("button", { name })).toBeNull();
      return screen.getByRole("status").textContent;
    };
    expect(outdated({})).toBe(
      "ENDEDSomething that this request decides on changed, so nobody can approve it any more.Nothing ran. The caller can send the call again.",
    );
    expect(outdated({ by: "Ana" })).toContain("Ana approved it. Something that it decides on changed before");
    expect(outdated({ byPause: true })).toContain("ENDEDThis request ended with a Pause.");
    expect(outdated({ by: "Ana", byPause: true })).toContain("Ana approved it. It ended with a Pause before");
    const url = "https://github.com/example/shop/actions/runs/1";
    const run = { state: "byHand", why: null, url } as const;
    expect(outdated({ run })).toContain("Start its run on GitHub again. It then makes a new request.");
    expect(screen.getByRole("link", { name: "Open the run on GitHub" }).getAttribute("href")).toBe(url);
    expect(outdated({ run, newer: "ask/2" as AskView["id"] })).toContain("A new request took its place.");
    expect(screen.queryByRole("link", { name: "Open the run on GitHub" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the new request" }).getAttribute("href")).toBe(
      "/ask/ask%2F2",
    );
  });

  it("says what happens with the run that waits, and links it when only a person can start it", () => {
    const url = "https://github.com/example/shop/actions/runs/1";
    const shown = (state: AskView["state"]) => {
      cleanup();
      renderCard(makeAsk({ state }));
      return [
        screen.getByRole("status").textContent,
        screen.queryByRole("link", { name: "Open the run on GitHub" })?.getAttribute("href") ?? null,
      ];
    };
    const approved = (state: WaitingRun["state"], why: string | null = null) =>
      shown({
        status: "approved",
        by: "you",
        byYou: true,
        choice: { duration: "once", targetScope: "card", opScope: "op" },
        wire: { kind: "none" },
        run: { state, why, url },
      });
    expect(approved("started")).toEqual([
      expect.stringContaining("kitshn started the run on GitHub again."),
      null,
    ]);
    expect(approved("waits")).toEqual([expect.stringContaining("as soon as it has ended"), null]);
    const why = "GitHub answered 403: No access.";
    expect(approved("retries", why)).toEqual([expect.stringContaining(`${why} It keeps trying.`), url]);
    expect(approved("failed", why)).toEqual([expect.stringContaining(`${why} Start it there.`), url]);
    expect(approved("byHand")).toEqual([expect.stringContaining("Start the run on GitHub again."), url]);
    const exists = shown({ status: "exists", run: { state: "byHand", why: null, url } });
    expect(exists).toEqual([expect.stringContaining("This app exists already."), url]);
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
  });

  it("names the other approver on an Ask answered elsewhere and offers no revoke", () => {
    renderCard(makeAsk({ state: { status: "denied", by: "dana@example.com", byYou: false } }));
    expect(screen.getByRole("status").textContent).toContain("DENIED");
    expect(screen.getByText("Answered by dana@example.com")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke now" })).toBeNull();
  });

  it("keeps how long the approval counts apart from how long the access lasts", () => {
    // One use of the approval, a Wire that never ends.
    renderCard(
      makeAsk({
        op: "wire.set",
        oneUse: true,
        command: "Give Family use on riffle, until (none) (Wire wire-1)",
        decision: {
          headline: "Family gets use on riffle, without an end.",
          lines: [],
          undo: "history",
          access: "forever",
        },
      }),
    );
    expect(screen.getByText("Access forever")).toBeTruthy();
    // The button says that it counts once.
    expect(screen.queryByText("Approval counts")).toBeNull();
    expect(screen.getByRole("button", { name: /^Approve · / })).toBeTruthy();
    cleanup();
    // An approval that counts for an hour of a call that changes no access: no word on access.
    renderCard(makeAsk({ requested: "1h" }));
    expect(screen.queryByText(/^Access/, { selector: ".pill span" })).toBeNull();
    expect(
      screen.getByRole("group", { name: "Approval counts" }).querySelector('[aria-pressed="true"]')
        ?.textContent,
    ).toBe("1h");
  });

  it("takes no answer for an Ask that changed under the approver", () => {
    const props = { position: 0, total: 1, now: NOW, busy: false, onRevoke: () => {}, onGo: () => {} };
    const onAnswer = vi.fn();
    const ask = makeAsk();
    const { rerender } = render(<ApprovalCard ask={ask} onAnswer={onAnswer} {...props} />);
    rerender(<ApprovalCard ask={{ ...ask, review: "another" }} onAnswer={onAnswer} {...props} />);
    expect(screen.getByRole("status").textContent).toContain("This request changed");
    for (const name of [/^Approve/, "Deny"]) expect(screen.queryByRole("button", { name })).toBeNull();
    // The buttons are gone, so focus is on what replaced them.
    expect(document.activeElement).toBe(screen.getByRole("status"));
  });

  describe("reading", () => {
    const deletes = ["Delete one", "Delete two", "Delete three"];
    const final = (lines: readonly string[] = deletes) =>
      makeAsk({
        decision: { headline: "Clean up", lines: lines.map(line.final), undo: null, access: "none" },
      });
    const note = () => screen.queryByText(/Read (it|them) all to approve/);
    const scroll = (...shown: string[]) => {
      screenOf.shows = (target) => shown.includes(target.textContent);
      act(() => screenOf.scroll());
    };

    it("holds Approve, not Deny, until each line that cannot be undone was on screen", async () => {
      screenOf.shows = (target) => target.textContent === "Delete one";
      const onAnswer = renderCard(final());
      await waitFor(() => expect(note()?.textContent).toMatch(/^2 lines that you cannot take back/));
      expect(approveButton()).toHaveProperty("disabled", true);
      expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false);
      // A jump to the end skips the line in the middle, so it does not count as read.
      scroll("Delete three");
      expect(note()).toBeTruthy();
      fireEvent.click(approveButton());
      expect(onAnswer).not.toHaveBeenCalled();
      const into = vi.fn();
      Element.prototype.scrollIntoView = function (this: Element) {
        into(this.textContent);
      };
      press("Read on");
      expect(into).toHaveBeenCalledExactlyOnceWith("Delete two");
      scroll("Delete two");
      // The lower edge of the box is still hidden, so it seems to go on. It names no line that was read already.
      expect(note()!.textContent).toBe("This does not fit here. Read it all to approve.");
      scroll("");
      expect(note()).toBeNull();
      // Approve takes the place of nothing, but it rests as any new button does.
      expect(approveButton()).toHaveProperty("disabled", true);
      await waitFor(() => expect(approveButton()).toHaveProperty("disabled", false));
    });

    it("does not count what a hidden tab holds, and never says that it fits before it knows", async () => {
      screenOf.shows = () => false;
      renderCard(final());
      expect(note()).toBeNull();
      expect(approveButton()).toHaveProperty("disabled", true);
      await waitFor(() => expect(note()).toBeTruthy());
    });

    it("splits a long command, so its first words are not all of it", async () => {
      screenOf.shows = (target) => target.textContent!.includes("start");
      const command = "start " + "x".repeat(300) + "\n\nrm -rf /srv";
      renderCard(makeAsk({ op: "exec.run", command }));
      await waitFor(() => expect(note()).toBeTruthy());
      expect(screen.getByRole("region", { name: "The command" }).querySelector("pre")?.textContent).toBe(
        command,
      );
      expect(approveButton()).toHaveProperty("disabled", true);
    });

    it("holds Approve until the inputs that decide were read, and keeps the others in Details", async () => {
      const command = `Command: node ${"x".repeat(200)} --end`;
      screenOf.shows = (target) => !target.textContent!.includes("--end");
      const lines = [line.decides(command), line.detail("Starts again: always")];
      renderCard(makeAsk({ decision: { headline: "Start the app", lines, undo: "call", access: "none" } }));
      await waitFor(() => expect(note()).toBeTruthy());
      expect(approveButton()).toHaveProperty("disabled", true);
      const block = screen.getByRole("region", { name: "What it asks for" });
      expect(block.textContent).toContain(command);
      expect(block.closest("details")).toBeNull();
      const other = screen.getAllByText("Starts again: always");
      expect(other.map((each) => each.closest("details") !== null)).toEqual([true]);
      screenOf.shows = () => true;
      act(() => screenOf.scroll());
      await waitFor(() => expect(approveButton()).toHaveProperty("disabled", false));
    });

    it("makes a link of the comparison that kitshn wrote, and of no address in a command", () => {
      const url = `https://github.com/acme/shop/compare/${"a".repeat(40)}...${"b".repeat(40)}`;
      const says = `The code or its files change. The runs were started for these commits: ${url}`;
      const decision = { headline: null, undo: "call", access: "none" } as const;
      const lines = [line.decides(says), line.decides(`Command: open ${url}`)];
      renderCard(makeAsk({ decision: { ...decision, lines } }));
      const block = screen.getByRole("region", { name: "What it asks for" });
      const links = [...block.querySelectorAll("a")];
      expect(links.map((each) => [each.textContent, each.href, each.rel])).toEqual([
        ["Compare on GitHub", url, "noreferrer"],
      ]);
      cleanup();
      renderCard(makeAsk({ op: "exec.run", command: says }));
      expect(screen.getByRole("region", { name: "The command" }).querySelector("a")).toBeNull();
    });

    it("starts again after another look, and reads new lines of the same request", async () => {
      const props = { position: 0, total: 1, now: NOW, busy: false, onRevoke: () => {}, onGo: () => {} };
      const { rerender } = render(<ApprovalCard ask={final()} onAnswer={vi.fn()} {...props} />);
      await waitFor(() => expect(approveButton()).toHaveProperty("disabled", false));
      screenOf.shows = () => false;
      rerender(<ApprovalCard ask={final([...deletes, "Delete four"])} onAnswer={vi.fn()} {...props} />);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Look again" }).closest("fieldset")?.disabled).toBe(false),
      );
      press("Look again");
      await waitFor(() => expect(note()).toBeTruthy());
      scroll("Delete four");
      expect(approveButton()).toHaveProperty("disabled", true);
      expect(note()).toBeTruthy();
    });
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
      const note = screen.getByText(/No machine matches yet/);
      // Details open on what stops the approval.
      expect(note.closest("details")?.open).toBe(true);
      expect(note.textContent).toContain("Deploy machines");
      expect(note.textContent).toContain("Docker and arm64");
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(approveButton()).toHaveProperty("disabled", true);
      cleanup();
      renderCard(makeAsk({ placeRunsOn: "Docker", choices: [], site: true }));
      expect(screen.getByText(/No machine matches yet/).textContent).toContain(
        "needs a Mac or Linux machine",
      );
    });

    const lookAgain = async () => {
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Look again" }).closest("fieldset")?.disabled).toBe(false),
      );
      press("Look again");
    };

    it("picks a machine again when the live choices change, and asks for another look first", async () => {
      const props = { position: 0, total: 1, now: NOW, busy: false, onRevoke: () => {}, onGo: () => {} };
      const onAnswer = vi.fn();
      const ask = makeAsk({ placeRunsOn: "Docker", choices: [] });
      const { rerender } = render(<ApprovalCard ask={ask} onAnswer={onAnswer} {...props} />);
      expect(approveButton()).toHaveProperty("disabled", true);

      // A machine joins the sets: Approve never turns on under a finger.
      rerender(<ApprovalCard ask={{ ...ask, choices: [place("studio")] }} onAnswer={onAnswer} {...props} />);
      expect(screen.getByRole("status").textContent).toContain("This request changed");
      await lookAgain();
      expect(screen.getByRole("radio", { name: /studio/ }).getAttribute("aria-checked")).toBe("true");
      await waitFor(() => expect(approveButton()).toHaveProperty("disabled", false));

      // The picked machine leaves a set: the pick moves to one that is still there.
      fireEvent.click(screen.getByRole("radio", { name: /studio/ }));
      rerender(<ApprovalCard ask={{ ...ask, choices: [place("nas")] }} onAnswer={onAnswer} {...props} />);
      expect(screen.getByRole("status").textContent).toContain("This request changed");
      expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
      await lookAgain();
      expect(approveButton()).toHaveProperty("disabled", true);
      await waitFor(() => expect(approveButton()).toHaveProperty("disabled", false));
      fireEvent.click(approveButton());
      expect(onAnswer.mock.calls[0]?.[0]).toMatchObject({ choice: "nas" });
    });

    it("names the picked machine in the Wire preview", () => {
      renderCard(makeAsk({ requested: "1h", placeRunsOn: null, choices: [place("oracle-vps")] }));
      expect(preview()).toBe("claude-laptop gets deploy.start on riffle and oracle-vps for 1h");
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
    [...document.querySelectorAll(".decision .ask-entity-link")].map((each) => each.textContent);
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
    expect(screen.getAllByText("claude-laptop").length).toBeGreaterThan(0);
    expect(screen.getByText("riffle", { selector: ".pill span" })).toBeTruthy();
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
    expect(screen.queryByRole("button", { name: "claude-laptop" })).toBeNull();
    expect(screen.queryByRole("button", { name: "riffle" })).toBeNull();
    unmount();
    renderCard(makeAsk({ card: null }), { nav });
    expect(routeLinks()).toEqual([]);
    expect(nav.onOpenMember).not.toHaveBeenCalled();
  });
});

describe("a request of a connected app", () => {
  const app = { host: "assistant.example.com", by: "Dana", you: false, ends: true };
  const caller = {
    id: "app-member" as AskView["caller"]["id"],
    name: "Notes assistant",
    verifier: "oauth",
  } as const;
  const denied = { status: "denied", by: "you", byYou: true } as const;

  it("says where the app is, who connected it, and that the words are its own", () => {
    renderCard(makeAsk({ caller, app, intent: "Dana asked for it" }));
    expect(screen.getByText(/^App on/).textContent).toBe("App on assistant.example.com · connected by Dana");
    expect(screen.getByRole("blockquote", { name: "Reason of the caller" }).textContent).toContain(
      "Notes assistant wrote:",
    );
    cleanup();
    renderCard(makeAsk({ caller, app: { host: null, by: null, you: true, ends: true } }));
    expect(screen.getByText(/^App on/).textContent).toBe("App on this computer · connected by you");
    cleanup();
    renderCard(makeAsk({ intent: "Ship it" }));
    expect(screen.queryByText(/^App on/)).toBeNull();
    expect(screen.queryByText(/wrote:/)).toBeNull();
  });

  it("offers after a no to disconnect it, asks once more, and says what stays", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: {} })));
    vi.stubGlobal("fetch", fetch);
    renderCard(makeAsk({ caller, app, state: denied }));
    press("Disconnect it");
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText(/Shares that were approved for others stay/)).toBeTruthy();
    press("Yes, disconnect");
    expect(await screen.findByText("Notes assistant is disconnected.")).toBeTruthy();
    const [url, { body }] = fetch.mock.calls[0] as unknown as [string, { body: string }];
    expect([url, JSON.parse(body)]).toEqual([
      expect.stringContaining("/op/oauth.disconnect"),
      { memberId: "app-member" },
    ]);
    vi.unstubAllGlobals();
  });

  it("offers it to nobody who may not, and to nobody before the no", () => {
    renderCard(makeAsk({ caller, app: { ...app, ends: false }, state: denied }));
    renderCard(makeAsk({ caller, app }));
    expect(screen.queryByRole("button", { name: "Disconnect it" })).toBeNull();
  });
});

describe("a share with people", () => {
  const typed = "dana@examp1e.com";
  const headline = `${typed} can view Journal.`;
  const share = (people: NonNullable<AskView["share"]>["people"]) =>
    makeAsk({
      op: "wire.share",
      level: "control",
      oneUse: true,
      card: { id: "journal" as never, name: "Journal" },
      share: { level: "view", endsAt: Date.UTC(2026, 11, 4, 22, 59), timeZone: "Europe/Berlin", people },
      decision: {
        headline,
        lines: [
          line.change(headline),
          line.change("Check the address: dana@example.com already exists, this is dana@examp1e.com."),
        ],
        undo: "history",
        access: { until: Date.UTC(2026, 11, 4, 22, 59) },
      },
    });
  const newGuest = {
    address: typed,
    name: null,
    state: "new-guest",
    notes: [{ kind: "lookalike", address: "dana@example.com" }],
  } as const;

  it("shows the whole address with its domain in bold, who typed it, and what may be wrong", async () => {
    renderCard(share([newGuest]));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Share Journal with a new guest");
    const who = screen.getByRole("region", { name: "Who gets access" });
    expect(who.querySelector(".email-address")?.textContent).toBe(typed);
    expect(who.querySelector(".email-address strong")?.textContent).toBe("examp1e.com");
    // The call needs control. Nobody may read that as what the guest gets.
    const pills = document.querySelector(".decision-pills")?.textContent;
    expect(pills).toContain("Can view");
    expect(pills).not.toContain("control");
    expect(who.textContent).toContain("New guest");
    expect(who.textContent).toContain("Typed by claude-laptop");
    // Both addresses whole, below each other and in one typeface, so that one letter stands out.
    const check = screen.getByRole("region", { name: "Check the address" });
    expect([...check.querySelectorAll(".address-check > *")].map((each) => each.textContent)).toEqual([
      "Already on this kitshn",
      "dana@example.com",
      "This request",
      typed,
    ]);
    expect(check.querySelectorAll(".address-check .email-address")).toHaveLength(2);
    // Short in the pill, exact in the details.
    expect(pills).toMatch(/Until .*4/);
    expect(screen.getByRole("region", { name: "Access ends", hidden: true }).textContent).toMatch(
      /2026-12-04 22:59 UTC/,
    );
    // The conditions stay, the warning does not come twice, and this approval has no longer window to pick.
    const changes = screen.getAllByRole("list", { name: "What changes" })[0]!.textContent;
    expect(changes).toContain(headline);
    expect(changes).not.toContain("Check the address");
    expect(screen.queryByRole("group", { name: "Approval counts" })).toBeNull();
    await waitFor(() => expect(approveButton()).toHaveProperty("disabled", false));
  });

  it("holds Approve until each address was on screen", async () => {
    screenOf.shows = (target) => !target.textContent!.includes("sam@example.com");
    renderCard(share([newGuest, { address: "sam@example.com", name: "Sam", state: "member", notes: [] }]));
    await waitFor(() => expect(screen.getByText(/Read it all to approve/)).toBeTruthy());
    expect(approveButton()).toHaveProperty("disabled", true);
    const who = screen.getByRole("region", { name: "Who gets access" });
    // A name never stands in for the address.
    expect(within(who).getAllByRole("listitem")[1]!.textContent).toBe("sam@example.comSam");
  });

  it("shows two that carry one label as two, and holds Approve until each was on screen", async () => {
    const name = "dana@example.com";
    const named = { address: null, name, state: "member", notes: [] } as const;
    screenOf.shows = (target) => !target.textContent!.includes("lready in kitshn");
    renderCard(share([{ ...newGuest, address: name, notes: [] }, named, named]));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Share Journal with 3 people");
    const who = screen.getByRole("region", { name: "Who gets access" });
    expect(
      within(who)
        .getAllByRole("listitem")
        .map((each) => each.textContent),
    ).toEqual([
      `${name}New guestTyped by claude-laptop`,
      `${name}Already in kitshn`,
      `${name}Already in kitshn`,
    ]);
    await waitFor(() => expect(screen.getByText(/Read it all to approve/)).toBeTruthy());
    expect(approveButton()).toHaveProperty("disabled", true);
  });

  it("shows an address in the other warnings in the same typeface", () => {
    const address = "dánа@example.com";
    renderCard(
      share([
        {
          ...newGuest,
          address,
          notes: [{ kind: "unusual-letters" }, { kind: "new-domain", domain: "example.com" }],
        },
      ]),
    );
    const check = screen.getByRole("region", { name: "Check the address" });
    expect(check.textContent).toContain(`${address} has letters that can look like others.`);
    expect(check.textContent).toContain("Nobody from example.com is on this kitshn yet.");
    expect([...check.querySelectorAll(".email-address")].map((each) => each.textContent)).toEqual([
      address,
      "example.com",
    ]);
  });

  it("starts the domain on a line of its own before it breaks it", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(new URL("../styles/primitives.css", import.meta.url), "utf8");
    document.head.append(style);
    try {
      renderCard(share([newGuest]));
      const domain = getComputedStyle(document.querySelector(".email-address strong")!);
      expect([domain.display, domain.maxWidth]).toEqual(["inline-block", "100%"]);
    } finally {
      style.remove();
    }
  });

  it("says only what the call says to an approver who may not see who is on the map", () => {
    renderCard(share(null));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(headline);
    expect(screen.queryByRole("region", { name: "Who gets access" })).toBeNull();
  });
});

it.each([
  [5, 5, false],
  [6, 5, true],
])("of %i changes the first screen shows %i, in their order", (count, open, folds) => {
  const says = Array.from({ length: count }, (_, n) => `Group ${n} can now see Journal`);
  renderCard(
    makeAsk({
      decision: {
        headline: "Move Journal",
        lines: says.map(line.change),
        undo: "history",
        access: "forever",
      },
    }),
  );
  const shown = within(screen.getAllByRole("list", { name: "What changes" })[0]!).getAllByRole("listitem");
  expect(shown.map((each) => each.textContent)).toEqual([
    ...says.slice(0, open),
    ...(folds ? ["1 more in Details"] : []),
  ]);
});
