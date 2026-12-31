import { buildGraph, type CardId, type MemberId } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { draftKey, forgetDrafts } from "../lib/drafts.ts";
import { reloadView } from "../lib/reload.ts";
import { CardAbout } from "./CardAbout.tsx";
import { demoGraph } from "./demo.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = buildGraph(demoGraph(NOW));

describe("the name and notes of a card", () => {
  it("renames a card and edits its notes through card.set_data, sending only what changed", async () => {
    const card = graph.cards.get("docs" as CardId)!;
    const run = vi.fn(async () => ({ ok: true as const, data: {} }));
    render(
      <CardAbout
        card={card}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: run as never }}
      />,
    );
    const form = screen.getByRole("form", { name: "Name and notes" });
    const save = within(form).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await userEvent.clear(within(form).getByLabelText("Name"));
    expect(save.disabled).toBe(true);
    await userEvent.type(within(form).getByLabelText("Name"), "Handbook");
    await userEvent.type(within(form).getByLabelText("Notes"), "Team docs");
    await userEvent.click(save);
    expect(run).toHaveBeenCalledWith("card.set_data", {
      cardId: "docs",
      name: "Handbook",
      notes: `${card.notes}Team docs`,
      // So kitshn never writes over what somebody else set since.
      was: { name: card.name, notes: card.notes },
    });
  });

  it("shows no error where kitshn asked for an approval, and one where it refused", async () => {
    const card = graph.cards.get("docs" as CardId)!;
    const answers: object[] = [
      { ok: false, askId: "one", identityRequest: true },
      { ok: false, error: { code: "refused", message: "Not today." } },
    ];
    render(
      <CardAbout
        card={card}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: vi.fn(async () => answers.shift()) as never }}
      />,
    );
    const form = screen.getByRole("form", { name: "Name and notes" });
    await userEvent.type(within(form).getByLabelText("Name"), "!");
    const save = within(form).getByRole("button", { name: "Save" });
    await userEvent.click(save);
    expect(within(form).queryByRole("alert")).toBeNull();
    await userEvent.click(save);
    expect((await within(form).findByRole("alert")).textContent).toBe("Not today.");
  });

  it("follows a change of somebody else until the person types, and holds the page only for a draft", async () => {
    const card = graph.cards.get("docs" as CardId)!;
    const about = (notes: string) => (
      <CardAbout
        card={{ ...card, notes }}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: vi.fn() as never }}
      />
    );
    const view = render(about("Old"));
    view.rerender(about("Theirs"));
    const field = screen.getByLabelText("Notes") as HTMLTextAreaElement;
    expect(field.value).toBe("Theirs");
    expect(reloadView().held).toBe(false);
    await userEvent.type(field, "!");
    view.rerender(about("Theirs again"));
    expect(field.value).toBe("Theirs!");
    expect(reloadView().held).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Keep theirs" }));
    expect(field.value).toBe("Theirs again");
    expect(reloadView().held).toBe(false);
  });

  it("shows what somebody else wrote meanwhile, and writes over it only with Save mine", async () => {
    const card = { ...graph.cards.get("docs" as CardId)!, notes: "Old" };
    const run = vi.fn(async () => ({ ok: true as const, data: {} }));
    const about = (change: object) => (
      <CardAbout
        card={{ ...card, ...change }}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: run as never }}
      />
    );
    const view = render(about({}));
    await userEvent.type(screen.getByLabelText("Notes"), " and mine");
    // Another field of the card is no reason to ask.
    view.rerender(about({ name: "Handbook" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    view.rerender(about({ name: "Handbook", notes: "Theirs" }));
    expect(screen.getByRole("status").textContent).toMatch(/changed the notes meanwhile.*Theirs$/);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save mine" }));
    expect(run).toHaveBeenCalledExactlyOnceWith("card.set_data", {
      cardId: "docs",
      notes: "Old and mine",
      was: { notes: "Theirs" },
    });
  });

  it.each([
    ["after the approval", false],
    ["while it still waits", true],
  ])("takes their own approved change for no change of somebody else, typed on %s", async (_, early) => {
    const card = { ...graph.cards.get("docs" as CardId)!, notes: "Old" };
    const run = vi.fn(async () => ({ ok: false as const, askId: "one", identityRequest: true }));
    const about = (notes: string) => (
      <CardAbout
        card={{ ...card, notes }}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: run as never }}
      />
    );
    const view = render(about("Old"));
    const field = screen.getByLabelText("Notes");
    await userEvent.type(field, " one");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    if (early) await userEvent.type(field, " two");
    view.rerender(about("Old one"));
    if (!early) await userEvent.type(field, " two");
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(run).toHaveBeenLastCalledWith("card.set_data", {
      cardId: "docs",
      notes: "Old one two",
      was: { notes: "Old one" },
    });
    view.rerender(about("Theirs"));
    expect(screen.getByRole("status").textContent).toMatch(/changed the notes meanwhile.*Theirs$/);
  });

  it("keeps what somebody typed when they close the card, until they save or reset it", async () => {
    const card = graph.cards.get("docs" as CardId)!;
    const run = vi.fn(async () => ({ ok: true as const, data: {} }));
    const open = (cardId = "docs", viewer = "you") =>
      render(
        <CardAbout
          card={graph.cards.get(cardId as CardId)!}
          graph={graph}
          viewer={viewer as MemberId}
          now={NOW}
          gateOptions={{ complete: true, pauseMode: "off" }}
          store={{ run: run as never }}
        />,
      );
    const notes = () => (screen.getByLabelText("Notes") as HTMLTextAreaElement).value;
    const first = open();
    await userEvent.type(screen.getByLabelText("Notes"), "Half a thought");
    first.unmount();
    const other = open("riffle");
    expect(notes()).not.toContain("Half a thought");
    other.unmount();
    const again = open();
    expect(notes()).toBe(`${card.notes}Half a thought`);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(run).toHaveBeenCalledOnce();
    again.unmount();
    open();
    expect(notes()).toBe(card.notes);
  });

  it("keeps no draft of somebody else in this tab, and none after a sign-out", () => {
    sessionStorage.setItem(draftKey("you", "docs"), "{}");
    sessionStorage.setItem(draftKey("dana", "docs"), "{}");
    sessionStorage.setItem("other", "stays");
    forgetDrafts("you");
    expect(Object.keys(sessionStorage).toSorted()).toEqual([draftKey("you", "docs"), "other"].toSorted());
    forgetDrafts();
    expect(Object.keys(sessionStorage)).toEqual(["other"]);
  });

  it("shows only the notes to a viewer who may not change the card", () => {
    const card = { ...graph.cards.get("docs" as CardId)!, notes: "Read me" };
    render(
      <CardAbout
        card={card}
        graph={graph}
        viewer={"nobody" as MemberId}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        store={{ run: vi.fn() as never }}
      />,
    );
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.getByText("Read me")).toBeTruthy();
  });
});
