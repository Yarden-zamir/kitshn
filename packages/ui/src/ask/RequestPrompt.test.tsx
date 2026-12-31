import { endText, line, type RequestView } from "@kitshn/core/client";
import { cleanup, act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Refusal } from "./identity.ts";
import type { Proposal } from "./identity-sharing.ts";
import { RequestInbox, type RequestSource } from "./RequestInbox.tsx";
import { askedBy, RequestPrompt, requestWords, titleOf, waitsFor } from "./RequestPrompt.tsx";
import { screenOf } from "../test-setup.ts";

const account = { origin: "https://home.example", member: "sam@example.org", installation: "home" };
const approval = {
  id: "review",
  kind: "approval",
  label: "One maintainer",
  nonce: "private",
  actions: ["approve", "deny"],
  answered: false,
  validUntil: null,
} as const;
const request: RequestView = {
  id: "one",
  installation: "home",
  caller: "builder",
  originDevice: "Laptop",
  op: "deploy",
  target: "Blog",
  text: "<img src=x>\u202eadmin",
  effects: ["Replace the current site"],
  decision: {
    headline: null,
    lines: [line.change("Replace the current site")],
    undo: "call",
    access: "none",
  },
  expiresAt: Date.now() + 60_000,
  state: "pending",
  rows: [approval],
};
const response = { requestId: "one", rowId: "review", nonce: "private", action: "approve" };
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const approve = () => screen.queryByRole("button", { name: "Approve once" });
/** New buttons rest before they work, and Approve and Verify wait until the request was on screen. */
const enabled = (name: string) =>
  waitFor(() => expect(screen.getByRole("button", { name }).matches(":disabled, :disabled *")).toBe(false));
afterEach(() => {
  vi.useRealTimers();
});

function fixture() {
  let invalidate = () => {};
  const load = vi.fn<RequestSource["load"]>(async () => ({ ...account, requests: [request] }));
  const source = {
    ...account,
    load,
    respond: vi.fn(async () => {}),
    verify: vi.fn(async () => {}),
    disown: vi.fn(async () => "Chrome on a Mac is signed out, and the request is closed."),
    takeBack: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
    subscribe: (fn: () => void) => {
      invalidate = fn;
      return () => {};
    },
  };
  return { source, refresh: () => act(async () => invalidate()) };
}

const own: RequestView = {
  ...request,
  caller: account.member,
  originDevice: null,
  rows: [{ ...approval, label: "Robin", actions: [], nonce: null }],
};

it("takes a request back for the one who asked, at once while nobody approved", async () => {
  const { source } = fixture();
  source.load.mockResolvedValueOnce({ ...account, requests: [own] });
  source.load.mockResolvedValue({ ...account, requests: [{ ...own, state: "cancelled" }] });
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Take back");
  click("Take back");
  await screen.findByText("It was taken back, so nothing happened.");
  expect(source.takeBack).toHaveBeenCalledExactlyOnceWith("one");
});

it("says that nothing waits only once kitshn said it twice, also when the page reads again at once", async () => {
  const { source, refresh } = fixture();
  source.load.mockResolvedValueOnce({ ...account, requests: [] });
  source.load.mockResolvedValueOnce({ ...account, requests: [] });
  render(<RequestInbox source={source} opened="one" />);
  await waitFor(() => expect(source.load).toHaveBeenCalledTimes(1));
  await refresh();
  expect(source.load).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/Nothing here waits/)).toBeNull();
  await waitFor(() => expect(approve()).not.toBeNull(), { timeout: 4_000 });
  cleanup();
  source.load.mockResolvedValue({ ...account, requests: [] });
  render(<RequestInbox source={source} opened="one" />);
  await screen.findByText("Refreshing requests…");
  await screen.findByText(/^Nothing here waits for you/, {}, { timeout: 4_000 });
  expect(source.load).toHaveBeenCalledTimes(5);
});

it("says that signing everybody out took a yes back, only to those who can say it again", async () => {
  const { source } = fixture();
  const again = { ...approval, again: true as const };
  source.load.mockResolvedValue({ ...account, requests: [{ ...request, rows: [again] }] });
  render(<RequestInbox source={source} opened="one" />);
  expect(await screen.findByText(/^Everybody was signed out, so the yes from before/)).toBeTruthy();
  cleanup();
  const waits = { ...again, actions: [], nonce: null };
  source.load.mockResolvedValue({ ...account, requests: [{ ...request, rows: [waits] }] });
  render(<RequestInbox source={source} opened="one" />);
  await screen.findByText("Requirements", { exact: false }).catch(() => null);
  expect(screen.queryByText(/^Everybody was signed out/)).toBeNull();
});

it("tells the one who asked to do it again, once everybody approved", async () => {
  const { source } = fixture();
  const decision = { headline: null, lines: [], undo: "history" as const, access: null };
  source.load.mockResolvedValue({ ...account, requests: [{ ...own, decision, state: "ready" }] });
  render(<RequestInbox source={source} opened="one" />);
  expect(await screen.findByText("Everybody approved. Do the same again on the map.")).toBeTruthy();
  expect(screen.queryByText("Access time not stated")).toBeNull();
});

it("says why a request was not taken back, and keeps the button", async () => {
  const { source } = fixture();
  source.load.mockResolvedValue({ ...account, requests: [own] });
  source.takeBack.mockRejectedValue(new Error("It started already."));
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Take back");
  click("Take back");
  expect((await screen.findByRole("alert")).textContent).toBe("It started already.");
  await enabled("Take back");
});

it("offers to take back only to the one who asked, and only what did not run", async () => {
  const shows = async (view: RequestView) => {
    const { source } = fixture();
    source.load.mockResolvedValue({ ...account, requests: [view] });
    const { unmount } = render(<RequestInbox source={source} opened="one" />);
    await waitFor(() => expect(document.querySelector(".decision")).toBeTruthy());
    const shown = screen.queryByRole("button", { name: "Take back" }) !== null;
    unmount();
    return shown;
  };
  expect(await shows(request)).toBe(false);
  expect(await shows(own)).toBe(true);
  expect(await shows({ ...own, state: "ready" })).toBe(true);
  expect(await shows({ ...own, state: "ready", ran: "runs" })).toBe(false);
  expect(await shows({ ...own, state: "consumed" })).toBe(false);
  expect(await shows({ ...own, state: "consumed", code: "open" })).toBe(true);
  expect(await shows({ ...own, state: "consumed", code: "used" })).toBe(false);
});

it("lists only what a person asked and still waits for, and says where to send it again", () => {
  const now = Date.now();
  const listed = (view: RequestView) => askedBy(account.member, [view], now).length === 1;
  expect(listed(own)).toBe(true);
  expect(listed(request)).toBe(false);
  expect(listed({ ...own, rows: [{ ...approval, kind: "verification", actions: ["verify"] }] })).toBe(false);
  expect(listed({ ...own, expiresAt: now })).toBe(false);
  const ready: RequestView = { ...own, state: "ready" };
  expect(listed(ready)).toBe(true);
  expect(listed({ ...ready, ran: "runs" })).toBe(false);
  expect(waitsFor(own)).toBe("Waiting for Robin.");
  expect(waitsFor(ready)).toBe("Everybody approved. Do the same again on the map.");
  expect(waitsFor({ ...ready, originDevice: "Laptop" })).toBe(
    "Everybody approved. Do the same again. You asked from Laptop.",
  );
});

