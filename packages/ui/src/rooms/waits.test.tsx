import { buildGraph, type CardId, type UpdateWait } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { stateBody } from "../lib/kernel-fixture.ts";
import { healthIssues, type HealthInput } from "../views/health.ts";
import { CardWaits } from "./CardWaits.tsx";
import { demoGraph } from "./demo.ts";
import type { JobsSource } from "./jobs.ts";
import { snapshotOf, type RoomsSnapshot, type RoomsSource } from "./source.ts";
import { waitsOf, type WaitFacts } from "./waits.ts";

const NOW = new Date(2026, 11, 16, 15).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const C = (id: string) => id as CardId;
const graph = buildGraph(demoGraph(NOW));
const machine = (id: string) => graph.cards.get(C(id))!;

const connected = { agent: "connected", generation: "g", lastSeen: NOW, tunnel: null } as const;
const update = (over: Partial<UpdateWait> = {}): UpdateWait => ({
  why: "open",
  since: new Date(2026, 11, 16, 9, 12).getTime(),
  count: 1,
  open: [{ jobId: "j1", what: "terminal", who: "Alex" }],
  ...over,
});
const studio = (wait: UpdateWait): WaitFacts => ({ connections: { studio: { ...connected, update: wait } } });
const single = (since: number): WaitFacts => ({
  connections: { studio: { ...connected, tunnel: { state: "ready", observedAt: NOW, singleSince: since } } },
});
const large = (state: { lostSince?: number; changedAt?: number }): WaitFacts => ({
  connections: { studio: { ...connected, tunnel: { state: "ready", observedAt: NOW, large: state } } },
});
const runs = (agent: "connected" | "disconnected"): WaitFacts => ({
  connections: { pi: { ...connected, agent, lastSeen: NOW - 3 * HOUR } },
  waits: {
    runs: [{ cardId: C("trek-site"), machines: [C("pi")], count: 3, since: NOW - HOUR }],
    closed: {},
  },
});
const closed = (since: number, stuck = true): WaitFacts => ({
  waits: {
    runs: [],
    closed: {
      "trek-site": { since, to: NOW - 5 * HOUR, stuck, undo: stuck ? { change: 7, at: since } : null },
    },
  },
});
const texts = (facts: WaitFacts, id: string) =>
  waitsOf(graph, facts, machine(id), NOW).map((each) => each.text);

