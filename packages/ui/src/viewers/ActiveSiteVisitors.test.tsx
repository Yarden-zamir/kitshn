// The Visitors section of a Site for anyone who signs in.
import {
  KERNEL_SETS,
  noDayLimit,
  buildGraph,
  type CardId,
  type GraphInput,
  type MemberId,
  type WireId,
} from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import { withStrangers } from "../rooms/demo-visitors.ts";
import { ActiveSitePanel } from "./ActiveSitePanel.tsx";

const SITE = "trek-site" as CardId;
afterEach(() => window.history.replaceState(null, "", "/"));

/** trek-site, open to anyone who signs in unless `input` says otherwise. */
function show(input: GraphInput = withStrangers(demoGraph(Date.now()), "some"), viewer = "you") {
  const { sites } = demoRoomsSource({ latencyMs: 0, live: false });
  const calls = {
    visitors: vi.spyOn(sites, "visitors"),
    block: vi.spyOn(sites, "blockVisitor"),
    unblock: vi.spyOn(sites, "unblockVisitor"),
    configure: vi.spyOn(sites, "configure"),
    notice: vi.fn(),
  };
  const graph = buildGraph(input);
  render(
    <ActiveSitePanel
      card={graph.cards.get(SITE)!}
      graph={graph}
      viewer={viewer as MemberId}
      now={Date.now()}
      sites={sites}
      gateOptions={{ complete: true, pauseMode: "off" }}
      onNotice={calls.notice}
    />,
  );
  return calls;
}
const tab = () =>
  within(screen.getByRole("group", { name: "Active Site section" })).queryByRole("button", {
    name: "Visitors",
  });
const items = (name: string) => within(screen.getByRole("list", { name })).getAllByRole("listitem");
const open = async () => {
  await userEvent.click(tab()!);
  await screen.findByRole("list", { name: "Visitors" });
};

describe("the visitors of a Site", () => {
  it("show only to control, and the list only while anyone who signs in gets in", () => {
    const { visitors } = show(demoGraph(Date.now()));
    // A Site that stores something has limits also without them.
    expect(tab()).not.toBeNull();
    document.body.replaceChildren();
    // dana views the Room of the Site.
    show(undefined, "dana");
    expect(tab()).toBeNull();
    // Nobody asked for the list before the section opened: it reads every row of the Site.
    expect(visitors).not.toHaveBeenCalled();
  });

  it("have an ID and a number of rows, and Block and Unblock move one between the lists", async () => {
    const { block, unblock, notice } = show();
    await open();
    expect(items("Visitors").map((item) => item.querySelector(".muted")?.textContent)).toEqual([
      "184 rows · 12 files · 200 changes today",
      "9 rows · 1 file · 3 changes today",
      "0 rows · 1 change today",
    ]);
    expect(items("Blocked visitors")[0]?.textContent).toContain("blocked");
    expect(screen.getByRole("region", { name: "Visitors" }).textContent).toContain(
      "A blocked person can come back with another email address.",
    );

    const busiest = items("Visitors")[0]!.querySelector(".mono")!.textContent;
    await userEvent.click(screen.getByRole("button", { name: `Block ${busiest}` }));
    expect(block).toHaveBeenCalledWith(SITE, busiest);
    const back = await screen.findByRole("button", { name: `Unblock ${busiest}` });
    expect([items("Visitors").length, items("Blocked visitors").length]).toEqual([2, 2]);
    expect(notice).toHaveBeenLastCalledWith("Blocked. The Site is closed for this visitor.");
    await userEvent.click(back);
    expect(unblock).toHaveBeenCalledWith(SITE, busiest);
    await screen.findByRole("button", { name: `Block ${busiest}` });
  });

  it("say when a page of a blocked visitor may still be connected, and keep Block there", async () => {
    window.history.replaceState(null, "", "/?visitors=lost");
    const { notice } = show();
    await open();
    const block = screen.getAllByRole("button", { name: /^Block visitor-/ })[0]!;
    await userEvent.click(block);
    await waitFor(() => expect(notice).toHaveBeenCalledWith(expect.stringContaining("Press Block again")));
    expect(document.contains(block)).toBe(true);
  });

  it("say so when nobody left anything", async () => {
    window.history.replaceState(null, "", "/?visitors=none");
    show();
    await userEvent.click(tab()!);
    expect(await screen.findByText(/No visitor left anything yet/)).toBeTruthy();
  });
});

