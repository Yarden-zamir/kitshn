import { buildGraph, type CardId } from "@kitshn/core/client";
import { tierOf, type UsageMetric, type UsageSummary } from "@kitshn/core/usage";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { demoUsage } from "../panels/demo-usage.ts";
import { CardUsage } from "../rooms/CardUsage.tsx";
import { demoGraph } from "../rooms/demo.ts";
import { healthIssues, type HealthInput } from "./health.ts";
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

describe("UsageSection", () => {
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
    expect(within(quotaItem("R2 storage")).getByText("0.00 GB / 10.00 GB")).toBeTruthy();
  });

  it("marks each amount that only kitshn counted, and explains the mark once", () => {
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{}} />);
    expect(within(quotaItem("SQL rows read today")).getByText(/^≥ /)).toBeTruthy();
    expect(within(quotaItem("SQL rows written today")).getByText(/^≥ /)).toBeTruthy();
    expect(within(quotaItem("Worker requests today")).queryByText(/≥/)).toBeNull();
    expect(screen.getAllByText(/Counted by kitshn itself/)).toHaveLength(1);
  });

  it("shows five local causes without opening the detailed lists", () => {
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{}} />);
    const causes = within(screen.getByRole("region", { name: "Top causes today" }));
    expect(causes.getAllByRole("listitem")).toHaveLength(5);
    expect(causes.getByText("CLI and agents: check environments")).toBeTruthy();
    expect(causes.getByText("1,020,000 rows read")).toBeTruthy();
  });

  it("names the culprit of each anomaly, and opens its card", () => {
    const onOpenCard = vi.fn();
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{ onOpenCard }} />);
    const anomalies = screen.getByRole("list", { name: "Unusual usage" });
    expect(within(anomalies).getByText("Runaway")).toBeTruthy();
    expect(within(anomalies).getByText(/52% of today's durable object requests/)).toBeTruthy();
    fireEvent.click(within(anomalies).getByRole("button", { name: /Trek/i }));
    expect(onOpenCard).toHaveBeenCalledWith("trek-site");
  });

  it("opens the top cards and operations of today, and a card opens on the map", () => {
    const onOpenCard = vi.fn();
    render(<UsageSection usage={demoUsage(NOW)} graph={graph} nav={{ onOpenCard }} />);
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
      />,
    );
    expect(screen.getByText("kitshn count only")).toBeTruthy();
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("Add Account Analytics: Read to it");
    expect(note.textContent).toContain("Add Zone Analytics: Read");
  });
});

describe("Health issues of the free plan", () => {
  const input = (usage: UsageSummary | null): HealthInput => ({
    graph,
    now: NOW,
    pauseMode: "off",
    cardHealth: {},
    cardAlerts: {},
    liveMachines: undefined,
    machines: null,
    diagnostics: null,
    usage,
    failures: [],
    waitingRuns: [],
  });

  it("counts 90% and 100% as critical, 80% on its bar only, and each anomaly as a warning on its card", () => {
    const issues = healthIssues(
      input(
        usageWith(
          { doRequests: 85_000, sqlRowsWritten: 91_000, sqlRowsRead: 5_000_000 },
          { anomalies: demoUsage(NOW).anomalies },
        ),
      ),
    ).filter((issue) => issue.area === "usage");
    expect(issues.map((issue) => [issue.kind, issue.severity, issue.title, issue.cardId])).toEqual([
      ["usage_quota", "critical", "SQL rows read: free plan limit reached", null],
      ["usage_quota", "critical", "SQL rows written at 91% of the free plan", null],
      ["usage_anomaly", "warning", "Runaway usage: Durable Object requests from trek-site", "trek-site"],
    ]);
    expect(issues[1]!.detail).toBe(
      "91,000 of 100,000 today (UTC). It resets at 00:00 UTC. Counted by kitshn itself, so the account may use more.",
    );
    expect(issues[2]!.fixes).toEqual([{ kind: "card" }]);
    expect(healthIssues(input(null)).some((issue) => issue.area === "usage")).toBe(false);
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
