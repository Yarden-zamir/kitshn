import * as ops from "../lib/plugin-op.ts";
import { ASK } from "../lib/plugin-op.ts";
import {
  buildGraph,
  KERNEL_SETS,
  type CardId,
  type GraphInput,
  type JsonObject,
  type WireId,
} from "@kitshn/core/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import type { ActionApproval } from "../rooms/actions.ts";
import { EVERYONE_MEMBER_ID } from "../rooms/model.ts";
import { accessSummary, importOf } from "./active-site.ts";
import { ActiveSitePanel } from "./ActiveSitePanel.tsx";

const SITE = "trek-site" as CardId;

/** The demo map with the `everyone` Wire of the demo site at `level`, or none. */
function graphWith(level: "view" | "use" | null, active?: unknown) {
  const input = demoGraph(Date.now());
  const wires = input.wires.filter((wire) => wire.id !== "w-trek-everyone");
  const everyone = input.wires.find((wire) => wire.id === "w-trek-everyone")!;
  const cards =
    active === undefined
      ? input.cards
      : input.cards.map((card) =>
          card.id === SITE
            ? {
                ...card,
                capabilities: {
                  ...card.capabilities,
                  data: { version: 1, config: active as JsonObject, grantedBy: null },
                },
              }
            : card,
        );
  const next: GraphInput = {
    ...input,
    cards,
    wires: level === null ? wires : [...wires, { ...everyone, level }],
  };
  return buildGraph(next);
}

function renderPanel(graph = graphWith("view")) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const notice = vi.fn();
  const configure = vi.spyOn(source.sites, "configure");
  render(
    <ActiveSitePanel
      card={graph.cards.get(SITE)!}
      graph={graph}
      viewer={"you" as never}
      now={Date.now()}
      sites={source.sites}
      gateOptions={{ complete: true, pauseMode: "off" }}
      onNotice={notice}
    />,
  );
  return { sites: source.sites, configure, notice };
}

const section = (name: string) =>
  userEvent.click(
    within(screen.getByRole("group", { name: "Active Site section" })).getByRole("button", { name }),
  );

for (const mixed of [false, true])
  it(`refreshes rows when a look ends, mixed=${mixed}`, async () => {
    const now = Date.now();
    const input = demoGraph(now);
    const wire = input.wires.find(({ id }) => id === "w-games-you")!;
    const both = {
      ...wire,
      targetKind: "card" as const,
      targetId: SITE,
      level: "control" as const,
      ops: null,
    };
    const plain = { ...both, id: "plain" as WireId, asks: null, level: "view" as const };
    const graph = buildGraph({ ...input, wires: mixed ? [both, plain] : [both] });
    const sites = demoRoomsSource({ latencyMs: 0, live: false }).sites;
    const rows = vi.spyOn(sites, "rows");
    const page = (open: boolean) => (
      <ActiveSitePanel
        initialSection="data"
        card={graph.cards.get(SITE)!}
        graph={graph}
        viewer={"you" as never}
        now={now}
        sites={sites}
        gateOptions={{
          complete: true,
          approvers: { "w-games-you": ["dana", "sam"] as never },
          looks: open
            ? [
                {
                  id: "r",
                  caller: "you" as never,
                  cardId: SITE,
                  ops: ["site.rows_list", "site.kv_get"],
                  until: now + 60000,
                },
              ]
            : [],
        }}
        onNotice={vi.fn()}
      />
    );
    const { rerender } = render(page(true));
    await screen.findByRole("list", { name: "Rows of guestbook" });
    expect(rows).toHaveBeenCalledTimes(1);
    rows.mockResolvedValue({ rows: [], cursor: null });
    rerender(page(false));
    await waitFor(() => expect(screen.queryByText(/Count me in for day 3!/)).toBeNull());
  });

