import { buildGraph, type CardId, type MemberId } from "@kitshn/core/client";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dataOf, insideOf, LookInside, OpenLooks } from "./LookInside.tsx";
import { demoGraph } from "./demo.ts";

const now = Date.now();
const input = demoGraph(now);
const you = "you" as MemberId;
const card = input.cards.find(({ id }) => id === "minecraft")!;
const options = { complete: true, approvers: { "w-games-you": ["dana", "sam"] as MemberId[] } };
afterEach(() => vi.unstubAllGlobals());

it("names only what the viewer has to ask for", () => {
  const graph = buildGraph(input);
  // `games` reaches you through a Wire that asks dana.
  const look = insideOf(graph, you, card, now, options)!;
  expect(look.who).toBe("dana and sam");
  // The share of your family shows the use and the logs already.
  expect(look.ops).toEqual([
    "diagnostics.read",
    "jobs.list",
    "jobs.get",
    "jobs.output",
    "actions.schedules",
    "subscriptions.list",
    "deliveries.list",
    "stores.check",
  ]);
  expect(insideOf(graph, you, graph.cards.get("riffle")!, now, options)).toBeNull();
});

it("asks once for all of it, and only after a tap", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ ok: true, data: { request: "r", endsAt: now + 1000, changeId: "1" } }),
  );
  vi.stubGlobal("fetch", fetch);
  const look = insideOf(buildGraph(input), you, card, now, options)!;
  render(<LookInside card={card} look={look} />);
  await screen.findByText("Jobs and problems, for an hour. dana and sam approve.");
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const [url, { body }] = fetch.mock.calls[0]!;
  expect(url).toContain("/op/card.look");
  expect(JSON.parse(body as string)).toEqual({ cardId: "minecraft", ops: look.ops });
});

const open = (ops: readonly string[], until = now + 60_000) => ({
  looks: [{ id: "request", caller: you, cardId: card.id, ops, until }],
});

it("opens for the viewer what the look covers, until its end, and nobody else's look does", () => {
  const graph = buildGraph(input);
  const { ops } = insideOf(graph, you, card, now, options)!;
  expect(insideOf(graph, you, card, now, { ...options, ...open(ops) })).toBeNull();
  expect(insideOf(graph, you, card, now, { ...options, ...open(["jobs.list"]) })!.ops).not.toContain(
    "jobs.list",
  );
  expect(insideOf(graph, you, card, now, { ...options, ...open(ops, now) })!.ops).toEqual(ops);
  const other = { looks: open(ops).looks.map((look) => ({ ...look, caller: "sam" as MemberId })) };
  expect(insideOf(graph, you, card, now, { ...options, ...other })!.ops).toEqual(ops);
});

it("leaves an ordinary share with one approver its own controls", () => {
  expect(insideOf(buildGraph(input), you, card, now, { complete: true })).toBeNull();
});

it("says who looks inside and until when, and ends it", () => {
  const onEnd = vi.fn();
  render(<OpenLooks looks={open(["jobs.list"]).looks} nameOf={() => "Kim"} onEnd={onEnd} />);
  expect(screen.getByText(/Kim looks inside until \d/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "End" }));
  expect(onEnd).toHaveBeenCalledWith("request");
});

it("the approved recent logs of a Worker show, also with no live ones", async () => {
  const { logsGate } = await import("./logs.ts");
  const worker = input.cards.find((item) => item.id === "docs")!;
  const wire = input.wires.find((item) => item.id === "w-games-you")!;
  const graph = buildGraph({ ...input, wires: [{ ...wire, targetKind: "card", targetId: worker.id }] });
  const look = insideOf(graph, you, worker, now, options)!;
  expect(look.ops).toContain("cf-app.logs");
  expect(look.ops).not.toContain("cf-app.logs_live");
  const approved = {
    ...options,
    looks: [{ id: "request", caller: you, cardId: worker.id, ops: look.ops, until: now + 60000 }],
  };
  expect(logsGate(graph, you, worker, now, approved).kind).toBe("allow");
});

it("names all approvers for separate data shares", () => {
  const site = input.cards.find(({ id }) => id === "trek-site")!;
  const wire = input.wires.find(({ id }) => id === "w-games-you")!;
  const rows = {
    ...wire,
    level: "view" as const,
    targetKind: "card" as const,
    targetId: site.id,
    ops: ["site.rows_list"],
  };
  const state = { ...rows, id: "second" as typeof wire.id, ops: ["site.kv_get"] };
  const kim = {
    kind: "leaf" as const,
    id: "kim" as MemberId,
    verifier: "person" as const,
    name: "kim",
    externalId: "kim@example.com",
  };
  const graph = buildGraph({ ...input, members: [...input.members, kim], wires: [rows, state] });
  const approvers = { ...options.approvers, second: ["dana", "kim"] as MemberId[] };
  const look = dataOf(graph, you, site, now, { ...options, approvers })!;
  expect(look.ops).toEqual(["site.rows_list", "site.kv_get"]);
  render(<LookInside card={site} look={look} />);
  const line = screen.getByText(/^The data of this app, for an hour/);
  expect(line.textContent).toContain("sam");
  expect(line.textContent).toContain("kim");
});

