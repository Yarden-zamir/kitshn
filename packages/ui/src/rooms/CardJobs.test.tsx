// The end of a Job on its card: what a person reads when the command passed and its Job failed all the same.
import { type CardId, type JobId, type MemberId, buildGraph } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { CardJobs } from "./CardJobs.tsx";
import { demoJob } from "./demo-exec.ts";
import { demoGraph } from "./demo.ts";
import type { JobsSource } from "./jobs.ts";

const NOW = Date.UTC(2026, 11, 7, 12);
const why = "github.tagged: The build passed, but release/*.dmg found no file.";
const graph = buildGraph(demoGraph(NOW));

it("says why a build failed after exit 0, and shows no green end", async () => {
  const jobId = "d1_1" as JobId;
  const job = demoJob({
    jobId,
    kind: "exec.run",
    state: "failed",
    cardId: "riffle" as CardId,
    placeId: "studio" as CardId,
    caller: "you" as MemberId,
    callerName: "you",
    summary: why,
    exitCode: 0,
    signal: null,
    createdAt: NOW,
    endedAt: NOW,
  });
  const output = async () => ({
    ok: true,
    data: { out: "built\n", err: "", next: { out: 6, err: 0 }, done: true },
  });
  render(
    <CardJobs
      card={graph.cards.get("riffle" as CardId)!}
      graph={graph}
      viewer={"you" as MemberId}
      now={NOW}
      gateOptions={{}}
      jobs={[job]}
      source={{ output } as unknown as JobsSource}
      open={jobId}
      onOpen={() => {}}
      onChanged={() => {}}
    />,
  );
  const row = screen.getByRole("listitem", { name: "exec.run failed" });
  expect(within(row).getByText("exit 0").className).toContain("coral");
  expect(within(row).getByText(why)).toBeTruthy();
  // The output ends with the reason too, not with a green EXIT 0.
  expect(await screen.findByText("FAILED")).toBeTruthy();
  expect(screen.getAllByText(why).length).toBeGreaterThan(1);
  expect(screen.queryByText("EXIT 0")).toBeNull();
});