describe("the lines of a card", () => {
  it("come with the state of the map, and an older kitshn sends none", () => {
    const { waits } = closed(NOW);
    expect(snapshotOf({ ...stateBody(), waits }).waits).toEqual(waits);
    expect(snapshotOf(stateBody()).waits).toBeUndefined();
    expect(() => snapshotOf({ ...stateBody(), waits: [] })).toThrow("invalid waits");
  });

  it("says that large answers get lost, and what kitshn did about it", () => {
    const at = (hour: number, minute: number) => new Date(2026, 11, 16, hour, minute).getTime();
    const said = (state: Parameters<typeof large>[0]) => texts(large(state), "studio");
    expect(said({ lostSince: at(9, 5) })).toEqual([
      "Large answers do not get through the tunnel, since 09:05.",
    ]);
    expect(said({ changedAt: at(9, 10) })).toEqual([
      "Large answers did not get through the tunnel. kitshn changed its protocol at 09:10.",
    ]);
    expect(said({ lostSince: at(9, 15), changedAt: at(9, 10) })).toEqual([
      "Large answers do not get through the tunnel. kitshn changed its protocol at 09:10, but that did not help.",
    ]);
  });

  it("says what the update of a machine waits for", () => {
    expect(texts(studio(update()), "studio")).toEqual([
      "The update waits for 1 open terminal of Alex, since 09:12.",
    ]);
    const none = { count: 0, open: [] };
    const say = (over: Partial<UpdateWait>) => texts(studio(update({ ...none, ...over })), "studio")[0];
    // A daemon that is too old gives no reason, so the map gives none either.
    expect(say({ why: "unsaid" })).toBe("The update waits, since 09:12.");
    const run = { jobId: "r", what: "command", run: true, who: "Alex" } as const;
    expect(say({ count: 1, open: [run], takesRuns: false })).toBe(
      "The update waits for 1 run of Alex, since 09:12. This machine takes no new runs until then.",
    );
    expect(texts(studio(update({ takesRuns: true })), "studio")).toEqual([
      "The update waits for 1 open terminal of Alex, since 09:12. Runs of events go on.",
    ]);
    expect(say({ why: "starting" })).toBe("The update is on its way, since 09:12.");
    expect(say({ why: "failed", since: null })).toContain("did not work");
    // Yesterday says so.
    expect(texts(studio(update({ since: NOW - 24 * HOUR })), "studio")[0]).toMatch(/since .*15.*15:00\.$/);
    expect(texts({ connections: { studio: connected } }, "studio")).toEqual([]);
  });

  it("says which runs wait on the machine and on the app, until the machine is back", () => {
    expect(texts(runs("disconnected"), "pi")).toEqual([
      "3 runs wait until this machine is back, the oldest since 14:00. Turn it on, and they start.",
    ]);
    expect(texts(runs("disconnected"), "trek-site")[0]).toContain("until pi is back");
    for (const id of ["pi", "trek-site"]) expect(texts(runs("connected"), id)).toEqual([]);
  });

  it("says nothing of runs that another machine takes, and one line for each set of machines", () => {
    const wait = (machines: string[], count: number) => ({
      cardId: C("trek-site"),
      machines: machines.map(C),
      count,
      since: NOW - HOUR,
    });
    const facts = (back: string | null, ...runs: ReturnType<typeof wait>[]): WaitFacts => ({
      connections: Object.fromEntries(
        ["pi", "studio"].map((id) => [
          id,
          { ...connected, agent: id === back ? "connected" : "disconnected" } as const,
        ]),
      ),
      waits: { runs, closed: {} },
    });
    const either = wait(["pi", "studio"], 2);
    expect(texts(facts(null, either), "trek-site")).toEqual([
      "2 runs wait until pi or studio is back, the oldest since 14:00. Turn one of them on, and they start.",
    ]);
    // `studio` is back, so it takes them, and nobody needs to turn on `pi`.
    for (const id of ["trek-site", "pi", "studio"]) expect(texts(facts("studio", either), id)).toEqual([]);

    const each = facts(null, wait(["pi"], 1), wait(["studio"], 3));
    expect(texts(each, "trek-site")).toEqual([
      "1 run waits until pi is back, since 14:00. Turn it on, and it starts.",
      "3 runs wait until studio is back, the oldest since 14:00. Turn it on, and they start.",
    ]);
    expect(waitsOf(graph, each, machine("trek-site"), NOW).map(({ action }) => action)).toEqual([
      { kind: "open", cardId: "pi" },
      { kind: "open", cardId: "studio" },
    ]);
    expect(texts(each, "pi")).toHaveLength(1);
  });

  it("offers Undo of an app that does not open, and nothing while its data still comes back", () => {
    const wait = (facts: WaitFacts) => waitsOf(graph, facts, machine("trek-site"), NOW)[0]!;
    expect(wait(closed(NOW - HOUR)).action).toEqual({ kind: "undo", change: 7, at: NOW - HOUR });
    expect(wait(closed(NOW - MINUTE, false))).toMatchObject({
      action: null,
      text: expect.not.stringContaining("does not open"),
    });
  });

  it("says that a tunnel hangs on one connection, with the command that helps", () => {
    expect(waitsOf(graph, single(NOW - HOUR), machine("studio"), NOW)).toMatchObject([
      { id: "tunnel", action: { kind: "copy", command: "kitshn service restart --tunnel" } },
    ]);
  });
});

describe("Health", () => {
  const issues = (facts: WaitFacts) =>
    healthIssues({
      graph,
      now: NOW,
      pauseMode: "off",
      cardHealth: {},
      cardAlerts: {},
      liveMachines: {},
      diagnostics: null,
      failures: [],
      waitingRuns: [],
      ...facts,
    } satisfies HealthInput);
  const NEW = ["update_waits", "tunnel_single", "tunnel_large", "site_closed"];
  const added = (facts: WaitFacts) => issues(facts).filter(({ kind }) => NEW.includes(kind));

  it("shows nothing new on a normal day", () => {
    for (const facts of [
      studio(update({ since: NOW - 23 * HOUR })),
      single(NOW - 59 * MINUTE),
      closed(NOW - 4 * MINUTE),
      closed(NOW - MINUTE, false),
      // Its data still comes back.
      closed(NOW - HOUR, false),
    ])
      expect(added(facts)).toEqual([]);
    // The row of an offline machine is there already. It gets a reason and no second row.
    const rows = issues(runs("disconnected")).length;
    expect(issues({ connections: runs("disconnected").connections! })).toHaveLength(rows);
  });

  it("names what lasts longer than usual, when a person can end it", () => {
    expect(added(studio(update({ since: NOW - 25 * HOUR })))).toMatchObject([
      { kind: "update_waits", when: "later", cardId: "studio", fix: { kind: "update" } },
    ]);
    expect(added(single(NOW - 61 * MINUTE))).toMatchObject([{ kind: "tunnel_single", when: "later" }]);
    expect(added(large({ lostSince: NOW - MINUTE }))).toMatchObject([{ kind: "tunnel_large", when: "now" }]);
    const [changed] = added(large({ changedAt: NOW - MINUTE }));
    expect(changed).toMatchObject({ kind: "tunnel_large", when: "later" });
    expect(changed!.detail).toContain("Large answers did not get through the tunnel.");
    expect(added(closed(NOW - 6 * MINUTE))).toMatchObject([{ kind: "site_closed", when: "now" }]);
    // Nobody can do anything about these.
    for (const why of ["starting", "unsaid", "failed"] as const)
      expect(added(studio(update({ why, since: NOW - 25 * HOUR, count: 0, open: [] })))).toEqual([]);
  });

  it("speaks of Undo only to somebody who may undo", () => {
    const facts = closed(NOW - HOUR);
    const app = facts.waits!.closed["trek-site"]!;
    const without = { waits: { runs: [], closed: { "trek-site": { ...app, undo: null } } } };
    const detail = (each: WaitFacts) => issues(each).find(({ kind }) => kind === "site_closed")!.detail;
    expect(detail(facts)).toContain("Undo");
    expect(detail(without)).toBe("kitshn tries again every minute.");
  });

  it("says on the row of an offline machine that runs wait for it", () => {
    const pi = issues(runs("disconnected")).find(({ id }) => id === "machine:pi")!;
    expect(`${pi.text} ${pi.detail}`).toContain("3 runs");
  });
});