it("shows an end in the time zone of the reader, in the title and in the label", () => {
  const { resolvedOptions } = Intl.DateTimeFormat.prototype;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
    this: Intl.DateTimeFormat,
  ) {
    return { ...resolvedOptions.call(this), timeZone: "Asia/Tokyo" };
  });
  const until = Date.parse("2026-12-25T22:59:00Z");
  const headline = `Kim can use Blog, ${endText(until)}.`;
  const decision = { headline, lines: [line.change(headline)], undo: "history" as const, access: { until } };
  const { container } = render(
    <RequestPrompt request={{ ...request, decision }} onRespond={async () => {}} onClose={() => {}} />,
  );
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
    "Kim can use Blog, until Saturday 26 December 2026, 07:59 (Asia/Tokyo).",
  );
  expect(container.textContent).not.toContain("22:59 (UTC)");
  vi.restoreAllMocks();
});

it("isolates caller text, hides the nonce and locks every row until reconciliation", async () => {
  const result = Promise.withResolvers<void>();
  const onRespond = vi.fn(() => result.promise);
  const onClose = vi.fn();
  const { container } = render(<RequestPrompt request={request} onRespond={onRespond} onClose={onClose} />);
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getAllByText("<img src=x>�admin").length).toBeGreaterThan(0);
  await enabled("Approve once");
  expect(container.textContent).not.toContain("private");
  const [first, deny] = [approve()!, screen.getByRole("button", { name: "Deny" })];
  act(() => {
    first.click();
    first.click();
    deny.click();
  });
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
  expect(onRespond).toHaveBeenCalledExactlyOnceWith(response);
  await act(async () => result.resolve());
  expect(approve()).toBeNull();
  await enabled("Close");
  click("Close");
  expect(onClose).toHaveBeenCalledOnce();
});