describe("an entry in Data", () => {
  const data = async (state: string, viewer?: string) => {
    window.history.replaceState(null, "", `/?visitors=${state}`);
    const calls = show(undefined, viewer);
    await userEvent.click(
      within(screen.getByRole("group", { name: "Active Site section" })).getByRole("button", {
        name: "Data",
      }),
    );
    const rows = await screen.findByRole("list", { name: "Rows of guestbook" });
    return { ...calls, rows };
  };
  const words = (rows: HTMLElement) =>
    within(rows)
      .getAllByRole("listitem")
      .map((item) =>
        within(item)
          .getAllByRole("button")
          .map((button) => button.textContent),
      );

  it("offers Block for its author, and Unblock for a blocked one, with the result of Visitors", async () => {
    const { rows, block, unblock, notice } = await data("some");
    // Two of the entries are of Members.
    expect(words(rows)).toEqual([["Delete"], ["Delete"], ["Delete", "Block"], ["Delete", "Unblock"]]);
    const [button] = within(rows).getAllByRole("button", { name: /^Block visitor-/ });
    const id = button!.getAttribute("aria-label")!.slice("Block ".length);
    await userEvent.click(button!);
    expect(block).toHaveBeenCalledWith(SITE, id);
    expect(notice).toHaveBeenLastCalledWith("Blocked. The Site is closed for this visitor.");
    const back = await within(rows).findByRole("button", { name: `Unblock ${id}` });
    await userEvent.click(tab()!);
    expect(await screen.findByRole("button", { name: `Unblock ${id}` })).toBeTruthy();
    expect(back).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: `Unblock ${id}` }));
    expect(unblock).toHaveBeenCalledWith(SITE, id);
  });

  it("keeps Block while the Site did not confirm it", async () => {
    const { rows, notice } = await data("lost");
    const button = within(rows).getByRole("button", { name: /^Block visitor-/ });
    await userEvent.click(button);
    await waitFor(() => expect(notice).toHaveBeenCalledWith(expect.stringContaining("Press Block again")));
    expect(document.contains(button)).toBe(true);
  });

  it("offers neither without control of the Site", async () => {
    // dana views the Room of the Site.
    const { rows } = await data("some", "dana");
    expect(within(rows).getAllByRole("listitem")).toHaveLength(4);
    expect(within(rows).queryAllByRole("button", { name: /lock/ })).toEqual([]);
  });

  it("offers neither when kitshn does not say who is blocked", async () => {
    const { rows } = await data("");
    expect(words(rows)).toEqual([["Delete"], ["Delete"]]);
  });
});

describe("the limits of visitors", () => {
  const field = (name: RegExp) => screen.getByRole<HTMLInputElement>("textbox", { name });
  const limits = async (input?: GraphInput) => {
    const calls = show(input);
    await userEvent.click(tab()!);
    return calls;
  };

  it("show their values while nobody changed them, with the writes of today, on a Site without sign-in too", async () => {
    await limits(demoGraph(Date.now()));
    expect(field(/^One visitor, a minute \(default\)/).value).toBe("30");
    expect(field(/^One visitor, a day \(default\)/).value).toBe("200");
    expect(field(/^All visitors, a day \(default\)/).value).toBe("2000");
    expect(await screen.findByText(/^Today: [\d,]+ of 2,000 writes$/)).toBeTruthy();
    // Only a login has an ID and finds sign-in closed.
    expect(screen.queryByRole("region", { name: "Visitors" })).toBeNull();
    expect(screen.queryByRole("region", { name: "When sign-in is closed" })).toBeNull();
  });

  it("save what changed with the whole config, and an empty field as no limit", async () => {
    const { configure } = await limits();
    const save = screen.getByRole("button", { name: "Save limits" });
    expect(save).toHaveProperty("disabled", true);
    await userEvent.clear(field(/^One visitor, a minute/));
    await userEvent.type(field(/^One visitor, a minute/), "0");
    expect(save).toHaveProperty("disabled", true);
    await userEvent.clear(field(/^One visitor, a minute/));
    await userEvent.type(field(/^One visitor, a minute/), "60");
    await userEvent.clear(field(/^All visitors, a day/));
    expect(screen.getByRole("note").textContent).toBe(noDayLimit.text);
    await userEvent.click(save);
    const [, sent] = configure.mock.calls[0]!;
    expect(sent).toMatchObject({ state: true, visitorLimits: { perMinute: 60, perDay: false } });
    expect(sent.visitorLimits).not.toHaveProperty("perVisitorPerDay");
    expect(
      await screen.findByRole("textbox", { name: /^One visitor, a minute \(default 30\)/ }),
    ).toBeTruthy();
  });
});

describe("the contact for a closed sign-in", () => {
  it("shows what a stranger reads, takes only an address, and goes with the whole config", async () => {
    const { configure } = show();
    await open();
    const region = screen.getByRole("region", { name: "When sign-in is closed" });
    const says = () => region.querySelector(".as-quote")?.textContent;
    const reason = "This Site takes no new people at the moment. If you were here before, try again later.";
    // Nothing is filled in by itself.
    expect(within(region).getByRole("textbox")).toHaveProperty("value", "");
    expect(says()).toBe(reason);
    const save = within(region).getByRole("button", { name: "Save contact" });
    await userEvent.type(within(region).getByRole("textbox"), "call me");
    expect(save).toHaveProperty("disabled", true);
    expect(says()).toBe(reason);
    await userEvent.clear(within(region).getByRole("textbox"));
    await userEvent.type(within(region).getByRole("textbox"), "ask@example.com");
    expect(says()).toBe(`${reason} Contact: ask@example.com`);
    await userEvent.click(save);
    const [, sent] = configure.mock.calls[0]!;
    expect(sent).toMatchObject({ contact: "ask@example.com", state: true });
  });

  it("stays when the owner turns every feature off", async () => {
    const input = withStrangers(demoGraph(Date.now()), "some");
    const cards = input.cards.map((card) =>
      card.id === SITE
        ? {
            ...card,
            capabilities: {
              ...card.capabilities,
              data: { version: 1, config: { state: true, contact: "ask@example.com" }, grantedBy: null },
            },
          }
        : card,
    );
    const { configure } = show({ ...input, cards });
    await userEvent.click(screen.getByRole("button", { name: "Turn off Active Site" }));
    await userEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(configure).toHaveBeenCalledWith(SITE, { contact: "ask@example.com" });
  });
});

it("holds the Wire that the demo adds to the set of anyone who signs in", () => {
  const [wire] = withStrangers(demoGraph(0), "some").wires.slice(-1);
  expect(wire).toMatchObject({ id: "w-trek-signed-in" as WireId, who: KERNEL_SETS.signedIn.id });
});