describe("the shared state", () => {
  const VALUE = (value: number, version: number) =>
    ({ value: { count: value }, version, updatedAt: 1 }) as never;
  const box = () => screen.findByLabelText<HTMLTextAreaElement>("State document (JSON)");
  it("keeps what somebody types while it loads or saves", async () => {
    const { sites } = renderPanel(graphWith("view", { state: true }));
    const answers: ((entry: never) => void)[] = [];
    const later = () => new Promise<never>((resolve) => answers.push(resolve));
    vi.spyOn(sites, "kvGet").mockResolvedValueOnce(VALUE(1, 1)).mockImplementation(later);
    const save = vi.spyOn(sites, "kvSet").mockImplementation(later);
    await section("Data");
    const text = await box();
    const type = (value: string) => fireEvent.change(text, { target: { value } });
    // A slow read.
    const state = within(screen.getByRole("region", { name: "Shared state" }));
    await userEvent.click(state.getByRole("button", { name: "Reload" }));
    type('{"count":7}');
    answers.shift()!(VALUE(2, 2));
    await state.findByText(/You typed meanwhile/);
    expect(text.value).toBe('{"count":7}');
    // The save names the state that this text began with, so it never hides that a newer one is there.
    await userEvent.click(state.getByRole("button", { name: "Save state" }));
    expect(save.mock.calls[0]!.slice(2)).toEqual([{ count: 7 }, 1]);
    type('{"count":70}');
    answers.shift()!(VALUE(7, 3));
    await state.findByText("v3");
    expect(text.value).toBe('{"count":70}');
    await userEvent.click(state.getByRole("button", { name: "Reload" }));
    answers.shift()!(VALUE(8, 4));
    await waitFor(() => expect(text.value).toContain("8"));
  });
});

describe("accessSummary", () => {
  it("says who opens the site, from the everyone Wire and the wired Members", () => {
    const now = Date.now();
    const pub = accessSummary(graphWith("use"), SITE, now);
    expect(pub.exposure).toBe("public");
    expect(pub.rule).toBe("Everyone: use");
    expect(pub.headline).toContain("Anyone on the internet");

    const mixed = accessSummary(graphWith("view"), SITE, now);
    expect(mixed.exposure).toBe("mixed");
    expect(mixed.rule).toBe("Everyone: view");
    // you control the Room Sites; dana views it. Neither counts the everyone Wire.
    expect(mixed.levels.find((each) => each.level === "control")?.who).toContain("you");
    expect(mixed.levels.find((each) => each.level === "view")?.who).toEqual(["dana"]);
    expect(mixed.levels.flatMap((each) => each.who)).not.toContain(EVERYONE_MEMBER_ID);

    const closed = accessSummary(graphWith(null), SITE, now);
    expect(closed.exposure).toBe("private");
    expect(closed.rule).toBeNull();
    // The ops bot holds only some ops on the top Room.
    expect(closed.limited).toBeGreaterThan(0);
  });

  it("says that anyone who signs in gets in, on a public and on a private Site", () => {
    const now = Date.now();
    const input = demoGraph(now);
    const others = input.wires.filter((wire) => wire.id !== "w-trek-everyone");
    const everyone = input.wires.find((wire) => wire.id === "w-trek-everyone")!;
    const signedIn = (level: "view" | "use") => ({
      ...everyone,
      id: "w-signed-in" as WireId,
      who: KERNEL_SETS.signedIn.id,
      level,
    });
    const summary = (wires: GraphInput["wires"]) => accessSummary(buildGraph({ ...input, wires }), SITE, now);
    expect(summary([...others, everyone, signedIn("use")])).toMatchObject({
      exposure: "mixed",
      headline: expect.stringContaining("Anyone can view"),
    });
    expect(summary([...others, everyone, signedIn("use")]).headline).toContain(
      "Anyone who signs in can use it.",
    );
    for (const level of ["view", "use"] as const)
      expect(summary([...others, signedIn(level)])).toMatchObject({
        exposure: "mixed",
        headline: `Anyone who signs in can ${level} it.`,
        rule: `Anyone who signs in: ${level}`,
      });
  });
});

describe("importOf", () => {
  it("keeps the kv and rows of an export and refuses anything else", () => {
    expect(importOf('{"version":1,"kv":[],"rows":[],"uploads":[]}')).toEqual({
      version: 1,
      kv: [],
      rows: [],
    });
    expect(importOf("nope")).toEqual({ problem: "The file is not JSON." });
    expect(importOf('{"version":2,"rows":[]}')).toHaveProperty("problem");
    expect(importOf('{"version":1}')).toHaveProperty("problem");
  });
});

