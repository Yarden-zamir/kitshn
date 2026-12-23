// The forms say that a stranger can start a command, where an upload to the Site starts one.
import { KERNEL_SETS, buildGraph, cardTarget, type CardId, type MemberId } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CardEvents } from "./CardEvents.tsx";
import { demoGraph } from "./demo.ts";
import { demoEvents } from "./demo-events.ts";
import { withStrangers } from "./demo-visitors.ts";
import type { EventsSource } from "./events.ts";
import { Handlers } from "./UploadStarts.tsx";
import { WireEditor } from "./WireEditor.tsx";

const NOW = Date.now();
const noWait = () => Promise.resolve();
const SITE = "trek-site" as CardId;
const SAYS = "Anyone who signs in can start this command.";
const input = demoGraph(NOW);
/** The demo map, where trek-site takes uploads and `sub-upload` runs a command for each. `uploads`: other rules. */
const graphOf = (uploads?: object, strangers = false) =>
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
                  data: { version: 1, config: { uploads } as never, grantedBy: null },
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
    const note = await screen.findByText(SAYS, { exact: false });
    expect(note.textContent).toContain("~/bin/sort-files");
    expect(note.textContent).toContain("t3 on studio");
    // With view nobody uploads.
    await userEvent.click(
      within(screen.getByRole("group", { name: "Level" })).getByRole("button", { name: /VIEW/ }),
    );
    expect(screen.queryByText(SAYS, { exact: false })).toBeNull();
  });

  it.each([
    ["a Member", "dana", undefined],
    ["uploads that only control may add", KERNEL_SETS.signedIn.name, { enabled: true, create: "control" }],
    ["uploads that are off", KERNEL_SETS.signedIn.name, { enabled: false }],
  ])("says nothing for %s", async (_, who, uploads) => {
    const list = form(undefined, graphOf(uploads));
    await pick(who);
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByText(SAYS, { exact: false })).toBeNull();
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
  it("say it at the handler of an open Site, and not at one for another event", async () => {
    events(graphOf(undefined, true));
    const upload = await screen.findByRole("listitem", { name: "Subscription to site.uploaded" });
    expect(within(upload).getByRole("note").textContent).toBe(SAYS);
    const other = screen.getByRole("listitem", { name: "Subscription to site.submitted" });
    expect(within(other).queryByRole("note")).toBeNull();
  });
  it("say nothing while only Members upload", async () => {
    events(graphOf());
    await screen.findByRole("listitem", { name: "Subscription to site.uploaded" });
    await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
  });
});
