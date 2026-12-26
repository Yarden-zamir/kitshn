import { buildGraph, type MemberId } from "@kitshn/core/client";
import type { HistoryAskItem } from "@kitshn/core/history";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { statusTag } from "../panels/history.ts";
import { demoGraph } from "../rooms/demo.ts";
import { AskAction } from "./AskAction.tsx";

const item = {
  kind: "ask",
  key: "ask:r1",
  at: 1,
  actorId: "claude-laptop",
  actorName: "claude-laptop",
  cardId: "riffle",
  roomId: "home-lab",
  askId: "r1",
  state: "pending",
  canceled: false,
  readable: true,
  several: true,
  op: "compose.deploy",
  text: "deploy riffle",
  intent: null,
  approverId: "",
  approverName: "Dana and you",
  answeredBy: null,
  answeredByName: null,
  requestedDuration: "once",
  chosenDuration: null,
  expiresAt: 2,
} as unknown as HistoryAskItem;

it("Activity and Live open the page of a request of several people", () => {
  render(<AskAction item={item} graph={buildGraph(demoGraph(1))} viewer={"you" as MemberId} />);
  expect(screen.getByRole("link", { name: "Review" }).getAttribute("href")).toBe("/ask/r1?request=1");
});

it("Expired is only for time that ran out", () => {
  const ended = { ...item, state: "expired" } as const;
  expect(statusTag(ended)?.text).toBe("EXPIRED");
  expect(statusTag({ ...ended, changed: true })?.text).toBe("CHANGED");
});