describe("ActiveSitePanel", () => {
  it("shows the plain-English access summary at the top", () => {
    renderPanel(graphWith("use"));
    const box = screen.getByRole("region", { name: "Who can open this site" });
    expect(box.textContent).toContain("Anyone on the internet can view and interact");
    expect(box.textContent).toContain("Everyone: use");
  });

  it("turns a plain static site into an Active Site with one switch", async () => {
    const { configure } = renderPanel(graphWith("view", {}));
    expect(screen.getByText("This is a plain static site.")).toBeTruthy();
    await userEvent.click(screen.getByRole("switch", { name: "Active Site" }));
    expect(configure).toHaveBeenCalledWith(SITE, { state: true, kv: true, live: true });
  });

  it("saves a feature switch as the whole config through site.configure", async () => {
    const { configure } = renderPanel();
    const live = screen.getByRole("switch", { name: "Live updates" }) as HTMLInputElement;
    expect(live.checked).toBe(true);
    await userEvent.click(live);
    const [, sent] = configure.mock.calls[0]!;
    expect(sent.live).toBeUndefined();
    // The rest of the config goes back as it was.
    expect(Object.keys(sent.hooks ?? {})).toEqual(["signup", "weather"]);
    expect(sent.state).toBe(true);
  });

  it("says how much the uploads hold, and of how much only with a limit", async () => {
    renderPanel();
    expect(await screen.findByText("14 files · 38 MB")).toBeTruthy();
    cleanup();
    renderPanel(graphWith("view", { uploads: { enabled: true, maxTotalBytes: 5_000_000_000 } }));
    expect(await screen.findByText("14 files · 38 MB of 5 GB")).toBeTruthy();
  });

  it("says that strangers can fill the Site, also before its limit goes", async () => {
    const FILLS = /can upload files, with no limit on all of them together/;
    renderPanel(graphWith("use", { uploads: { enabled: true } }));
    expect(screen.getByText(FILLS).textContent).toMatch(/^ ?Anyone on the internet/);
    const total = screen.getByLabelText<HTMLInputElement>("Total storage (MB)");
    await userEvent.type(total, "500");
    expect(screen.queryByText(FILLS)).toBeNull();
    cleanup();
    renderPanel(graphWith("use", { uploads: { enabled: true, maxTotalBytes: 5_000_000_000 } }));
    expect(screen.queryByText(FILLS)).toBeNull();
    await userEvent.clear(screen.getByLabelText("Total storage (MB)"));
    expect(screen.getByText(FILLS).textContent).toMatch(/^If you save this: Anyone/);
    cleanup();
    renderPanel(graphWith("view", { uploads: { enabled: true } }));
    expect(screen.queryByText(FILLS)).toBeNull();
  });

  it("shows a saved upload limit with one decimal and changes only the limit that is edited", async () => {
    // 100 MiB: an older version saved it, and it is over the limit of today.
    const uploads = { enabled: true, maxBytes: 100 * 1024 * 1024 };
    const { configure } = renderPanel(graphWith("view", { state: true, uploads }));
    const file = screen.getByLabelText<HTMLInputElement>("Max file size (MB)");
    const total = screen.getByLabelText<HTMLInputElement>("Total storage (MB)");
    expect([file.value, total.placeholder]).toEqual(["104.9", "No limit"]);
    const save = screen.getByRole("button", { name: "Save limits" });
    await userEvent.type(total, "20000");
    await userEvent.click(save);
    expect(configure.mock.calls[0]![1].uploads).toEqual({ ...uploads, maxTotalBytes: 20_000_000_000 });
    await userEvent.clear(file);
    await userEvent.type(file, "101");
    expect(screen.getByText("At most 100 MB.")).toBeTruthy();
    expect(save).toHaveProperty("disabled", true);
  });

  it("adds a collection from the Data editor", async () => {
    const { configure } = renderPanel();
    await section("Data");
    const collections = screen.getByRole("region", { name: "Collections" });
    await userEvent.click(within(collections).getByRole("button", { name: "Add collection" }));
    const editor = within(collections).getByRole("group", { name: "New Collections" });
    await userEvent.type(within(editor).getByLabelText("Name"), "votes");
    await userEvent.type(within(editor).getByLabelText("Indexed fields (comma-separated)"), "day, user");
    await userEvent.click(within(editor).getByRole("button", { name: "Save" }));
    const [, sent] = configure.mock.calls[0]!;
    expect(sent.collections?.votes).toEqual({
      rules: { read: "view", create: "use", update: "author | control", delete: "author | control" },
      indexes: ["day", "user"],
    });
    expect(Object.keys(sent.collections ?? {})).toEqual(["guestbook", "signups", "votes"]);
  });

  it("lists, filters and deletes rows, and exports a snapshot file", async () => {
    const { sites } = renderPanel();
    const rows = vi.spyOn(sites, "rows");
    const deleteRow = vi.spyOn(sites, "deleteRow");
    await section("Data");
    const list = await screen.findByRole("list", { name: "Rows of guestbook" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list.textContent).toContain("Count me in for day 3!");

    await userEvent.click(screen.getByRole("button", { name: "signups" }));
    await userEvent.type(screen.getByLabelText("Filter"), "day=1");
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(rows).toHaveBeenLastCalledWith(SITE, { collection: "signups", where: { day: 1 } }, undefined);
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Rows of signups" })).getAllByRole("listitem"),
      ).toHaveLength(2),
    );

    await userEvent.click(screen.getByRole("button", { name: "Delete row s-01" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(deleteRow).toHaveBeenCalledWith(SITE, "signups", "s-01", 1);
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Rows of signups" })).getAllByRole("listitem"),
      ).toHaveLength(1),
    );

    const exportData = vi.spyOn(sites, "exportData");
    const createUrl = vi.fn(() => "blob:demo");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await userEvent.click(screen.getByRole("button", { name: "Export .json" }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(exportData).toHaveBeenCalledWith(SITE, expect.objectContaining(ASK));
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toMatch(/^trek-site-.*\.json$/);
  });

  it("imports a snapshot only after the inline confirm", async () => {
    const { sites } = renderPanel();
    const importData = vi.spyOn(sites, "importData");
    await section("Data");
    const file = new File(['{"version":1,"rows":[]}'], "backup.json", { type: "application/json" });
    await userEvent.upload(screen.getByLabelText("Import file"), file);
    const confirm = await screen.findByRole("alertdialog", { name: "Confirm import" });
    expect(confirm.textContent).toContain("all rows (0 in the file)");
    expect(importData).not.toHaveBeenCalled();
    await userEvent.click(within(confirm).getByRole("button", { name: "Replace data" }));
    expect(importData).toHaveBeenCalledWith(SITE, { version: 1, rows: [] });
  });

  it("lists hook deliveries with their status and replays a failed one", async () => {
    const { sites } = renderPanel();
    const replay = vi.spyOn(sites, "replay");
    await section("Deliveries");
    const list = await screen.findByRole("list", { name: "Hook calls" });
    const items = within(list).getAllByRole("listitem");
    expect(items.map((item) => item.querySelector(".tag")?.textContent)).toEqual([
      "retrying",
      "queued",
      "delivered",
      "completed",
      "failed",
    ]);
    expect(list.textContent).toContain("riffle answered 503 Service Unavailable");
    expect(within(items[3]!).getByRole("button", { name: /Replay/ })).toBeTruthy();
    expect(within(items[0]!).queryByRole("button", { name: /Replay/ })).toBeNull();
    await userEvent.click(within(items[4]!).getByRole("button", { name: "Replay signup call d-101" }));
    expect(replay).toHaveBeenCalledWith(SITE, "d-101");
    await waitFor(() => expect(within(list).getAllByRole("listitem")[0]!.textContent).toContain("queued"));
  });

  it("adds a cron that calls a hook of the config", async () => {
    const { configure } = renderPanel();
    await section("Automation");
    const crons = screen.getByRole("region", { name: "Crons" });
    await userEvent.click(within(crons).getByRole("button", { name: "Add cron" }));
    const editor = within(crons).getByRole("group", { name: "New Crons" });
    await userEvent.type(within(editor).getByLabelText("Name"), "hourly");
    await userEvent.click(within(editor).getByRole("button", { name: "Save" }));
    expect(within(editor).getByRole("alert").textContent).toContain("Pick the hook");
    await userEvent.click(within(editor).getByRole("button", { name: /^Hook:/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "weather" }));
    await userEvent.click(within(editor).getByRole("button", { name: "Save" }));
    const [, sent] = configure.mock.calls[0]!;
    expect(sent.crons?.hourly).toEqual({ schedule: "0 * * * *", hook: "weather" });
  });

  it("keeps consecutive saves before a reload and preserves rules when toggling uploads or notify off", async () => {
    const { configure } = renderPanel();
    await userEvent.click(screen.getByRole("switch", { name: "Live updates" }));
    await userEvent.click(screen.getByRole("switch", { name: "Shared state" }));
    expect(configure).toHaveBeenCalledTimes(2);
    expect("live" in configure.mock.calls[1]![1]).toBe(false);
    expect("state" in configure.mock.calls[1]![1]).toBe(false);

    await userEvent.click(screen.getByRole("switch", { name: "File uploads" }));
    const uploadsOff = configure.mock.calls[2]![1].uploads;
    expect(uploadsOff).toMatchObject({ enabled: false });
    expect(uploadsOff?.maxBytes).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole("switch", { name: "Push notifications" }));
    const notifyOff = configure.mock.calls[3]![1].notify;
    expect(notifyOff).toMatchObject({ enabled: false });
    expect(notifyOff?.recipients.length).toBeGreaterThan(0);
  });

  it("keeps non-JSON numeric-looking filter values like zip=01234 as strings without throwing", async () => {
    const { sites } = renderPanel();
    const rowsSpy = vi.spyOn(sites, "rows");
    await section("Data");
    const filter = await screen.findByLabelText("Filter");
    await userEvent.type(filter, "zip=01234");
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(rowsSpy).toHaveBeenLastCalledWith(
        SITE,
        { collection: "guestbook", where: { zip: "01234" } },
        undefined,
      ),
    );
  });
});