it("asks for the data of a Site at the level of the share, apart from its logs", () => {
  const of = (config: object) => ({ version: 1, grantedBy: null, config });
  const capabilities = { workload: of({ driver: "site" }), data: of({ kv: true }) } as never;
  const site = { ...card, id: "site" as CardId, capabilities };
  const wire = input.wires.find(({ id }) => id === "w-games-you")!;
  const at = (level: "view" | "control", ops: readonly string[] | null = null) =>
    buildGraph({
      ...input,
      cards: [...input.cards, site],
      wires: [{ ...wire, targetKind: "card", targetId: site.id, level, ops }],
    });
  // A share for one read asks for that alone, at its own level.
  const one = dataOf(at("control", ["site.rows_list"]), you, site, now, options)!;
  expect([one.level, one.ops]).toEqual(["control", ["site.rows_list"]]);
  // Once that is open, the dialog offers what the viewer holds at a lower level.
  const files = {
    ...wire,
    id: "files",
    targetKind: "card",
    targetId: site.id,
    level: "view",
    ops: ["site.uploads_stats"],
  };
  const both = buildGraph({
    ...input,
    cards: [...input.cards, site],
    wires: [
      { ...wire, targetKind: "card", targetId: site.id, level: "control", ops: ["site.rows_list"] },
      files as never,
    ],
  });
  const approvers = { ...options.approvers, files: Object.values(options.approvers!)[0]! };
  const opened = [{ id: "rows", caller: you, cardId: site.id, ops: one.ops, until: now + 60_000 }];
  expect(dataOf(both, you, site, now, { ...options, approvers })!.ops).toEqual(["site.rows_list"]);
  const rest = dataOf(both, you, site, now, { ...options, approvers, looks: opened })!;
  expect([rest.level, rest.ops]).toEqual([undefined, ["site.uploads_stats"]]);
  const viewed = dataOf(at("view"), you, site, now, options)!;
  expect([viewed.level, viewed.ops]).toEqual([
    undefined,
    ["site.rows_list", "site.kv_get", "site.uploads_stats"],
  ]);
  const all = dataOf(at("control"), you, site, now, options)!;
  expect(all.level).toBe("control");
  expect(all.ops).toEqual(expect.arrayContaining(["site.rows_list", "site.visitors", "site.deliveries"]));
  expect(insideOf(at("control"), you, site, now, options)!.ops.join()).not.toContain("site.");
  render(<LookInside card={site} look={all} />);
  expect(screen.getByText(/^The data of this app, for an hour/)).toBeTruthy();
  const looks = [{ id: "request", caller: you, cardId: site.id, ops: all.ops, until: now + 60_000 }];
  expect(dataOf(at("control"), you, site, now, { ...options, looks })).toBeNull();
  render(<OpenLooks looks={looks} nameOf={() => "Kim"} onEnd={vi.fn()} />);
  expect(screen.getByText(/Kim looks into the data until/)).toBeTruthy();
});

it("says who has a terminal or a connection here, and until when", () => {
  const open = (terminal: string) => [
    { id: terminal, caller: you, cardId: card.id, ops: [terminal], terminal, until: now + 60_000 },
  ];
  render(<OpenLooks looks={open("exec.ssh")} nameOf={() => "Kim"} onEnd={vi.fn()} />);
  expect(screen.getByText(/Kim can open a terminal here until \d/)).toBeTruthy();
  render(<OpenLooks looks={open("exec.forward")} nameOf={() => "Kim"} onEnd={vi.fn()} />);
  expect(screen.getByText(/Kim can connect here until \d/)).toBeTruthy();
  const door = open("ports.open_door").map((look) => ({ ...look, from: "203.0.113.7" }));
  render(<OpenLooks looks={door} nameOf={() => "Kim"} onEnd={vi.fn()} />);
  expect(screen.getByText(/Kim can connect here from 203\.0\.113\.7 until \d/)).toBeTruthy();
  const port = open("localhost.share").map((look) => ({ ...look, from: "5173" }));
  render(<OpenLooks looks={port} nameOf={() => "Kim"} onEnd={vi.fn()} />);
  expect(screen.getByText(/Kim opened the local port 5173 here, until \d/)).toBeTruthy();
});

it("one attachment does not preapprove a different Job on the same card", async () => {
  const { jobGate } = await import("./jobs.ts");
  const graph = buildGraph(input);
  const job = { caller: "sam" as MemberId };
  const gate = (extra: object) =>
    jobGate(graph, you, card, job, "jobs.attach", now, { ...options, ...extra }).kind;
  expect(gate({})).toBe("ask");
  const looks = open(["jobs.attach"]).looks.map((look) => ({ ...look, terminal: "jobs.attach" }));
  // The state carries no Job ID, so the map cannot establish that this is the approved Job.
  expect(gate({ looks })).toBe("ask");
});
