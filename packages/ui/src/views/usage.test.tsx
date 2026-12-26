import { buildGraph, type CardId } from "@kitshn/core/client";
import { PLAN_ASSUMED, tierOf, type UsageMetric, type UsageSummary } from "@kitshn/core/usage";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { demoUsage } from "../panels/demo-usage.ts";
import { CardUsage } from "../rooms/CardUsage.tsx";
import { demoGraph } from "../rooms/demo.ts";
import { UsageSection } from "./UsageSection.tsx";

const NOW = Date.UTC(2026, 11, 21, 12);
const graph = buildGraph(demoGraph(NOW));

/** The demo usage with these amounts used. */
function usageWith(
  used: Partial<Record<UsageMetric, number | null>>,
  over: Partial<UsageSummary> = {},
): UsageSummary {
  const base = demoUsage(NOW);
  return {
    ...base,
    anomalies: [],
    quotas: base.quotas.map((quota) => {
      const value = Object.hasOwn(used, quota.key) ? used[quota.key]! : 0;
      return {
        ...quota,
        used: value,
        percent: value === null ? null : Math.round((value / quota.limit) * 1000) / 10,
        tier: value === null ? 0 : tierOf(value, quota.limit),
        source: value === null ? "none" : quota.source,
      };
    }),
    ...over,
  };
}

const quotaItem = (name: string) => screen.getByRole("meter", { name }).closest("li")!;

const onPlan = vi.fn(async () => {});