it("keeps an ordinary export in progress until the download arrives", async () => {
  const { holdCount } = await import("../lib/reload.ts");
  const { sites } = renderPanel();
  await section("Data");
  vi.spyOn(sites, "exportData").mockImplementation(() => new Promise(() => {}));
  const before = holdCount();
  await userEvent.click(screen.getByRole("button", { name: "Export .json" }));
  expect.soft(holdCount()).toBeGreaterThan(before);
  expect((screen.getByRole("button", { name: /Import .json/ }) as HTMLButtonElement).disabled).toBe(true);
});

it("shows a webhook that takes no calls because nobody gave a passkey for it", async () => {
  const auth = { secretStore: { storeId: "vault", key: "CI" } };
  const { sites } = renderPanel(
    graphWith("view", { inbound: { ci: { auth, target: { kind: "kv", key: "ci" } } } }),
  );
  const ended = { at: 0, why: "share" } as const;
  vi.spyOn(sites, "approvals").mockResolvedValue(
    new Map<string, ActionApproval>([["webhook:ci", { request: "", at: 0, by: [], people: 0, ended }]]),
  );
  const op = vi.spyOn(ops, "callPluginOp").mockResolvedValue({ ok: true, data: {} } as never);
  await section("Automation");
  const list = screen.getByRole("region", { name: "Inbound webhooks" });
  expect(await within(list).findByText(/It takes no calls\..* only with a passkey/)).toBeTruthy();
  await userEvent.click(within(list).getByRole("button", { name: "Ask again" }));
  expect(op).toHaveBeenLastCalledWith("site.configure", { cardId: SITE, again: "webhook:ci" });
});

