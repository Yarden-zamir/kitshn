// The Events section of a card: the subscriptions about it or its Room, the deliveries of its events with their
// state, and Replay (the subscriber only), Cancel and Delete through the event ops.
import { DELIVERY_STATES, OPEN_DELIVERY_STATES } from "@kitshn/core";
import { buildGraph, type CardId, type DeliveryView, type MemberId } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CardEvents } from "./CardEvents.tsx";
import { demoGraph } from "./demo.ts";
import { demoEvents } from "./demo-events.ts";
import { DELIVERY_BADGE, attemptsText, canCancel, cardEvents, type EventsSource } from "./events.ts";

const NOW = Date.UTC(2026, 11, 10, 12);
const graph = buildGraph(demoGraph(NOW));
const card = (id: string) => graph.cards.get(id as CardId)!;
const noWait = () => Promise.resolve();

function setup(cardId: string, source: EventsSource = demoEvents(noWait, NOW), looks = false) {
  const spied = {
    list: vi.fn(source.list),
    deleteSubscription: vi.fn(source.deleteSubscription),
    endSubscription: vi.fn(source.endSubscription),
    askAgain: vi.fn(source.askAgain),
    replay: vi.fn(source.replay),
    cancel: vi.fn(source.cancel),
  };
  render(
    <CardEvents
      card={card(cardId)}
      graph={graph}
      viewer={"you" as MemberId}
      now={Date.now()}
      source={spied}
      refreshKey=""
      looks={looks}
    />,
  );
  return spied;
}

const deliveryRows = async () =>
  within(await screen.findByRole("list", { name: "Deliveries" })).getAllByRole("listitem");

