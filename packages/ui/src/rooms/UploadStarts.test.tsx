// The forms say that a stranger can start a command, where an upload or a new row of the Site starts one.
import {
  HIDDEN_RUN,
  KERNEL_SETS,
  buildGraph,
  cardTarget,
  type CardId,
  type MemberId,
} from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CardEvents } from "./CardEvents.tsx";
import { ActiveSitePanel } from "../viewers/ActiveSitePanel.tsx";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { demoEvents } from "./demo-events.ts";
import { withStrangers } from "./demo-visitors.ts";
import type { EventsSource } from "./events.ts";
import { Handlers } from "./UploadStarts.tsx";
import { WireEditor } from "./WireEditor.tsx";

const NOW = Date.now();
const noWait = () => Promise.resolve();
const SITE = "trek-site" as CardId;
const SAYS = "Anyone who signs in can start this command.";
const starts = (who: string) =>
  `${who} can start "~/bin/sort-files \\"$KITSHN_FILE\\"" on studio, with a file that they upload.`;
const PRINTS = (who: string) => `${who} can start "~/bin/print-badge" on pi, with a row that they add.`;
const CAN = /can start/;
const input = demoGraph(NOW);
/**
 * The demo map, where trek-site takes uploads and rows, and a command runs for each. `uploads`: other rules, and no
 * collection but these.
 */
const graphOf = (uploads?: object, strangers = false, collections?: object) =>
  buildGraph(
    withStrangers(
      {
        ...input,
        cards: input.cards.map((card) =>
          card.id === SITE && uploads !== undefined
            ? {
                ...card,
                capabilities: {
                  ...card.capabilities,
                  data: { version: 1, config: { uploads, collections } as never, grantedBy: null },
                },
              }
            : card,
        ),
      },
      strangers ? "some" : null,
    ),
  );

function form(source: EventsSource = demoEvents(noWait, NOW), graph = graphOf(), cardId = SITE) {
  const list = vi.spyOn(source, "list");
  render(
    <Handlers value={source}>
      <WireEditor
        graph={graph}
        target={cardTarget(cardId)}
        wire={null}
        level="use"
        now={NOW}
        memberIcon={() => "person"}
        onSend={() => {}}
        onClose={() => {}}
      />
    </Handlers>,
  );
  return list;
}
const pick = async (name: string) => {
  await userEvent.type(screen.getAllByRole("searchbox")[0]!, name);
  await userEvent.click((await screen.findAllByRole("button", { name: new RegExp(`^${name}`) }))[0]!);
};

describe("the form of a Wire", () => {
  it("says which command strangers can start, before the Site is open to them", async () => {
    const list = form();
    expect(list).not.toHaveBeenCalled();
    await pick(KERNEL_SETS.signedIn.name);
    expect(await screen.findByText(starts("Anyone who signs in"))).toBeTruthy();
    // With view nobody uploads.
    await userEvent.click(
      within(screen.getByRole("group", { name: "Level" })).getByRole("button", { name: /VIEW/ }),
    );
    expect(screen.queryByText(CAN)).toBeNull();
  });

  it("says it for Everyone, also where anyone who signs in can start it already", async () => {
    form(undefined, graphOf(undefined, true));
    await pick("Everyone");
    expect(await screen.findByText(starts("Anyone on the internet"))).toBeTruthy();
  });

  /** The demo Events, where each handler has other parts. */
  const eventsWith = (more: object): EventsSource => {
    const source = demoEvents(noWait, NOW);
    return {
      ...source,
      list: async () => {
        const read = await source.list();
        const subscriptions = read.subscriptions.map((each) => ({
          ...each,
          spec: { ...each.spec, ...more },
        }));
        return { ...read, subscriptions };
      },
    };
  };

  it("finds a machine by its name in any case, as a run does", async () => {
    form(eventsWith({ runOn: "T3 on Studio" }));
    await pick(KERNEL_SETS.signedIn.name);
    expect(await screen.findByText(starts("Anyone who signs in"))).toBeTruthy();
  });

  it("names no command that the viewer may not read", async () => {
    form(eventsWith({ handler: { kind: "command", run: HIDDEN_RUN } }));
    await pick(KERNEL_SETS.signedIn.name);
    expect((await screen.findByText(CAN)).textContent).toContain(
      "can start a command on studio that you cannot read",
    );
  });

  it.each([
    ["a Member", "dana", undefined],
    ["uploads that only control may add", KERNEL_SETS.signedIn.name, { enabled: true, create: "control" }],
    ["uploads that are off", KERNEL_SETS.signedIn.name, { enabled: false }],
    ["people who can start it already", KERNEL_SETS.signedIn.name, undefined, true],
  ])("says nothing for %s", async (_, who, uploads, already = false) => {
    const list = form(undefined, graphOf(uploads, already));
    await pick(who);
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByText(CAN)).toBeNull();
  });

  it("never hides that it does not know yet, or could not look", async () => {
    let fail: (error: Error) => void = () => {};
    const list = () => new Promise<never>((_, reject) => (fail = reject));
    form({ ...demoEvents(noWait, NOW), list });
    await pick(KERNEL_SETS.signedIn.name);
    expect(screen.getByText(/looks whether an upload/)).toBeTruthy();
    fail(new Error("offline"));
    expect(await screen.findByText(/could not read whether an upload/)).toBeTruthy();
    expect(screen.queryByText(/looks whether an upload/)).toBeNull();
  });
});