describe("the address of a page", () => {
  const show = (address: { text: string; link?: string }) =>
    render(
      <CardWaits
        card={machine("trek-site")}
        graph={graph}
        snapshot={
          { viewer: "you", waits: { runs: [], closed: {}, address: { "trek-site": address } } } as never
        }
        now={NOW}
        source={{} as RoomsSource}
        gateOptions={{ complete: true, pauseMode: "off" }}
      />,
    );

  it("says why it does not open, and links a setting only when there is one", () => {
    const { unmount } = show({ text: "No room for another Worker." });
    expect(screen.getByText("No room for another Worker.")).toBeTruthy();
    expect(screen.getByText("Address")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    unmount();
    show({ text: "It can ask for a login.", link: "https://dash.cloudflare.com/" });
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://dash.cloudflare.com/");
  });
});

it.each([
  ["files", ["trek-site"], "New files", /keeps its new files on a machine.*where\.subject names the Site/],
  [
    "settings",
    { "trek-site": "timed runs" },
    "Settings",
    /settings for timed runs did not reach its storage yet/,
  ],
] as const)("says on the card of a Site what its %s wait for", (what, value, title, text) => {
  render(
    <CardWaits
      card={machine("trek-site")}
      graph={graph}
      snapshot={{ viewer: "you", waits: { runs: [], closed: {}, [what]: value } } as never}
      now={NOW}
      source={{} as RoomsSource}
      gateOptions={{ complete: true, pauseMode: "off" }}
    />,
  );
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByText(title)).toBeTruthy();
});

describe("Update now", () => {
  function show(
    viewer: string,
    run: JobsSource["update"] = async () => ({ ok: true, data: { closed: 1 } }),
    wait = update(),
  ) {
    const jobs = { update: vi.fn(run) };
    render(
      <CardWaits
        card={machine("studio")}
        graph={graph}
        snapshot={{ ...studio(wait), viewer } as unknown as RoomsSnapshot}
        now={NOW}
        source={{ jobs } as unknown as RoomsSource}
        gateOptions={{ complete: true, pauseMode: "off" }}
      />,
    );
    return jobs;
  }

  it("asks once, and closes only what it named", async () => {
    const jobs = show("you");
    fireEvent.click(screen.getByRole("button", { name: "Update now, this closes the terminal" }));
    expect(jobs.update).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "Update studio now?" });
    expect(dialog.textContent).toContain("This closes 1 open terminal of Alex.");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Close the terminal and update/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(jobs.update.mock.calls.map(([card, ids]) => [card, ids])).toEqual([["studio", ["j1"]]]);
  });

  const deploy = { jobId: "d1", what: "deploy", who: "Alex", stays: "riffle" } as const;

  it("closes no deploy, and says that it goes on", async () => {
    const jobs = show("you", undefined, update({ count: 2, open: [...update().open, deploy] }));
    fireEvent.click(screen.getByRole("button", { name: "Update now, this closes the terminal" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("This closes 1 open terminal of Alex.");
    expect(dialog.textContent).toContain(
      "kitshn waits for the deploy of riffle, and then the update starts by itself.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /^Close the terminal and update/ }));
    await waitFor(() => expect(jobs.update.mock.calls.map(([, ids]) => ids)).toEqual([["j1"]]));
  });

  it("offers no button when only a deploy runs, and says when the update starts", () => {
    show("you", undefined, update({ open: [deploy] }));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/^The update waits/).textContent).toBe(
      "The update waits for the deploy of riffle, since 09:12, and then starts by itself.",
    );
  });

  it("stays open with the reason when kitshn refuses", async () => {
    show("you", async () => ({ ok: false, error: { code: "offline", message: "The machine is offline." } }));
    fireEvent.click(screen.getByRole("button", { name: /^Update now/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Close the terminal/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("The machine is offline.");
  });

  it("offers no button to somebody who may not update the machine", () => {
    show("dana");
    expect(screen.getByText(/The update waits for 1 open terminal/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