describe("the events of a card", () => {
  it("asks for the events of the card only while a look is open", async () => {
    for (const looks of [false, true]) {
      const { list } = setup("riffle-gh", undefined, looks);
      await waitFor(() => expect(list).toHaveBeenCalled());
      expect(list.mock.calls[0]![1]).toBe(looks ? "riffle-gh" : undefined);
    }
  });

  it("names a badge for every delivery state, and cancels exactly the open ones", () => {
    expect(Object.keys(DELIVERY_BADGE).toSorted()).toEqual([...DELIVERY_STATES].toSorted());
    for (const state of DELIVERY_STATES)
      expect(canCancel({ state } as DeliveryView)).toBe(OPEN_DELIVERY_STATES.includes(state));
    expect(attemptsText({ attempt: 0, snoozes: 0 } as DeliveryView)).toBeNull();
    expect(attemptsText({ attempt: 6, snoozes: 2 } as DeliveryView)).toBe("4 attempts · 2 snoozes");
  });

  it("ends one that rests on approvals, and asks again for one that stopped", async () => {
    const data = await demoEvents(noWait, NOW).list();
    const [first, second, theirs] = data.subscriptions as [never, never, never] as any[];
    const by = ["dana" as MemberId];
    const ended = { at: NOW, why: "end" as const, by: "dana" };
    const source = {
      ...demoEvents(noWait, NOW),
      list: async () => ({
        subscriptions: [
          { ...first, approval: { request: "r1", at: NOW, by, people: 2, ended: null } },
          { ...second, approval: { request: "r2", at: NOW, by, people: 1, ended, dropped: 3 } },
          { ...theirs, approval: { request: "r3", at: NOW, by, people: 1, ended } },
        ],
        deliveries: [],
      }),
    };
    const spied = setup("riffle-gh", source);
    const list = await screen.findByRole("list", { name: "Subscriptions" });
    const [runs, stopped, other] = within(list).getAllByRole("listitem") as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(runs.textContent).toMatch(/Runs by itself, approved by 2 people/);
    expect(within(runs).queryByRole("button", { name: "Delete" })).toBeNull();
    await userEvent.click(within(runs).getByRole("button", { name: "End" }));
    expect(spied.endSubscription).toHaveBeenCalledWith("sub-ci");
    expect(stopped.textContent).toContain("Stopped");
    expect(stopped.textContent).toContain("3 events that waited were dropped.");
    expect(within(stopped).getByRole("button", { name: "Delete" })).toBeTruthy();
    await userEvent.click(within(stopped).getByRole("button", { name: "Ask again" }));
    expect(spied.askAgain).toHaveBeenCalledWith(expect.objectContaining({ id: "sub-pr" }));
    expect(within(other).queryByRole("button", { name: "Ask again" })).toBeNull();
  });

  it("keeps the subscriptions about the card or its Room, with only the events of this card", async () => {
    const data = await demoEvents(noWait, NOW).list();
    const room = {
      ...data.subscriptions[0]!,
      id: "sub-room",
      spec: { ...data.subscriptions[0]!.spec, where: { subject: { room: card("riffle-gh").roomId } } },
    };
    const shown = cardEvents(graph, card("riffle-gh"), {
      subscriptions: [...data.subscriptions, room],
      deliveries: [
        ...data.deliveries,
        {
          ...data.deliveries[0]!,
          id: "other",
          subscriptionId: "sub-room",
          event: { ...data.deliveries[0]!.event, subject: "docs" as CardId },
        },
      ],
    });
    expect(shown.subscriptions.map((each) => each.id)).toEqual([
      "sub-ci",
      "sub-pr",
      "sub-check",
      "sub-mac",
      "sub-room",
    ]);
    expect(shown.deliveries.some((each) => each.id === "other")).toBe(false);
    expect(shown.deliveries.map((each) => each.createdAt)).toEqual(
      shown.deliveries.map((each) => each.createdAt).toSorted((a, b) => b - a),
    );
  });

  it("shows each subscription with its handler, fallback and subscriber, and each delivery with its state", async () => {
    setup("riffle-gh");
    const subscriptions = within(await screen.findByRole("list", { name: "Subscriptions" })).getAllByRole(
      "listitem",
    );
    expect(subscriptions.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Subscription to github.pushed",
      "Subscription to github.pr_synced",
      "Subscription to github.pr_synced",
      "Subscription to github.tagged",
    ]);
    expect(subscriptions[3]!.textContent).toContain(
      "Into the release: release/*.dmg, release/latest-mac.yml",
    );
    expect(subscriptions[0]!.textContent).toContain("bun run build");
    expect(subscriptions[0]!.textContent).toContain("Without a machine: build.yml on GitHub Actions");
    expect(subscriptions[0]!.textContent).toContain("on Docker · by you");
    expect(subscriptions[1]!.textContent).toContain("bun install && bun test");
    expect(subscriptions[2]!.textContent).toContain("op github.set_check_run");
    expect(subscriptions[2]!.textContent).toContain("on kitshn · by dana");
    const rows = await deliveryRows();
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "github.pushed running",
      "github.tagged succeeded",
      "github.pr_synced pending",
      "github.pr_synced running",
      "github.pr_synced succeeded",
      "github.pushed failed",
      "github.pushed succeeded",
      "github.pr_synced canceled",
      "github.pushed dropped",
    ]);
    expect(rows[1]!.textContent).toContain("Riffle-1.4.0-arm64.dmg (");
    expect(within(rows[1]!).getByRole("link").getAttribute("href")).toBe(
      "https://github.com/example/riffle/releases/tag/v1.4.0",
    );
    // The words of the check on the commit, and no machine of ours.
    expect(rows[3]!.textContent).toContain("Runs on GitHub Actions");
    // Why no machine of ours built it.
    expect(rows[3]!.textContent).toContain("studio gave it back: on battery.");
    expect(rows[3]!.textContent).not.toContain("Cloudflare edge");
    expect(within(rows[3]!).getByRole("link").getAttribute("href")).toContain("/actions/runs/1862");
    expect(rows[5]!.textContent).toContain("Failed with exit code 2");
  });

  it("shows each uploaded file with the state of its run, and why one waits", async () => {
    setup("trek-site");
    const rows = await deliveryRows();
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "site.submitted pending",
      "site.uploaded pending",
      "site.uploaded running",
      "site.uploaded succeeded",
      "site.uploaded dropped",
    ]);
    expect(rows[1]!.textContent).toContain("Summit_at_dawn.jpg · 4.8 MB");
    expect(rows[1]!.textContent).toContain("Update kitshn there.");
    expect(rows[2]!.textContent).toContain("Route_day_3.pdf");
    expect(rows[4]!.textContent).toContain("The upload was deleted before the handler started.");
    expect(rows[0]!.textContent).toContain("every machine is offline");
    // The name is text of a visitor. Its direction marks must not reach the rest of the row.
    expect(within(rows[2]!).getByText("Route_day_3.pdf").tagName).toBe("BDI");
  });

  it("replays a delivery that ended for its subscriber only, and cancels an open one", async () => {
    const source = setup("riffle-gh");
    const rows = await deliveryRows();
    // Running and pending cancel, and a build that ended runs again, also one that passed.
    expect(within(rows[0]!).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(within(rows[0]!).queryByRole("button", { name: "Run again" })).toBeNull();
    // The op of dana passed.
    expect(within(rows[4]!).queryByRole("button")).toBeNull();
    expect(within(rows[6]!).getByRole("button", { name: "Run again" })).toBeTruthy();
    await userEvent.click(within(rows[5]!).getByRole("button", { name: "Run again" }));
    expect(source.replay).toHaveBeenCalledWith("dl-6");
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "The delivery runs again.");
    // A new run comes, and the old one keeps its end.
    const replayed = await deliveryRows();
    expect([0, 6].map((at) => replayed[at]!.getAttribute("aria-label"))).toEqual([
      "github.pushed pending",
      "github.pushed failed",
    ]);
    await userEvent.click(within(replayed[1]!).getByRole("button", { name: "Cancel" }));
    expect(source.cancel).toHaveBeenCalledWith("dl-1");
    expect((await deliveryRows())[1]!.getAttribute("aria-label")).toBe("github.pushed canceled");
  });

  it("offers no Replay of a delivery of someone else's subscription", async () => {
    setup("riffle");
    const rows = await deliveryRows();
    const deadOfYours = rows.find((row) => row.getAttribute("aria-label") === "service.crashed dead")!;
    expect(within(deadOfYours).getByRole("button", { name: "Replay" })).toBeTruthy();
    expect(deadOfYours.textContent).toContain("depth 4");
    const danas = rows.find((row) => row.getAttribute("aria-label") === "job.ended succeeded")!;
    expect(within(danas).queryByRole("button")).toBeNull();
  });

  it("deletes a subscription and its deliveries after a confirm, and says why when kitshn refuses", async () => {
    const source = setup("riffle-gh");
    const subscriptions = within(await screen.findByRole("list", { name: "Subscriptions" })).getAllByRole(
      "listitem",
    );
    await userEvent.click(within(subscriptions[0]!).getByRole("button", { name: "Delete" }));
    const confirm = screen.getByRole("dialog", { name: "Delete the subscription to github.pushed?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(source.deleteSubscription).not.toHaveBeenCalled();
    await userEvent.click(within(subscriptions[0]!).getByRole("button", { name: "Delete" }));
    await userEvent.click(
      within(screen.getByRole("dialog", { name: "Delete the subscription to github.pushed?" })).getByRole(
        "button",
        { name: "Delete subscription" },
      ),
    );
    expect(source.deleteSubscription).toHaveBeenCalledWith("sub-ci");
    expect(await screen.findByText("Deleted the subscription to github.pushed.")).toBeTruthy();
    expect(
      (await deliveryRows()).every((row) => !row.getAttribute("aria-label")?.startsWith("github.pushed")),
    ).toBe(true);
    source.replay.mockResolvedValueOnce({
      ok: false,
      error: { code: "refused", message: "Only its subscriber replays." },
    });
    const failed = (await deliveryRows()).find((row) =>
      within(row).queryByRole("button", { name: "Run again" }),
    );
    await userEvent.click(within(failed!).getByRole("button", { name: "Run again" }));
    expect(await screen.findByText("Only its subscriber replays.")).toBeTruthy();
  });

  it("says so when the last subscription goes, instead of vanishing", async () => {
    setup("riffle-gh");
    let rows = within(await screen.findByRole("list", { name: "Subscriptions" })).getAllByRole("listitem");
    while (rows.length > 0) {
      const count = rows.length;
      await userEvent.click(within(rows[0]!).getByRole("button", { name: "Delete" }));
      await userEvent.click(screen.getByRole("button", { name: "Delete subscription" }));
      if (count === 1) break;
      await waitFor(() =>
        expect(
          within(screen.getByRole("list", { name: "Subscriptions" })).getAllByRole("listitem"),
        ).toHaveLength(count - 1),
      );
      rows = within(screen.getByRole("list", { name: "Subscriptions" })).getAllByRole("listitem");
    }
    expect(await screen.findByText(/^Last subscription deleted\./)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Subscriptions" })).toBeNull();
  });

  it("refuses a replay while kitshn is paused, as the Worker does", async () => {
    const source = demoEvents(noWait, NOW, () => true);
    const { deliveries } = await source.list();
    const failed = deliveries.find((each) => each.state === "failed" || each.state === "dead");
    if (!failed) throw new Error("the demo has no failed delivery");
    const result = await source.replay(failed.id);
    expect(result.ok).toBe(false);
    expect(!result.ok && "error" in result && result.error.code).toBe("paused");
  });

  it("shows nothing for a card that no subscription is about, and says why when the list fails", async () => {
    const { container } = render(
      <CardEvents
        card={card("jellyfin")}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        source={demoEvents(noWait, NOW)}
        refreshKey=""
      />,
    );
    await Promise.resolve();
    expect(container.textContent).toBe("");
    const failing: EventsSource = {
      ...demoEvents(noWait, NOW),
      list: () => Promise.reject(new Error("offline")),
    };
    render(
      <CardEvents
        card={card("riffle")}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        source={failing}
        refreshKey=""
      />,
    );
    expect(await screen.findByText("Events are hidden: offline")).toBeTruthy();
  });
});