describe("UsageSection", () => {
  it("lets an owner say which plan the account has, and never warns on the paid one", async () => {
    const say = vi.fn(async () => {});
    const { rerender } = render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{}} onPlan={say} />);
    expect(screen.getByText(PLAN_ASSUMED)).toBeTruthy();
    expect(screen.queryByText(/A month like today/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Paid" }));
    expect(say).toHaveBeenCalledExactlyOnceWith("paid");
    await act(async () => {});

    const paid = { plan: "paid" } as const;
    rerender(<UsageSection usage={demoUsage(NOW, paid)} graph={graph} nav={{}} onPlan={say} />);
    expect(screen.getByRole("heading", { name: "Cloudflare paid plan" })).toBeTruthy();
    expect(screen.queryByText(PLAN_ASSUMED)).toBeNull();
    expect(screen.queryByText(/free plan's limit/)).toBeNull();
    expect(quotaItem("Durable Object requests today").className).toBe("usage-quota");
    expect(
      screen.getByText(/^A month like today costs about \$[\d.]+ above the \$5 of the paid plan\.$/),
    ).toBeTruthy();
    expect(screen.getByRole("row", { name: /^SQL rows written/, hidden: true }).textContent).toContain(
      "50,000,000",
    );

    const refused = { ...paid, refusedAt: NOW };
    rerender(<UsageSection usage={demoUsage(NOW, refused)} graph={graph} nav={{}} onPlan={say} />);
    expect(screen.getByRole("alert").textContent).toMatch(/^Cloudflare refused requests/);
    // Somebody who has the paid plan by now says so again.
    fireEvent.click(screen.getByRole("button", { name: "Paid" }));
    expect(say).toHaveBeenLastCalledWith("paid");
    expect(say).toHaveBeenCalledTimes(2);
    await act(async () => {});
  });

  it("shows the sign-in seats only while kitshn counts them", () => {
    const props = { graph, nav: {}, onPlan };
    const { rerender } = render(<UsageSection usage={usageWith({ accessSeats: null })} {...props} />);
    expect(screen.queryByRole("meter", { name: "Sign-in seats" })).toBeNull();
    rerender(<UsageSection usage={usageWith({ accessSeats: 9 })} {...props} />);
    expect(quotaItem("Sign-in seats").textContent).toContain("9");
  });

  it("draws a bar per quota: plain under 80%, yellow from 80%, coral from 90% and at 100%", () => {
    render(
      <UsageSection
        usage={usageWith({
          workerRequests: 41_000,
          doRequests: 82_000,
          sqlRowsWritten: 93_500,
          sqlRowsRead: 5_100_000,
          doGbSeconds: null,
        })}
        graph={graph}
        nav={{}}
        onPlan={onPlan}
      />,
    );
    expect(quotaItem("Worker requests today").className).toBe("usage-quota");
    expect(quotaItem("Durable Object requests today").className).toBe("usage-quota warning");
    expect(quotaItem("SQL rows written today").className).toBe("usage-quota critical");
    expect(quotaItem("SQL rows read today").className).toBe("usage-quota critical");
    const read = screen.getByRole("meter", { name: "SQL rows read today" });
    // Past the limit the bar stays full, and the text says how far past.
    expect(read.getAttribute("aria-valuenow")).toBe("100");
    expect(within(quotaItem("SQL rows read today")).getByText("102%")).toBeTruthy();
    expect(within(quotaItem("Durable Object requests today")).getByText("82,000 / 100,000")).toBeTruthy();
    expect(within(quotaItem("Durable Object duration today")).getByText("not measured")).toBeTruthy();
    expect(within(quotaItem("R2 storage")).getByText("0 B / 10 GB")).toBeTruthy();
  });

  it("says what is known once a daily limit is passed, and nothing for storage or seats", () => {
    const shown = (used: Parameters<typeof usageWith>[0]) => {
      const { unmount } = render(
        <UsageSection usage={usageWith(used)} graph={graph} nav={{}} onPlan={onPlan} />,
      );
      const found = screen.queryByText(
        /^Over the free plan's limit\. On the free plan, .* kitshn still answers now\.$/,
      );
      unmount();
      return found !== null;
    };
    expect(shown({ sqlRowsRead: 5_317_462 })).toBe(true);
    expect(shown({ sqlRowsRead: 4_990_000, r2Bytes: 11_000_000_000, accessSeats: 50 })).toBe(false);
  });

  it("never turns storage coral, since passing the free 10 GB stops nothing", () => {
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{}} onPlan={onPlan} />);
    expect(within(quotaItem("R2 storage")).getByText("97.9%")).toBeTruthy();
    expect(quotaItem("R2 storage").className).toBe("usage-quota warning");
  });

  it("marks each amount that only kitshn counted, and explains the mark once", () => {
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{}} onPlan={onPlan} />);
    expect(within(quotaItem("SQL rows read today")).getByText(/^≥ /)).toBeTruthy();
    expect(within(quotaItem("SQL rows written today")).getByText(/^≥ /)).toBeTruthy();
    expect(within(quotaItem("Worker requests today")).queryByText(/≥/)).toBeNull();
    expect(screen.getAllByText(/Counted by kitshn itself/)).toHaveLength(1);
  });

  it("shows five local causes without opening the detailed lists", () => {
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{}} onPlan={onPlan} />);
    const causes = within(screen.getByRole("region", { name: "Top causes today" }));
    expect(causes.getAllByRole("listitem")).toHaveLength(5);
    expect(causes.getByText("CLI and agents: check environments")).toBeTruthy();
    expect(causes.getByText("about 1,020,000 rows read")).toBeTruthy();
    // Counted one by one, so without the word.
    expect(causes.getByText("610,000 rows read")).toBeTruthy();
    expect(causes.getByText(/^A line with “about” is an estimate\./)).toBeTruthy();
  });

  it("says where the rows of the account went, and what kitshn cannot explain once it matters", () => {
    const { rerender } = render(
      <UsageSection usage={demoUsage(NOW)} graph={graph} nav={{}} onPlan={onPlan} />,
    );
    const spaces = within(screen.getByRole("region", { name: "Rows by Durable Object today" }));
    expect(spaces.getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining("Control plane of kitshn"),
      expect.stringContaining("Data of your Sites"),
      expect.stringContaining("Another Worker: feed · Store"),
    ]);
    expect(screen.getByText(/cannot explain 212,000 rows read\./)).toBeTruthy();
    const usage = { ...demoUsage(NOW), unexplained: { rowsRead: 49_999, rowsWritten: 999 } };
    rerender(<UsageSection usage={usage} graph={graph} nav={{}} onPlan={onPlan} />);
    expect(screen.queryByText(/cannot explain/)).toBeNull();
    const exact = usage.causes.filter((row) => !row.estimated);
    rerender(<UsageSection usage={{ ...usage, causes: exact }} graph={graph} nav={{}} onPlan={onPlan} />);
    expect(screen.queryByText(/is an estimate/)).toBeNull();
    // An older Worker, and a poll without the grouping.
    rerender(
      <UsageSection
        usage={{ ...usage, spaces: null, unexplained: null }}
        graph={graph}
        nav={{}}
        onPlan={onPlan}
      />,
    );
    expect(screen.queryByRole("region", { name: "Rows by Durable Object today" })).toBeNull();
  });

  it("opens the top cards and operations of today, and a card opens on the map", () => {
    const onOpenCard = vi.fn();
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{ onOpenCard }} onPlan={onPlan} />);
    const toggle = screen.getByRole("button", { name: "Top cards & operations today" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "Top cards today" })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const cards = screen.getByRole("region", { name: "Top cards today" });
    const ops = screen.getByRole("region", { name: "Top operations today" });
    expect(within(cards).getByText("38,900 HTTP")).toBeTruthy();
    expect(within(cards).getByText("Unusual")).toBeTruthy();
    expect(within(ops).getByText("activeSite")).toBeTruthy();
    expect(within(ops).getByText("1,020,000 read")).toBeTruthy();
    fireEvent.click(within(cards).getAllByRole("button")[1]!);
    expect(onOpenCard).toHaveBeenCalledWith("riffle");
  });

  it("says what to add when the token cannot read analytics", () => {
    render(
      <UsageSection
        usage={usageWith(
          { doRequests: 100 },
          {
            analytics: {
              status: "missing-permission",
              message:
                "The Cloudflare API token lacks Account Analytics: Read, so kitshn shows only what it counts itself.",
              polledAt: NOW,
              zones: "missing-permission",
            },
          },
        )}
        graph={graph}
        nav={{}}
        onPlan={onPlan}
      />,
    );
    expect(screen.getByText("kitshn count only")).toBeTruthy();
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("Add Account Analytics: Read to it");
    expect(note.textContent).toContain("Add Zone Analytics: Read");
  });
});

describe("CardUsage", () => {
  it("shows the usage of a card with usage today, with its anomaly", async () => {
    const read = vi.fn(async () => demoUsage(NOW));
    render(<CardUsage cardId={"trek-site" as CardId} admin read={read} />);
    const section = await screen.findByRole("region", { name: "Usage today" });
    expect(section.textContent).toContain("38,900 requests");
    expect(section.textContent).toContain("47,750 DO hits");
    expect(section.textContent).toContain("1,210,000 SQL reads");
    expect(within(section).getByText("Runaway")).toBeTruthy();
  });

  it("shows nothing for a card without usage, and reads nothing for a viewer who is no owner", async () => {
    const read = vi.fn(async () => demoUsage(NOW));
    const { container } = render(<CardUsage cardId={"wiki" as CardId} admin read={read} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("");
    const other = vi.fn(async () => demoUsage(NOW));
    render(<CardUsage cardId={"trek-site" as CardId} admin={false} read={other} />);
    expect(other).not.toHaveBeenCalled();
  });
});