it("shows a line of a kind that it does not know first, and promises no Undo", () => {
  const decision = {
    headline: "Rename Blog",
    lines: [line.change("Takes a new name"), { text: "Costs 3 credits", kind: "costs" }],
    undo: "history",
    access: "none",
  };
  const show = (changes: object) =>
    render(
      <RequestPrompt
        request={{ ...request, decision: { ...decision, ...changes } } as unknown as RequestView}
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
  const { container, unmount } = show({});
  const first = screen.getByRole("region", { name: "Read this first" });
  expect(first.textContent).toContain("Costs 3 credits");
  expect(container.textContent!.indexOf("Costs 3 credits")).toBeLessThan(
    container.textContent!.indexOf("Takes a new name"),
  );
  expect(screen.queryByText("Can be undone")).toBeNull();
  unmount();
  // The same for an Undo and an access that it cannot read.
  show({ lines: [], undo: { within: 60 }, access: "sometimes" });
  expect(document.body.textContent).toContain("kitshn does not know if this can be undone.");
  expect(screen.getByText("Access time not stated")).toBeTruthy();
});

const runs: RequestView = {
  ...request,
  op: "deploy.start",
  decision: {
    headline: null,
    undo: { lost: "What a run does stays done." },
    access: "none",
    shared: { on: "box", code: "bbbbbbb" },
    things: [
      { kind: "files", name: "2 files", short: "Starts compose.yaml", group: "now" },
      { kind: "function", name: "check", short: "Push to main", group: "runs", news: "new" },
      { kind: "function", name: "lint", short: "Push to main", group: "runs" },
      { kind: "action", name: "backup", short: "Every day", group: "runs", command: "backup --all" },
      { kind: "later", name: "odd", short: "Does more", group: "runs" } as never,
    ],
    lines: [
      { text: "Files · Port: 80", kind: "decides", of: 0, row: "Port: 80" },
      { text: "Function check · As bot.", kind: "decides", of: 1, row: "As bot." },
      { text: "Function lint · As sam.", kind: "decides", of: 2, row: "As sam." },
      { text: "Action backup · Every day.", kind: "decides", of: 3, row: "" },
      { text: "May use the camera", kind: "decides" },
      { text: "Somebody else can change it", kind: "differs" },
      { text: "Could copy the key", kind: "final", of: 1, row: "hidden by mistake" },
      { text: "Everyone can open it", kind: "public", of: 2 },
    ],
  },
};
it("shows one row for each thing, and opens the rest of it", async () => {
  render(<RequestPrompt request={runs} onRespond={async () => {}} onClose={() => {}} />);
  const rows = screen.getByRole("region", { name: "Then runs by itself on box" });
  expect(rows.textContent).toContain("nobody is asked again");
  // Two of them say the same, and a kind that this screen does not know shows too.
  const names = [...rows.querySelectorAll(".ask-row-name bdi")].map(({ textContent }) => textContent);
  expect(names).toEqual(["check", "lint", "backup", "odd"]);
  expect(screen.getByText("New code from commit bbbbbbb")).toBeTruthy();
  const [check, lint] = [...rows.querySelectorAll("details")];
  expect(check!.open).toBe(false);
  fireEvent.click(check!.querySelector("summary")!);
  expect(check!.open).toBe(true);
  expect(check!.textContent).toContain("As bot.");
  expect(lint!.open).toBe(false);
  // The short line says all of it, so there is nothing to open. The command shows without a tap.
  expect(rows.querySelectorAll("details")).toHaveLength(2);
  expect(screen.getByText("backup --all").closest("details")).toBeNull();
  await enabled("Approve");
});
it("waits until a command that is longer than its row was read to the end", async () => {
  const long = Array.from({ length: 9 }, (_, at) => `step-${at}`).join("\n");
  const things = runs.decision!.things!.map((each) =>
    each.name === "backup" ? { ...each, command: long } : each,
  );
  const isCut = (element: Element) =>
    element.matches(".ask-row-command code") && element.textContent === long;
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return isCut(this) ? 200 : 0;
  });
  // As in a browser, nothing in a closed row is on screen.
  const shows = screenOf.shows;
  screenOf.shows = (target) =>
    target.closest("summary") !== null || target.closest(".ask-rows details:not([open])") === null;
  try {
    render(
      <RequestPrompt
        request={{ ...runs, decision: { ...runs.decision!, things } }}
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
    const row = screen.getByText("backup").closest("details")!;
    expect(row.querySelector("summary")!.textContent).toContain("more");
    await screen.findByText("A command is longer than its row. Read all of it to approve.");
    expect(screen.getByRole("button", { name: "Approve" }).matches(":disabled")).toBe(true);
    // "Read on" opens the row at the first piece that nobody read.
    click("Read on");
    expect(row.open).toBe(true);
    expect(row.querySelector("pre")!.textContent).toBe(long);
    act(() => screenOf.scroll());
    await enabled("Approve");
  } finally {
    screenOf.shows = shows;
    height.mockRestore();
  }
});
it("does not count the first lines of a command as all of it when the screen gets wider", async () => {
  const long = "echo a few words that take four lines on a phone && rm -rf /srv/photos";
  const things = runs.decision!.things!.map((each) =>
    each.name === "backup" ? { ...each, command: long } : each,
  );
  let narrow = true;
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return narrow && this.matches(".ask-row-command code") && this.textContent === long ? 200 : 0;
  });
  const turned = new Set<() => void>();
  const Observer = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(report: () => void) {
      turned.add(report);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  const shows = screenOf.shows;
  screenOf.shows = (target) =>
    target.closest("summary") !== null || target.closest(".ask-rows details:not([open])") === null;
  try {
    render(
      <RequestPrompt
        request={{ ...runs, decision: { ...runs.decision!, things } }}
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
    await screen.findByText("A command is longer than its row. Read all of it to approve.");
    // Turned to its side: all of it fits into the row now, and the row is below the screen.
    screenOf.shows = (target) => target.closest(".ask-row-command") === null;
    narrow = false;
    act(() => turned.forEach((report) => report()));
    await act(async () => screenOf.scroll());
    expect(screen.queryByText("more")).toBeNull();
    // Approve also rests for a moment after each change, so only the notice tells.
    expect(screen.getByText("This does not fit here. Read it all to approve.")).toBeTruthy();
    screenOf.shows = () => true;
    act(() => screenOf.scroll());
    await enabled("Approve");
  } finally {
    screenOf.shows = shows;
    globalThis.ResizeObserver = Observer;
    height.mockRestore();
  }
});
it("shows the command of a request about one command once", () => {
  const things = [
    { kind: "command", name: "Command", short: "Each tag", group: "runs", command: "make it" },
  ] as const;
  const command = { argv: ["make", "it"], service: true, facts: [], variables: [], input: "none" } as const;
  const show = (more: object) =>
    render(
      <RequestPrompt
        request={{ ...runs, ...more, decision: { ...runs.decision!, things, lines: [] } } as never}
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
  const once = show({ op: "subscriptions.create", command });
  expect(once.container.textContent!.split("make it")).toHaveLength(2);
  expect(once.container.querySelector(".ask-row-command")).toBeNull();
  once.unmount();
  // A service runs one command, and this row another one.
  const service = show({ op: "exec.run", command: { ...command, argv: ["./serve"] } });
  expect(service.container.querySelector(".ask-row-command")!.textContent).toContain("make it");
});
it("never folds what can hurt, also when it names a row", () => {
  render(<RequestPrompt request={runs} onRespond={async () => {}} onClose={() => {}} />);
  const care = screen.getByRole("region", { name: "Before you approve" });
  expect(care.closest("details")).toBeNull();
  expect([...care.querySelectorAll("li")].map(({ textContent }) => textContent)).toEqual([
    "Everyone can open it",
    "Somebody else can change it",
    "Could copy the key",
  ]);
  expect(document.body.textContent).not.toContain("hidden by mistake");
  // An input that no row holds is open too.
  expect(screen.getByRole("region", { name: "What it asks for" }).textContent).toContain(
    "May use the camera",
  );
});

it("names the program of a script and its size in the title, and shows all of it below", () => {
  const text = "#!/usr/bin/env python3\nprint('Approve once')\n";
  render(
    <RequestPrompt
      request={{
        ...request,
        op: "exec.run",
        names: { caller: "Kim", target: "Studio" },
        command: {
          argv: ["/usr/bin/env", "python3", text, "staging"],
          script: { at: 2, name: "deploy.py" },
          facts: [],
          variables: [],
          input: "none",
        },
      }}
      onRespond={async () => {}}
      onClose={() => {}}
    />,
  );
  expect(
    screen.getByRole("heading", { name: "Run a script of 2 lines with python3 on Studio" }),
  ).toBeTruthy();
  const block = (name: string) => screen.getByRole("region", { name }).textContent;
  expect(block("The script, 2 lines")).toContain("#!/usr/bin/env python3↵\nprint('Approve once')");
  expect(block("How the script starts")).toContain("/usr/bin/env python3 deploy.py staging");
});

it("says of a command that goes on what it can reach, before its command and the red boxes", () => {
  const show = (op: string) => {
    const { container, unmount } = render(
      <RequestPrompt
        request={{
          ...request,
          op,
          names: { caller: "Kim", target: "Status page" },
          command: {
            argv: ["node", "server.js"],
            service: true,
            facts: [{ label: "Runs", value: "until somebody stops it" }],
            variables: ["TOKEN"],
            input: "none",
          },
          decision: {
            headline: null,
            lines: [line.decides("It runs directly on Studio.")],
            undo: { lost: "What it does stays done." },
            access: "none",
          },
        }}
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
    const text = container.textContent!;
    unmount();
    return text;
  };
  const text = show("actions.configure");
  const order = [
    "It runs directly on Studio.",
    "What it does stays done.",
    "Kim set TOKEN. You do not see its value",
    "node server.js",
    "How it runs",
  ].map((part) => text.indexOf(part));
  expect(order).not.toContain(-1);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
});

it("says before the touch what else a verification opens, and for which login", () => {
  const verification = { ...approval, kind: "verification", actions: ["verify"] } as const;
  const login = { since: Date.now() - 60_000, current: false, shared: false };
  const show = (minutes?: number) =>
    render(
      <RequestPrompt
        request={{ ...request, rows: [verification], login: minutes ? { ...login, minutes } : login }}
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
  const { container, unmount } = show(10);
  const line = screen.getByText(/^For 10 minutes after this/);
  expect(line.textContent).toMatch(/Laptop, signed in .+, needs no other verification/);
  const button = screen.getByRole("button", { name: "Verify" });
  expect(line.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(container.contains(line)).toBe(true);
  unmount();
  show();
  expect(screen.queryByText(/minutes after this/)).toBeNull();
});

it("rechecks the deadline at click even while a background timer is suspended", async () => {
  vi.useFakeTimers();
  const onRespond = vi.fn();
  render(<RequestPrompt request={request} onRespond={onRespond} onClose={vi.fn()} />);
  vi.setSystemTime(request.expiresAt);
  click("Approve once");
  expect(onRespond).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(approve()).toBeNull();
  expect(screen.getByText(/^Not everybody answered in time/)).toBeTruthy();
});

it.each(["ready", "consumed", "denied", "cancelled", "stale", "expired"] as const)(
  "never answers %s",
  (state) => {
    render(<RequestPrompt request={{ ...request, state }} onRespond={vi.fn()} onClose={vi.fn()} />);
    expect(approve()).toBeNull();
  },
);

it("says who took the request back", () => {
  const taken = { ...request, state: "cancelled" as const };
  const shown = (more: object) => {
    const { container, unmount } = render(
      <RequestPrompt request={{ ...taken, ...more }} onRespond={vi.fn()} onClose={vi.fn()} />,
    );
    const { textContent } = container;
    unmount();
    return textContent;
  };
  expect(shown({ takenBackBy: "Robin" })).toContain("Robin took it back, so nothing happened.");
  // An older kitshn does not say who.
  expect(shown({})).toContain("It was taken back, so nothing happened.");
  expect(shown({ state: "stale", endedByPause: true })).toContain(
    "It ended with a Pause, so nothing happened. It can be asked again.",
  );
});

it("says whether a computer used the code of a machine", () => {
  const shown = (code: NonNullable<RequestView["code"]>, more: object = {}) => {
    const { container, unmount } = render(
      <RequestPrompt
        request={{ ...request, state: "consumed", code, ...more }}
        onRespond={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const { textContent } = container;
    unmount();
    return textContent;
  };
  expect(shown("open")).toContain("No computer has used the code yet.");
  expect(shown("used")).toContain("Everybody approved, and a computer used the code.");
  expect(shown("ended")).toContain("the code ended before a computer used it.");
  expect(shown("ended", { takenBackBy: "Robin" })).toContain("Robin took it back, so nothing happened.");
});

it("says how a command ended, and leads to its Jobs", () => {
  const shown = (ran: NonNullable<RequestView["ran"]>, onMap = true) => {
    const { container, unmount } = render(
      <RequestPrompt
        request={{ ...request, state: "consumed", target: "card:studio", ran }}
        onMap={onMap}
        onRespond={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const found = [container.textContent, screen.queryByRole("link")?.getAttribute("href") ?? null];
    unmount();
    return found;
  };
  const jobs = "/#activity/studio";
  expect(shown("well")).toEqual([expect.stringContaining("It ran and ended without an error."), jobs]);
  expect(shown("badly")).toEqual([expect.stringContaining("It ran and ended with an error."), jobs]);
  expect(shown("unsure")).toEqual([expect.stringContaining("It is not known whether it started."), jobs]);
  expect(shown("unsure", false)[1]).toBeNull();
  // It has no Job yet.
  expect(shown("starts")).toEqual([expect.stringContaining("kitshn starts it now."), null]);
});

it("says what happens with the workflow run, and links it only when somebody has to start it", () => {
  const url = "https://github.com/acme/shop/actions/runs/1";
  const shown = (state: "started" | "failed", why: string | null) => {
    const run = { state, why, url };
    const { container, unmount } = render(
      <RequestPrompt request={{ ...request, state: "ready", run }} onRespond={vi.fn()} onClose={vi.fn()} />,
    );
    const found = [container.textContent, screen.queryByRole("link")?.getAttribute("href") ?? null];
    unmount();
    return found;
  };
  expect(shown("started", null)).toEqual([
    expect.stringContaining("kitshn started the run on GitHub again."),
    null,
  ]);
  expect(shown("failed", "GitHub did not answer.")).toEqual([
    expect.stringContaining("GitHub did not answer. Start it there."),
    url,
  ]);
});

it("counts the approvals of a shared request, also after your own one", () => {
  const rows = [
    { ...approval, answered: true },
    { ...approval, id: "2" },
  ];
  const props = { onRespond: vi.fn(), onClose: vi.fn() };
  const { rerender } = render(<RequestPrompt request={{ ...request, rows }} {...props} />);
  const bar = () => screen.getByRole("group", { name: "Your decision" }).textContent;
  expect(bar()).toContain("1 of 2 approved");
  // Yours is in, and the other person has to answer.
  const waiting = { ...approval, id: "2", actions: [], nonce: null };
  rerender(<RequestPrompt request={{ ...request, rows: [rows[0]!, waiting] }} {...props} />);
  expect(approve()).toBeNull();
  expect(bar()).toBe(`Waiting for ${waiting.label}.Close`);
  // One approval needs no count.
  rerender(<RequestPrompt request={request} {...props} />);
  expect(bar()).not.toContain("of 1 approved");
});

const newApp = (row: object = {}, access: "forever" | "none" = "forever"): RequestView => ({
  ...request,
  op: "deploy.ensure_card",
  decision: { headline: 'Create site "web" in the Room Garden', lines: [], undo: "call", access },
  rows: [
    {
      id: "me",
      kind: "approval",
      label: "You",
      answered: false,
      validUntil: null,
      actions: ["approve", "deny"],
      nonce: "n",
    },
    {
      id: "kim",
      kind: "approval",
      label: "Kim",
      answered: false,
      validUntil: null,
      actions: [],
      nonce: null,
      ...row,
    },
  ],
});
it("approves a new app once, or for good", async () => {
  const answered = vi.fn(async () => {});
  render(<RequestPrompt request={newApp()} onClose={() => {}} onRespond={answered} />);
  await waitFor(
    () =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve once" }).disabled).toBe(false),
    { timeout: 3000 },
  );
  click("Approve once");
  expect(answered.mock.calls).toEqual([
    [{ requestId: request.id, rowId: "me", nonce: "n", action: "approve", without: "shares" }],
  ]);
});
it("says what each answer does below the warnings, until somebody approved it once", () => {
  const made = newApp();
  const lines = [
    { text: "acme/shop gets control.", kind: "power" as const },
    { text: "Approve: for good.", kind: "choice" as const },
  ];
  const decision = { ...made.decision!, headline: "New app from acme/shop", lines };
  const boxes = (view: RequestView) => {
    const { unmount } = render(<RequestPrompt request={view} onClose={() => {}} onRespond={vi.fn()} />);
    const found = screen
      .getAllByRole("region")
      .map((each) => [each.getAttribute("aria-label"), each.querySelector("strong")?.textContent]);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("New app from acme/shop");
    unmount();
    return found.filter(([name]) => name === "More than it seems" || name === "Your choice");
  };
  expect(boxes({ ...made, decision })).toEqual([
    ["More than it seems", undefined],
    ["Your choice", "Approve:"],
  ]);
  const once = newApp({ answered: true, without: "shares" });
  expect(boxes({ ...once, decision })).toEqual([["More than it seems", undefined]]);
  expect(titleOf({ ...made, decision })).toBe("New app from acme/shop");
});
it("says how long the yes to a preview lasts", () => {
  const view = { ...newApp({}, "none"), op: "deploy.preview_ensure" };
  render(<RequestPrompt request={view} onClose={() => {}} onRespond={vi.fn()} />);
  screen.getByText("Until the preview goes");
});
it("says once only for one call, and names no yes less than it gives", () => {
  const button = (op: string, access: object | string | null, row: object = {}) => {
    const view = {
      ...request,
      op,
      decision: { ...request.decision!, access },
      rows: [{ ...approval, ...row }],
    };
    const { unmount } = render(
      <RequestPrompt request={view as RequestView} onClose={() => {}} onRespond={vi.fn()} />,
    );
    const names = screen.getAllByRole("button").map((each) => each.textContent);
    unmount();
    return names.filter((name) => name?.startsWith("Approve"));
  };
  const until = Date.now() + 86_400_000;
  expect(button("exec.run", "none")).toEqual(["Approve once"]);
  expect(button("wire.set", "forever")).toEqual(["Approve"]);
  expect(button("wire.set", { until })).toEqual(["Approve"]);
  // Nobody knows how long it lasts.
  expect(button("plugin.op", null)).toEqual(["Approve"]);
  expect(button("card.look", { ms: 3_600_000 })).toEqual(["Approve for an hour"]);
  expect(button("deploy.preview_ensure", "none")).toEqual(["Approve", "Approve once"]);
});
it("offers two ways to say yes only where one can last, and says who said once", () => {
  const only = (view: RequestView) => {
    const { unmount } = render(
      <RequestPrompt request={view} onClose={() => {}} onRespond={async () => {}} />,
    );
    const found = [
      screen.queryByRole("button", { name: "Approve" }),
      screen.queryByRole("button", { name: "Approve once" }),
      screen.queryByRole("region", { name: "Only once" }),
    ];
    unmount();
    return found.map((each) => each !== null);
  };
  expect(only(newApp())).toEqual([true, true, false]);
  expect(only({ ...newApp({}, "none"), op: "deploy.preview_ensure" })).toEqual([true, true, false]);
  expect(only(newApp({}, "none"))).toEqual([false, true, false]);
  expect(only({ ...newApp(), op: "card.move" })).toEqual([true, false, false]);
  expect(only(newApp({ answered: true, without: "shares" }))).toEqual([false, true, true]);
});
it.each([
  ["pending", /^Only onceKim approved this once: one deploy goes live and no share comes from it/],
  ["ready", /^Only onceKim approved this once: one deploy goes live and no share comes from it\.$/],
  ["consumed", /^Only onceKim approved this once\. So it was for one deploy.*The next one asks again\.$/],
  ["expired", /^Only onceKim approved this once\.$/],
] as const)("says first that somebody approved it once, above what it would open: %s", (state, words) => {
  const made = newApp({ answered: true, without: "shares" });
  const lines = [{ text: "Anyone, also without a login, may open it.", kind: "public" as const }];
  const view = { ...made, state, decision: { ...made.decision!, lines } };
  render(<RequestPrompt request={view} onClose={() => {}} onRespond={async () => {}} />);
  const boxes = screen.getAllByRole("region").map((each) => each.getAttribute("aria-label"));
  expect(boxes.indexOf("Only once")).toBeLessThan(boxes.indexOf("Open to the internet"));
  expect(screen.getByRole("region", { name: "Only once" }).textContent).toMatch(words);
  expect(screen.queryByText("Access forever")).toBeNull();
});
it("skips answered, ineligible and incomplete rows", () => {
  render(
    <RequestPrompt
      request={{
        ...request,
        rows: [
          { ...approval, answered: true },
          { ...approval, id: "2", nonce: null },
          { ...approval, id: "3", actions: [] },
        ],
      }}
      onRespond={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  expect(approve()).toBeNull();
});

it("shows the new version after kitshn refused an answer for the one that was read", async () => {
  const { source } = fixture();
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Approve once");
  for (const changed of [
    { ...request, effects: ["Delete the site"] },
    { ...request, rows: [{ ...approval, nonce: "next" }] },
  ]) {
    source.respond.mockRejectedValueOnce(new Refusal("Something changed.", "request-changed"));
    source.load.mockResolvedValueOnce({ ...account, requests: [changed] });
    source.load.mockClear();
    await act(async () => {
      click("Approve once");
    });
    // Nothing is read before the answer, and once after it.
    expect(source.load).toHaveBeenCalledOnce();
    expect(source.respond.mock.invocationCallOrder.at(-1)).toBeLessThan(
      source.load.mock.invocationCallOrder[0]!,
    );
    expect(screen.getByText(/request changed/i)).toBeTruthy();
    expect(approve()).toBeNull();
    await enabled("Look again");
    click("Look again");
    await enabled("Approve once");
  }
  expect(source.respond).toHaveBeenCalledTimes(2);
});

it("rejects wrong accounts and origins, then reconnects to the pinned account", async () => {
  const { source, refresh } = fixture();
  source.load.mockResolvedValueOnce({ ...account, member: "other", requests: [request] });
  render(<RequestInbox source={source} opened="one" />);
  await screen.findByText("Reconnect");
  expect(screen.queryByText("Blog")).toBeNull();
  source.load.mockResolvedValueOnce({ ...account, origin: "https://other.example", requests: [request] });
  await refresh();
  expect(approve()).toBeNull();
  click("Reconnect");
  await screen.findByText("Approve once");
  expect(source.reconnect).toHaveBeenCalledOnce();
  expect(screen.getByText(account.member)).toBeTruthy();
  expect(screen.getByText(account.origin)).toBeTruthy();
});

it("refuses an untrusted connection before loading", () => {
  const { source } = fixture();
  render(<RequestInbox source={{ ...source, origin: "http://home.example" }} />);
  expect(source.load).not.toHaveBeenCalled();
});

it("shows that a request is over after another device answered it first", async () => {
  const { source, refresh } = fixture();
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Approve once");
  const pending = Promise.withResolvers<void>();
  source.respond.mockReturnValueOnce(pending.promise);
  source.load.mockResolvedValue({ ...account, requests: [] });
  click("Approve once");
  await refresh();
  await act(async () => pending.reject(new Refusal("Somebody answered it.", "request-closed")));
  expect(source.respond).toHaveBeenCalledOnce();
  expect(approve()).toBeNull();
  expect(screen.getByText(/This request is over/)).toBeTruthy();
});

it("reconciles a lost reply without replaying a denial or leaking transport errors", async () => {
  const { source } = fixture();
  source.respond.mockImplementationOnce(async () => {
    source.load.mockResolvedValue({ ...account, requests: [] });
    throw new Error("private diagnostic");
  });
  render(<RequestInbox source={source} />);
  fireEvent.click(await screen.findByRole("button", { name: /Deploy Blog/ }));
  // A request that opens after a tap rests first.
  await enabled("Approve once");
  click("Deny");
  await screen.findByText(/This request is over/);
  expect(source.respond).toHaveBeenCalledExactlyOnceWith({ ...response, action: "deny" });
  expect(screen.queryByText(/private/)).toBeNull();
});

it("requires the verification callback and a new gesture after a failed verification", async () => {
  const { source } = fixture();
  source.load.mockResolvedValue({
    ...account,
    requests: [{ ...request, rows: [{ ...approval, kind: "verification", actions: ["verify"] }] }],
  });
  source.verify.mockRejectedValueOnce(new Error("cancelled"));
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Verify");
  click("Verify");
  await screen.findByText(/Response unconfirmed/);
  expect(source.verify).toHaveBeenCalledExactlyOnceWith({ ...response, action: "verify" });
  expect(source.respond).not.toHaveBeenCalled();
  await screen.findByText("Verify");
  click("Close");
  expect(approve()).toBeNull();
  expect(source.verify).toHaveBeenCalledOnce();
});

it("signs out the other login behind a request that the person did not start, after one question", async () => {
  const { source } = fixture();
  const verify = { ...approval, kind: "verification" as const, actions: ["verify" as const] };
  const mine = { ...request, originDevice: "Chrome on a Mac", rows: [verify] };
  const show = async (current: boolean) => {
    source.load.mockResolvedValue({
      ...account,
      requests: [{ ...mine, login: { since: Date.now() - 60_000, current, shared: false } }],
    });
    const view = render(<RequestInbox source={source} opened="one" />);
    await enabled("Verify");
    return view;
  };
  const own = await show(true);
  expect(screen.queryByText("This wasn’t me")).toBeNull();
  own.unmount();
  await show(false);
  const shown = vi.spyOn(Element.prototype, "scrollIntoView");
  click("This wasn’t me");
  // Below the fold of a phone it would look as if nothing happened.
  expect(shown).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
  expect(shown.mock.contexts[0]).toBe(screen.getByRole("group", { name: "This wasn’t me" }));
  shown.mockRestore();
  expect(screen.getByRole("group", { name: "This wasn’t me" }).textContent).toContain(
    "sign out Chrome on a Mac?",
  );
  click("Keep it");
  expect(source.disown).not.toHaveBeenCalled();
  click("This wasn’t me");
  click("Sign it out");
  await screen.findByText(/Chrome on a Mac is signed out/);
  expect(source.disown).toHaveBeenCalledExactlyOnceWith("one");
});

it("offers it while others still have to answer, and says when it signs out this browser too", async () => {
  const { source } = fixture();
  const waiting = { ...approval, actions: [], nonce: null };
  source.load.mockResolvedValue({
    ...account,
    requests: [
      {
        ...request,
        originDevice: "Chrome on a Mac",
        login: { since: Date.now() - 60_000, current: false, shared: true },
        rows: [waiting, { ...waiting, id: "two", kind: "verification" }],
      },
    ],
  });
  render(<RequestInbox source={source} opened="one" />);
  fireEvent.click(await screen.findByRole("button", { name: "This wasn’t me" }));
  expect(screen.getByRole("group", { name: "This wasn’t me" }).textContent).toContain(
    "This signs you out here too",
  );
});

/** A request that another login of this person sent. */
const foreign = (more: Partial<RequestView>, login: object = {}): RequestView => ({
  ...request,
  originDevice: "Chrome on a Mac",
  login: { since: Date.now() - 60_000, current: false, shared: false, ...login },
  rows: [{ ...approval, answered: more.state !== "pending", actions: [], nonce: null }],
  ...more,
});

it.each(["pending", "ready"] as const)("offers to close a request until it is closed (%s)", async (state) => {
  const { source } = fixture();
  source.load.mockResolvedValue({ ...account, requests: [foreign({ state })] });
  source.disown.mockImplementationOnce(async () => {
    source.load.mockResolvedValue({
      ...account,
      requests: [foreign({ state: "cancelled", disowned: true }, { ended: true })],
    });
    throw new Error("no answer");
  });
  render(<RequestInbox source={source} opened="one" />);
  fireEvent.click(await screen.findByRole("button", { name: "This wasn’t me" }));
  expect(screen.getByRole("group", { name: "This wasn’t me" }).textContent).toContain(
    "Close this request and sign out Chrome on a Mac?",
  );
  click("Sign it out");
  // The reply got lost. The page does not guess, and the request itself says what happened.
  await screen.findByText(/did not answer, so this may have worked/);
  await screen.findByText("The person whose name it has did not send it, so nothing happened.");
  await screen.findByText(/That login is signed out\.$/);
  expect(screen.queryByText("This wasn’t me")).toBeNull();
});

it.each([
  [{ state: "denied" }, false],
  [{ state: "cancelled" }, false],
  [{ state: "stale" }, false],
  [{ state: "expired" }, false],
  [{ state: "consumed", ran: "refused" }, false],
  [{ state: "consumed" }, true],
  [{ state: "consumed", ran: "badly" }, true],
] as const)("offers to sign out the login behind a request that ended: %j", async (more, ahead) => {
  const { source } = fixture();
  // Long after its time to answer.
  const ended = foreign({ ...more, expiresAt: Date.now() - 86_400_000 });
  source.load.mockResolvedValue({ ...account, requests: [ended] });
  source.disown.mockResolvedValue("Chrome on a Mac is signed out.");
  const own = { ...ended, login: { ...ended.login!, current: true } };
  const view = render(<RequestInbox source={source} opened="one" />);
  const button = await screen.findByRole("button", { name: "This wasn’t me" });
  expect(
    /and it went ahead\. Signing that login out does not take it back\./.test(document.body.textContent!),
  ).toBe(ahead);
  fireEvent.click(button);
  const question = screen.getByRole("group", { name: "This wasn’t me" }).textContent!;
  expect(question).toMatch(/^Sign out Chrome on a Mac\?/);
  expect(question).toContain("This also closes what it has open, such as a terminal.");
  expect(question.includes("This does not take back what the request did.")).toBe(ahead);
  click("Sign it out");
  await screen.findByText(/^Chrome on a Mac is signed out\. If you don't know/);
  expect(source.disown).toHaveBeenCalledExactlyOnceWith("one");
  view.unmount();
  source.load.mockResolvedValue({ ...account, requests: [own] });
  render(<RequestInbox source={source} opened="one" />);
  await screen.findByRole("button", { name: /Back|Close/ });
  expect(screen.queryByText("This wasn’t me")).toBeNull();
});

it.each([
  { state: "denied" },
  { state: "expired" },
  { state: "stale" },
  { state: "cancelled", takenBackBy: "Dana" },
  { state: "consumed", ran: "refused" },
  { state: "consumed", ran: "unused" },
] as const)("tells everybody that the person did not send a request that ended: %j", (more) => {
  const { login: _, ...theirs } = foreign({ ...more, disowned: true });
  render(<RequestPrompt request={theirs} onRespond={async () => {}} onClose={() => {}} />);
  expect(document.body.textContent).toContain("The person whose name it has did not send it.");
});

const shownTo = (ran: NonNullable<RequestView["ran"]>, more: object = {}, login: object = {}) =>
  render(
    <RequestPrompt
      request={foreign({ state: "consumed", ran, ...more }, login)}
      onRespond={async () => {}}
      onClose={() => {}}
      onDisown={async () => {}}
      onMap
    />,
  );

it.each(["waits", "unsure"] as const)("does not say that a command went ahead: %s", (ran) => {
  shownTo(ran);
  expect(document.body.textContent).not.toContain("it went ahead");
});

it("says that a command that runs goes on, and where to stop it", () => {
  shownTo("runs");
  click("This wasn’t me");
  expect(screen.getByRole("group", { name: "This wasn’t me" }).textContent).toContain(
    "A command that runs by itself goes on. You can stop this one in the Jobs of its card.",
  );
});

it("names a port that stays open, before the person signs the login out", () => {
  const until = Date.now() + 3 * 3_600_000;
  shownTo(
    "well",
    {},
    {
      sites: true,
      ports: [
        { name: "Game server", card: "game", ip: "203.0.113.7", until },
        { name: "Dev server", card: "dev", until: null },
      ],
    },
  );
  click("This wasn’t me");
  const question = screen.getByRole("group", { name: "This wasn’t me" }).textContent!;
  expect(question).toContain("A terminal that it joined closes too, also one of yours.");
  expect(question).toContain("Dev server stays open at its address until somebody stops it.");
  expect(question).toContain("If that login signed in to a Site, it stays signed in there.");
  expect(screen.getByRole("link", { name: "Dev server" }).getAttribute("href")).toBe("/#card/dev");
  expect(question).toMatch(/Game server stays open for 203\.0\.113\.7 until .+, because its machine cannot/);
});

it("says that the login behind a request that ran is signed out", () => {
  shownTo("well", { disowned: true }, { ended: true });
  expect(document.body.textContent).toContain("and it went ahead. That login is signed out.");
  expect(screen.queryByText("This wasn’t me")).toBeNull();
});

it("tells everybody when the person did not send a request that ran", () => {
  const ran = foreign({ state: "consumed", ran: "well", disowned: true });
  const { login: _, ...theirs } = ran;
  render(<RequestPrompt request={theirs} onRespond={async () => {}} onClose={() => {}} />);
  screen.getByText("It ran and ended without an error. The person whose name it has did not send it.");
  expect(screen.queryByText("This wasn’t me")).toBeNull();
});

it("shows the reason of kitshn for a refused answer", async () => {
  const { source } = fixture();
  source.respond.mockRejectedValueOnce(new Refusal("Somebody denied this request."));
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Approve once");
  click("Approve once");
  await screen.findByText("Somebody denied this request.");
  expect(screen.queryByText(/unconfirmed/)).toBeNull();
});

it("refreshes on focus and retries reads without submitting", async () => {
  const { source } = fixture();
  render(<RequestInbox source={source} opened="one" />);
  await screen.findByText("Approve once");
  source.load.mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(approve()).toBeNull();
  click("Retry");
  await screen.findByText("Approve once");
  expect(source.respond).not.toHaveBeenCalled();
});

it("rereads after focus returns before the verification callback settles", async () => {
  const { source } = fixture();
  const result = Promise.withResolvers<void>();
  source.load.mockResolvedValue({
    ...account,
    requests: [{ ...request, rows: [{ ...approval, kind: "verification", actions: ["verify"] }] }],
  });
  source.verify.mockReturnValueOnce(result.promise);
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Verify");
  await act(async () => {
    click("Verify");
  });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  source.load.mockResolvedValue({ ...account, requests: [] });
  await act(async () => result.resolve());
  expect(screen.queryByText("Verify")).toBeNull();
  expect(screen.getByText(/This request is over/)).toBeTruthy();
  expect(source.verify).toHaveBeenCalledOnce();
});

it("blocks a response after a proof lapses and refreshes without submitting", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const { source } = fixture();
  source.load
    .mockResolvedValueOnce({
      ...account,
      requests: [
        {
          ...request,
          rows: [
            approval,
            { ...approval, id: "proof", kind: "verification", answered: true, validUntil: Date.now() + 500 },
          ],
        },
      ],
    })
    .mockResolvedValue({ ...account, requests: [] });
  render(<RequestInbox source={source} opened="one" />);
  await act(async () => {});
  expect(approve()).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(approve()).toBeNull();
  expect(source.respond).not.toHaveBeenCalled();
  expect(source.load).toHaveBeenCalledTimes(2);
});

it("keeps Approve when somebody else approves in the meantime", async () => {
  const { source, refresh } = fixture();
  const other = { ...approval, id: "other", label: "Dana", actions: [], nonce: null };
  const at = (answered: boolean) => ({ ...request, rows: [approval, { ...other, answered }] });
  source.load.mockResolvedValue({ ...account, requests: [at(false)] });
  render(<RequestInbox source={source} opened="one" />);
  await enabled("Approve once");
  source.load.mockResolvedValue({ ...account, requests: [at(true)] });
  await refresh();
  expect(screen.getByText(/1 of 2 approved/i)).toBeTruthy();
  await enabled("Approve once");
  await act(async () => click("Approve once"));
  expect(source.respond).toHaveBeenCalledOnce();
});

/** The third request for the same thing, so kitshn offers a share for a while. */
function offering() {
  const made = fixture();
  const scope = { who: "builder", targetKind: "card", targetId: "blog", level: "control", ops: ["deploy"] };
  const share = {
    viewer: account.member as never,
    review: vi.fn(async (proposal: Proposal) => ({
      proposal,
      reviewKey: "k",
      effects: ["Builder can deploy"],
    })),
    commit: vi.fn(async () => "committed" as const),
    status: vi.fn(async () => "committed" as const),
  };
  const offer = vi.fn(async () => ({
    revision: "v1",
    offer: { count: 3, expiresAt: Date.now() + 24 * 3600_000, scope: { ...scope, requirements: [] } },
  }));
  // The Worker sends each list anew.
  made.source.load.mockImplementation(async () => ({ ...account, requests: [structuredClone(request)] }));
  return { ...made, offer, source: { ...made.source, forAWhile: { offer, share: () => share } } };
}

it("leaves an open request as it is while the map changes, and asks for no other offer", async () => {
  const { source, refresh, offer } = offering();
  render(<RequestInbox source={source} opened="one" />);
  await screen.findByText("Give access for a while…");
  await enabled("Approve once");
  const button = approve()!;
  button.focus();
  for (let change = 0; change < 20; change++) {
    const list = Promise.withResolvers<Awaited<ReturnType<RequestSource["load"]>>>();
    source.load.mockReturnValueOnce(list.promise);
    await refresh();
    expect(approve()).toBe(button);
    await act(async () => list.resolve({ ...account, requests: [structuredClone(request)] }));
    expect(approve()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.matches(":disabled, :disabled *")).toBe(false);
  }
  expect(source.load).toHaveBeenCalledTimes(21);
  expect(offer).toHaveBeenCalledTimes(1);
});

it("keeps the page of a share for a while open, with the time that the person picked", async () => {
  const { source, refresh, offer } = offering();
  render(<RequestInbox source={source} opened="one" />);
  fireEvent.click(await screen.findByText("Give access for a while…"));
  const day = await screen.findByRole("button", { name: "24 hours" });
  fireEvent.click(day);
  for (let change = 0; change < 3; change++) await refresh();
  expect(screen.getByRole("button", { name: "24 hours" })).toBe(day);
  expect(day.getAttribute("aria-pressed")).toBe("true");
  // One for the request, and one for the page.
  expect(offer).toHaveBeenCalledTimes(2);
});

it.each(["request", "page of the share"])("shows at once what somebody else did, on the %s", async (on) => {
  const { source, refresh, offer } = offering();
  render(<RequestInbox source={source} opened="one" />);
  const button = await screen.findByText("Give access for a while…");
  if (on !== "request") {
    fireEvent.click(button);
    await screen.findByRole("button", { name: "24 hours" });
  }
  const before = offer.mock.calls.length;
  const changed = { ...request, effects: ["Delete the site"] };
  source.load.mockResolvedValue({ ...account, requests: [changed] });
  await refresh();
  expect(screen.getByText(/request changed/i)).toBeTruthy();
  expect(approve()).toBeNull();
  expect(screen.queryByRole("button", { name: "24 hours" })).toBeNull();
  // It stands where Approve was, so it rests first.
  expect(screen.getByRole("button", { name: "Look again" }).matches(":disabled, :disabled *")).toBe(true);
  expect(offer).toHaveBeenCalledTimes(before + 1);
  source.load.mockResolvedValue({ ...account, requests: [{ ...changed, state: "denied" }] });
  await refresh();
  expect(screen.queryByText(/request changed/i)).toBeNull();
  expect(screen.getByText(/denied/i)).toBeTruthy();
  expect(offer).toHaveBeenCalledTimes(before + 1);
});

it("shows the way to the next request only after this one has a result", async () => {
  const { source, refresh } = fixture();
  const second = { ...request, id: "two", target: "Wiki" };
  source.load.mockResolvedValue({ ...account, requests: [request, second] });
  render(<RequestInbox source={source} opened="one" />);
  await screen.findByText("Approve once");
  expect(screen.queryByRole("button", { name: /^Next/ })).toBeNull();
  // Someone else answered it: the second request never takes its place by itself.
  source.load.mockResolvedValue({ ...account, requests: [second] });
  await refresh();
  expect(approve()).toBeNull();
  click("Next (1)");
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Deploy Wiki");
  expect(approve()).toHaveProperty("disabled", true);
  await enabled("Approve once");
});

it("rests both the other look and the buttons after it, and starts the reading again", async () => {
  const shown = (changed: boolean) => (
    <RequestPrompt
      request={request}
      onRespond={vi.fn()}
      onClose={vi.fn()}
      onLookAgain={changed ? () => {} : undefined}
    />
  );
  const { rerender } = render(shown(false));
  await enabled("Approve once");
  rerender(shown(true));
  expect(screen.getByRole("button", { name: "Look again" }).closest("fieldset")?.disabled).toBe(true);
  await enabled("Look again");
  screenOf.shows = () => false;
  rerender(shown(false));
  await screen.findByText(/Read it all to approve/);
  expect(approve()).toHaveProperty("disabled", true);
});

it("shows what is final or open of an account request, and the sentence of the Worker", async () => {
  const decision = {
    headline: "Family can use Journal, with no end.",
    lines: [line.open("Anyone on the internet receives this access."), line.final("The old key stops.")],
    undo: "history",
    access: "forever",
  } as const;
  render(<RequestPrompt request={{ ...request, decision }} onRespond={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(decision.headline);
  expect(screen.getByRole("region", { name: "Cannot be undone" }).textContent).toContain(
    "The old key stops.",
  );
  expect(screen.getByRole("region", { name: "Open to the internet" })).toBeTruthy();
  expect(screen.getByText("Access forever")).toBeTruthy();
  expect(screen.queryByText("Can be undone")).toBeNull();
});

it("says in its title when a look is into the data", () => {
  const of = (text: string) => requestWords({ op: "card.look", target: "card:trip", text });
  expect(of("look into the data of the card trip for an hour")).toBe("Look into the data of");
  expect(of("look inside the card trip for an hour")).toBe("Look inside");
});

it("says what can differ at each run before what cannot be undone, and when it runs for its reader", () => {
  const { container } = render(
    <RequestPrompt
      request={{
        ...request,
        op: "actions.configure",
        command: {
          argv: ["restic", "backup"],
          service: true,
          schedule: "0 3 * * *",
          facts: [],
          variables: [],
          input: "none",
        },
        decision: {
          headline: 'Let "Nightly backup" run by itself',
          lines: [
            line.decides("It runs every day at 03:00 UTC, as Kim."),
            line.differs("It runs the scripts as they are then."),
            line.final("What a run does stays done."),
          ],
          undo: "call",
          access: "none",
        },
      }}
      onRespond={async () => {}}
      onClose={() => {}}
    />,
  );
  const text = container.textContent!;
  expect(text).toContain("until it ends");
  expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull();
  const order = [
    'Let "Nightly backup" run by itself',
    "every day at 03:00 UTC",
    "Each run can differ",
    "Cannot be undone",
    "restic backup",
    "The next time for you",
  ].map((part) => text.indexOf(part));
  expect(order).not.toContain(-1);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
});

it.each(["deploy.start", "release.deploy", "cf-app.deploy"])(
  "says what %s runs by itself before how its runs can differ, and what the approval counts for",
  (op) => {
    const { container } = render(
      <RequestPrompt
        request={{
          ...request,
          op,
          decision: {
            headline: null,
            lines: [
              line.decides("backup runs by itself, every day at 03:00 UTC, as Kim."),
              line.differs("backup: It runs the scripts as they are then."),
              line.final("What a run does stays done."),
            ],
            undo: { lost: "What a run does stays done." },
            access: "none",
          },
        }}
        onRespond={async () => {}}
        onClose={() => {}}
      />,
    );
    const text = container.textContent!;
    expect(text).toContain("for this deploy and what runs by itself");
    expect(text).not.toContain("Undo by hand");
    expect(text.split("What it asks for")).toHaveLength(2);
    expect(text.indexOf("every day at 03:00 UTC")).toBeLessThan(text.indexOf("Each run can differ"));
  },
);

it("counts the approval of a subscription until it ends", () => {
  const lines = [
    line.decides("It runs each time somebody pushes."),
    line.differs("Whoever can push writes it."),
  ];
  const decision = { headline: null, lines, undo: { lost: "x" }, access: "none" } as const;
  const { container } = render(
    <RequestPrompt
      request={{ ...request, op: "subscriptions.create", decision }}
      onRespond={async () => {}}
      onClose={() => {}}
    />,
  );
  expect(container.textContent).toContain("until it ends");
  expect(container.textContent).not.toContain("this deploy");
});

it("the name of a variable cannot hide a part of itself", () => {
  const name = "A\u202e";
  const { container } = render(
    <RequestPrompt
      request={{
        ...request,
        op: "exec.run",
        names: { caller: "Kim", target: "Status page" },
        command: { argv: ["./x"], service: true, facts: [], variables: [name], input: "none" },
        decision: { headline: null, lines: [line.decides("x")], undo: { lost: "y" }, access: "none" },
      }}
      onRespond={async () => {}}
      onClose={() => {}}
    />,
  );
  const text = container.textContent!;
  expect(text).not.toContain("\u202e");
});

// Review of #1020: what a newer kitshn says in a kind of line that this screen does not know stands open, also in a row.
it("shows a line of a kind that it does not know open, also when it names a row", () => {
  const odd = { text: "Rents a car", kind: "costs", of: 1, row: "Rents a car" } as never;
  const changed = { ...runs, decision: { ...runs.decision!, lines: [...runs.decision!.lines, odd] } };
  render(<RequestPrompt request={changed} onRespond={async () => {}} onClose={() => {}} />);
  expect(screen.getByText("Rents a car").closest("details")).toBeNull();
});

it("says that a connected app asks, and after a no it offers to disconnect it", () => {
  const app = { host: "assistant.example.com", by: "Dana", you: false, ends: true };
  const asked = { ...request, caller: "app1", names: { caller: "Notes assistant", target: "Blog" }, app };
  const shown = (more: Partial<RequestView>) => (
    <RequestPrompt request={{ ...asked, intent: "For Kim", ...more }} onRespond={vi.fn()} onClose={vi.fn()} />
  );
  const { container, rerender } = render(shown({}));
  expect(container.textContent).toContain("App on assistant.example.com · connected by Dana");
  expect(container.textContent).toContain("Notes assistant wrote:");
  expect(screen.queryByText("Disconnect it")).toBeNull();
  rerender(shown({ state: "denied" }));
  expect(screen.getByText("Disconnect it")).toBeTruthy();
  rerender(shown({ state: "denied", app: { ...app, ends: false } }));
  expect(screen.queryByText("Disconnect it")).toBeNull();
});

describe("a page of its own, once nothing waits", () => {
  const one = { ...request, rows: [approval] } as RequestView;
  const answered = {
    ...one,
    state: "consumed" as const,
    rows: [{ ...approval, actions: [], answered: true }],
  };
  const page = async (after: readonly unknown[]) => {
    const { source } = fixture();
    source.load.mockResolvedValueOnce({ ...account, requests: [one] });
    const onEmpty = vi.fn();
    render(<RequestInbox source={source} opened="one" onEmpty={onEmpty} />);
    await enabled("Approve once");
    source.load.mockResolvedValue({ ...account, requests: after as RequestView[] });
    await act(async () => void window.dispatchEvent(new Event("focus")));
    return onEmpty;
  };
  it("goes on by itself, but not before the person read what became of their request", async () => {
    const onEmpty = await page([answered]);
    await screen.findByRole("button", { name: "Close" });
    expect(onEmpty).not.toHaveBeenCalled();
    click("Close");
    await waitFor(() => expect(onEmpty).toHaveBeenCalledOnce());
  });
  it("leads on from a request that is over", async () => {
    const onEmpty = await page([]);
    await screen.findByText(/This request is over/);
    click("Open the map");
    await waitFor(() => expect(onEmpty).toHaveBeenCalledOnce());
  });
  it("stays while another request waits", async () => {
    const onEmpty = await page([answered, { ...one, id: "two" }]);
    await screen.findByRole("button", { name: /Next/ });
    expect(onEmpty).not.toHaveBeenCalled();
  });
});

it("names the account by its address, not by the ID of the Member", async () => {
  const { source } = fixture();
  render(<RequestInbox source={{ ...source, email: "robin@example.org" }} opened="one" />);
  expect((await screen.findByText("robin@example.org")).closest(".request-who")).toBeTruthy();
});