it("shows who approved a hook, and ends or starts it by its name", async () => {
  const target = { kind: "external", urlStore: { storeId: "vault", key: "URL" } };
  const hooks = { contact: { target, approval: "r1" }, mail: { target, approval: "r1" }, own: { target } };
  const { sites } = renderPanel(graphWith("view", { hooks }));
  const at = Date.UTC(2026, 11, 24, 12);
  const approval = { request: "r1", at, by: ["you"] as never, people: 2, ended: null };
  const ended = { at, why: "pause" };
  vi.spyOn(sites, "approvals").mockResolvedValue(
    new Map<string, ActionApproval>([
      ["hook:contact", approval],
      ["hook:mail", { ...approval, ended }],
    ]),
  );
  const op = vi.spyOn(ops, "callPluginOp").mockResolvedValue({ ok: true, data: {} } as never);
  await section("Automation");
  const list = screen.getByRole("region", { name: "Outgoing hooks" });
  expect(await within(list).findByText(/Works, approved by 2 people on/)).toBeTruthy();
  expect(within(list).getByText(/kitshn was paused\. It takes no calls\./)).toBeTruthy();
  // The one without approvals has neither button.
  await userEvent.click(within(list).getByRole("button", { name: "End" }));
  expect(op).toHaveBeenLastCalledWith("card.look_end", {
    cardId: SITE,
    request: "r1",
    action: "hook:contact",
  });
  expect(await screen.findByText("contact does not work any more.")).toBeTruthy();
  op.mockResolvedValue({ ok: false, askId: "a1" } as never);
  await userEvent.click(within(list).getByRole("button", { name: "Ask again" }));
  expect(op).toHaveBeenLastCalledWith("site.configure", { cardId: SITE, again: "hook:mail" });
  expect(await screen.findByRole("link", { name: /Open the request/ })).toBeTruthy();
});