const panel = (graph: ReturnType<typeof graphOf>) => {
  const source = demoEvents(noWait, NOW);
  const list = vi.spyOn(source, "list");
  render(
    <Handlers value={source}>
      <ActiveSitePanel
        card={graph.cards.get(SITE)!}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        // The count of the uploads would end after the test.
        sites={{
          ...demoRoomsSource({ latencyMs: 0, live: false }).sites,
          uploadStats: () => new Promise(() => {}),
        }}
        gateOptions={{ complete: true, pauseMode: "off" }}
        onNotice={() => {}}
      />
    </Handlers>,
  );
  return list;
};

describe("a new row", () => {
  const OFF = { enabled: false };
  const guests = (create: string) => graphOf(OFF, false, { guests: { rules: { create } } });
  it("is in the form of a Wire that lets strangers add one", async () => {
    form(undefined, guests("use"));
    await pick("Everyone");
    expect((await screen.findByText(CAN)).textContent!.trim()).toBe(PRINTS("Anyone on the internet"));
    await userEvent.click(
      within(screen.getByRole("group", { name: "Level" })).getByRole("button", { name: /VIEW/ }),
    );
    expect(screen.queryByText(CAN)).toBeNull();
  });
  // Everybody may open the Site of the demo, so everybody adds rows for `view` already.
  it.each(["control", "view"])("says nothing in the form where %s adds one", async (create) => {
    const list = form(undefined, guests(create));
    await pick("Everyone");
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByText(CAN)).toBeNull();
  });
  it("is in the editor of a collection, before somebody saves it", async () => {
    panel(guests("control"));
    await userEvent.click(screen.getByRole("button", { name: "Data" }));
    await userEvent.click(await screen.findByRole("button", { name: /Add collection/ }));
    // Everybody may only open this Site.
    expect(screen.queryByText(CAN)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Add: use" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "view" }));
    expect((await screen.findByText(CAN)).textContent).toBe(
      `If you save this: ${PRINTS("Anyone on the internet")}`,
    );
  });
});

describe("the Events of a Site", () => {
  const events = (graph: ReturnType<typeof graphOf>) =>
    render(
      <CardEvents
        card={graph.cards.get(SITE)!}
        graph={graph}
        viewer={"you" as MemberId}
        now={NOW}
        source={demoEvents(noWait, NOW)}
        refreshKey=""
      />,
    );
  it("say it at the handlers of uploads and of new rows of an open Site", async () => {
    events(graphOf(undefined, true));
    const upload = await screen.findByRole("listitem", { name: "Subscription to site.uploaded" });
    expect(within(upload).getByRole("note").textContent).toBe(SAYS);
    const row = screen.getByRole("listitem", { name: "Subscription to site.submitted" });
    // Everybody may open this Site, and a sign-up takes no more.
    expect(within(row).getByRole("note").textContent).toBe("Anyone on the internet can start this command.");
  });
  it("say nothing at a handler of new rows while strangers add none", async () => {
    events(graphOf({ enabled: true }, true, { guests: { rules: { create: "control" } } }));
    const row = await screen.findByRole("listitem", { name: "Subscription to site.submitted" });
    expect(within(row).queryByRole("note")).toBeNull();
  });
  it("say nothing while only Members upload", async () => {
    events(graphOf());
    const upload = await screen.findByRole("listitem", { name: "Subscription to site.uploaded" });
    await waitFor(() => expect(within(upload).queryByRole("note")).toBeNull());
  });
});

describe("the switch for uploads", () => {
  it("says what strangers can start before somebody turns it on", async () => {
    panel(graphOf({ enabled: false }, true));
    const note = await screen.findByText(CAN);
    expect(note.textContent).toBe(`If you turn this on: ${starts("Anyone who signs in")}`);
  });
  it.each([
    ["uploads are on", { enabled: true }, true],
    ["only control may upload", { enabled: false, create: "control" }, true],
    ["strangers do not get in", { enabled: false }, false],
  ])("says nothing and reads nothing while %s", (_, uploads, strangers) => {
    expect(panel(graphOf(uploads, strangers))).not.toHaveBeenCalled();
    expect(screen.queryByText(CAN)).toBeNull();
  });
});
