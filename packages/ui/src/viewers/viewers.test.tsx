import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoDeployAsks } from "../ask/demo-deploy.ts";
import { fakeSource, makeAsk } from "../ask/fixture.ts";
import { demoGraph } from "../rooms/demo.ts";
import { buildGraph, type AskId, type CardId, type GraphInput } from "@kitshn/core/client";
import { reloadView } from "../lib/reload.ts";
import {
  HIDDEN_STREAM_MS,
  type StreamEnd,
  type StreamHandlers,
  type StreamLine,
  type StreamSource,
} from "../lib/stream.ts";
import { AddressPill, addressUrl } from "./AddressPill.tsx";
import { demoRequests } from "../ask/demo-requests.ts";
import type { RequestView } from "@kitshn/core/client";
import type { IdentityState } from "../ask/use-identity.ts";
import { InboxPanel, RequestArrived } from "./Inbox.tsx";
import { MAX_LINES, SessionViewer } from "./SessionViewer.tsx";
import { spoolStream, type JobsSource } from "../rooms/jobs.ts";

/** A source that the test drives, and how often it started. */
function controlled() {
  let handlers: StreamHandlers | null = null;
  const stop = vi.fn();
  const starts = vi.fn();
  const source: StreamSource = (next) => {
    starts();
    handlers = next;
    return stop;
  };
  const drive = () => {
    if (handlers === null) throw new Error("the source did not start");
    return handlers;
  };
  return {
    source,
    handlers: drive,
    stop,
    starts,
    live: () => act(() => drive().onLive()),
    line: (text: string, channel: StreamLine["channel"] = "stdout") =>
      act(() => drive().onLine({ at: 0, text, channel })),
    end: (end: StreamEnd) => act(() => drive().onEnd(end)),
  };
}

describe("SessionViewer", () => {
  it("shows stdout and stderr apart in their order, then the exit code of the Job", async () => {
    const stream = controlled();
    render(<SessionViewer source={stream.source} label="Logs" />);
    expect(screen.getByText("CONNECTING")).toBeTruthy();
    stream.live();
    expect(screen.getByText("LIVE")).toBeTruthy();
    stream.line("pull image");
    stream.line("layer cache missed", "stderr");
    stream.line("done");
    const log = screen.getByRole("log");
    expect([...log.querySelectorAll(".stream-line")].map((line) => line.className)).toEqual([
      "stream-line stdout",
      "stream-line stderr",
      "stream-line stdout",
    ]);
    expect(screen.getByText("3 lines · 1 err")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "stderr" }));
    expect(log.textContent).toContain("layer cache missed");
    expect(log.textContent).not.toContain("pull image");
    stream.end({ kind: "exit", code: 3, signal: null, error: null });
    expect(screen.getByText("EXIT 3")).toBeTruthy();
  });

  it("copies one line for each line, with only what the program wrote", async () => {
    const stream = controlled();
    render(<SessionViewer source={stream.source} label="Logs" />);
    stream.line("passed  browser-1  120 s");
    stream.line("Waiting for it.", "note");
    stream.line("late", "stderr");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Copy all lines of Logs" }));
    expect(await navigator.clipboard.readText()).toBe("passed  browser-1  120 s\nlate");
    const range = document.createRange();
    range.selectNodeContents(screen.getByRole("log"));
    const setData = vi.fn();
    vi.spyOn(window, "getSelection").mockReturnValue({ rangeCount: 1, getRangeAt: () => range } as never);
    fireEvent.copy(screen.getByRole("log"), { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", "passed  browser-1  120 s\nlate");
    vi.restoreAllMocks();
    await user.type(screen.getByLabelText("Search Logs"), "late");
    expect(screen.getByRole("button", { name: "Copy these lines of Logs" })).toBeTruthy();
  });

  it("copies the output of a Job as it came, with blank lines and spaces at the end of a line", async () => {
    const text = "alpha  \n\n\tbeta\t";
    const output = async () => ({
      ok: true,
      data: { out: text, err: "", next: { out: text.length, err: 0 }, done: true },
    });
    const job = {
      jobId: "one",
      placeId: "box",
      kind: "exec.run",
      state: "succeeded",
      exitCode: 0,
      signal: null,
    };
    const source = spoolStream({ output } as unknown as JobsSource, "app" as CardId, job as never);
    const user = userEvent.setup();
    render(<SessionViewer source={source} label="Run" />);
    await user.click(await screen.findByRole("button", { name: "Copy all lines of Run" }));
    expect(await navigator.clipboard.readText()).toBe(text);
  });

  it("says that it copies only the last lines once older ones can be gone", () => {
    const stream = controlled();
    render(<SessionViewer source={stream.source} label="Logs" />);
    act(() => {
      for (let line = 0; line <= MAX_LINES; line++)
        stream.handlers().onLine({ at: null, channel: "stdout", text: String(line) });
    });
    expect(screen.getByRole("button", { name: `Copy last ${MAX_LINES} lines of Logs` })).toBeTruthy();
  });

  it("shows a time only for a line whose time is known", () => {
    const stream = controlled();
    render(<SessionViewer source={stream.source} label="Logs" />);
    stream.line("known");
    act(() => stream.handlers().onLine({ at: null, channel: "stdout", text: "unknown" }));
    const times = [...screen.getByRole("log").querySelectorAll(".stream-line")].map(
      (line) => line.querySelector(".stream-at") !== null,
    );
    expect(times).toEqual([true, false]);
  });

  it("says why a command never started, and that a signal ended one", () => {
    const first = controlled();
    const { rerender } = render(<SessionViewer source={first.source} label="Run" />);
    first.end({ kind: "exit", code: null, signal: null, error: "no such file: ./manage.py" });
    expect(screen.getByText("DID NOT START")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("no such file: ./manage.py");
    const second = controlled();
    rerender(<SessionViewer source={second.source} label="Run" />);
    second.end({ kind: "exit", code: null, signal: "KILL", error: null });
    expect(screen.getByText("SIGNAL KILL")).toBeTruthy();
  });

  it("filters by search and counts the matches", async () => {
    const stream = controlled();
    render(<SessionViewer source={stream.source} label="Logs" />);
    stream.line("layer 1 done");
    stream.line("start web");
    stream.line("layer 2 done");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search Logs" }), "LAYER");
    expect(screen.getByText("2 of 3 lines")).toBeTruthy();
    expect(screen.getByRole("log").querySelectorAll("mark")).toHaveLength(2);
  });

  it("holds the page while output comes in, and lets it go at the end or after five hidden minutes", () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const first = controlled();
      const { rerender } = render(<SessionViewer source={first.source} label="Run" />);
      expect(reloadView().held).toBe(true);
      first.live();
      first.line("building");
      expect(reloadView().held).toBe(true);
      first.end({ kind: "exit", code: 0, signal: null, error: null });
      expect(reloadView().held).toBe(false);

      const second = controlled();
      rerender(<SessionViewer source={second.source} label="Run" />);
      second.live();
      expect(reloadView().held).toBe(true);
      visibility.mockReturnValue("hidden");
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      act(() => void vi.advanceTimersByTime(HIDDEN_STREAM_MS));
      expect(second.stop).toHaveBeenCalled();
      expect(reloadView().held).toBe(false);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("turns Follow off when the reader scrolls up, and stops the stream on unmount", async () => {
    const stream = controlled();
    const { unmount } = render(<SessionViewer source={stream.source} label="Logs" />);
    const follow = screen.getByRole("switch", { name: "Follow" }) as HTMLInputElement;
    expect(follow.checked).toBe(true);
    const log = screen.getByRole("log");
    Object.defineProperties(log, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 200, configurable: true },
    });
    log.scrollTop = 100;
    await act(() => log.dispatchEvent(new Event("scroll")));
    expect(follow.checked).toBe(false);
    unmount();
    expect(stream.stop).toHaveBeenCalledOnce();
  });

  it("shows why a Session closed, and Reconnect starts the source again with no old lines", async () => {
    const stream = controlled();
    render(<SessionViewer source={stream.source} label="Logs" />);
    stream.line("old line");
    stream.end({ kind: "closed", why: "revoked", text: "Access went away." });
    expect(screen.getByText("CLOSED")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Access went away.");
    await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(stream.starts).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("log").textContent).not.toContain("old line");
  });

  it("links the Ask that a stream waits on, and offers no restart after the exit of a Job's output", () => {
    const asked = controlled();
    const { rerender } = render(<SessionViewer source={asked.source} label="Logs" />);
    asked.end({ kind: "asked", text: "Live logs wait for an approval.", askId: "ask 1" });
    expect(screen.getByText("WAITS FOR ASK")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the request ↗" }).getAttribute("href")).toBe(
      "/ask/ask%201",
    );
    expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();
    const output = controlled();
    rerender(<SessionViewer source={output.source} label="Output" againLabel={null} />);
    output.end({ kind: "exit", code: 0, signal: null, error: null });
    expect(screen.getByText("EXIT 0")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Restart|Reconnect/ })).toBeNull();
  });

  it("waits on a passkey gate, then starts the passkey stream from the gated button", async () => {
    const plain = controlled();
    const passkey = controlled();
    const gate = { kind: "passkey", reason: "Requires passkey via Owner → control Wire on Owner." } as const;
    render(
      <SessionViewer
        source={plain.source}
        passkeySource={passkey.source}
        gate={gate}
        label="Logs of riffle"
        startLabel="Open live logs"
      />,
    );
    expect(screen.getByText("NOT STARTED")).toBeTruthy();
    expect(passkey.starts).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open live logs Passkey" }));
    expect(passkey.starts).toHaveBeenCalledTimes(1);
    expect(plain.starts).not.toHaveBeenCalled();
    passkey.line("web-1 | up");
    expect(screen.getByRole("log").textContent).toContain("web-1 | up");
  });

  it("starts an Ask-gated stream after the Why step, with the Why", async () => {
    const plain = controlled();
    const asked = controlled();
    const askSource = vi.fn((_intent: string) => asked.source);
    const gate = { kind: "ask", approverName: "dana", reason: "Asks dana." } as const;
    render(
      <SessionViewer
        source={plain.source}
        askSource={askSource}
        gate={gate}
        label="Logs"
        startLabel="Open live logs"
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open live logs Approval" }));
    const why = await screen.findByRole("dialog", { name: "Ask dana" });
    await userEvent.type(within(why).getByRole("textbox", { name: "Why? · optional" }), "  Debug the 503s ");
    await userEvent.click(within(why).getByRole("button", { name: "Send request" }));
    expect(askSource).toHaveBeenCalledWith("Debug the 503s");
    expect(asked.starts).toHaveBeenCalledTimes(1);
    expect(plain.starts).not.toHaveBeenCalled();
  });

  it("turns a passkey refusal at run time into the gated button, not a raw refusal", async () => {
    const plain = controlled();
    const passkey = controlled();
    render(
      <SessionViewer
        source={plain.source}
        passkeySource={passkey.source}
        label="Logs"
        startLabel="Open live logs"
      />,
    );
    plain.end({ kind: "passkey", text: "Live logs need a passkey. Confirm it to start." });
    expect(screen.getByText("NEEDS PASSKEY")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open live logs Passkey" }));
    expect(passkey.starts).toHaveBeenCalledTimes(1);
  });

  it("blocks a denied stream with a disabled button and never starts it", () => {
    const plain = controlled();
    render(
      <SessionViewer
        source={plain.source}
        gate={{ kind: "deny", reason: "Needs use on riffle." }}
        label="Logs"
      />,
    );
    expect((screen.getByRole("button", { name: "Open logs Blocked" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(plain.starts).not.toHaveBeenCalled();
  });
});

describe("AddressPill", () => {
  it("copies the full URL in one click", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<AddressPill address="riffle.example.com" status="online" />);
    await userEvent.click(screen.getByRole("button", { name: "Copy https://riffle.example.com" }));
    expect(writeText).toHaveBeenCalledWith("https://riffle.example.com");
    expect(screen.getByText("Copied")).toBeTruthy();
    expect(screen.getByRole("link", { name: "riffle.example.com" }).getAttribute("href")).toBe(
      "https://riffle.example.com",
    );
  });
});

describe("addressUrl", () => {
  it("opens a bare hostname over https and keeps a full http(s) URL", () => {
    expect(addressUrl("riffle.example.com")).toBe("https://riffle.example.com");
    expect(addressUrl("http://box.local:8080/x")).toBe("http://box.local:8080/x");
  });

  it("refuses every other scheme and a malformed address", () => {
    for (const address of [
      "data:text/html,<script>alert(1)</script><!--://-->",
      "javascript:alert(1)//://",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://",
      "https:///evil.example",
      "http:///evil.example",
      "//evil.example",
      "\\\\evil.example",
      "/relative/path",
      "host name with spaces",
    ])
      expect(addressUrl(address)).toBeNull();
  });
});

describe("AddressPill with an address that is no web URL", () => {
  it("shows the address as plain text with no link", () => {
    const address = "data:text/html,<script>alert(1)</script><!--://-->";
    render(<AddressPill address={address} status="online" />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(address)).toBeTruthy();
  });
});

const EMPTY_INPUT = { rooms: [], cards: [], wires: [], members: [] };
const EMPTY_GRAPH = buildGraph(EMPTY_INPUT);

describe("Inbox", () => {
  it("embeds the Approval card for the queue", async () => {
    const expiresAt = Date.now() + 600_000;
    const asks = [makeAsk({ expiresAt }), makeAsk({ id: "ask-2" as AskId, expiresAt })];
    const { source } = fakeSource(asks);
    render(
      <InboxPanel
        asks={asks}
        source={source}
        graph={EMPTY_GRAPH}
        complete
        graphInput={EMPTY_INPUT}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("dialog", { name: "Inbox" })).toBeTruthy();
    // Two wait, and each has its own buttons. Nothing has to be opened first.
    expect(await screen.findAllByRole("button", { name: /^Approve/ })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Deny" })).toHaveLength(2);
  });

  it("links the caller and target only when the viewer's map holds them", async () => {
    const nav = { onOpenMember: vi.fn(), onOpenCard: vi.fn(), onOpenRoom: vi.fn() };
    const asks = [makeAsk(), makeAsk({ id: "ask-2" as AskId, card: null })];
    const links = async (input: GraphInput) => {
      const { source } = fakeSource(asks);
      const view = render(
        <InboxPanel
          asks={asks}
          source={source}
          graph={buildGraph(input)}
          complete
          graphInput={input}
          onClose={() => {}}
          nav={nav}
        />,
      );
      await waitFor(() => expect(document.querySelectorAll(".decision")).toHaveLength(2));
      const names = [...document.querySelectorAll(".decision")].map((each) =>
        [...each.querySelectorAll(".ask-entity-link")].map((link) => link.textContent),
      );
      view.unmount();
      return names;
    };
    expect(await links(demoGraph(Date.now()))).toEqual([
      ["claude-laptop", "riffle"],
      ["claude-laptop", "Room Home lab"],
    ]);
    // A caller, card or Room missing from the viewer's map stays plain text, so a click never opens the wrong thing.
    expect(await links(EMPTY_INPUT)).toEqual([[], []]);
  });

  it("shows every request with its buttons, whichever way it is approved, and keeps an answered one", async () => {
    const asks = [makeAsk({ expiresAt: Date.now() + 600_000 })];
    const source = { ...fakeSource(asks).source, requests: demoRequests() };
    const props = { source, graph: EMPTY_GRAPH, complete: true, graphInput: EMPTY_INPUT, onClose: () => {} };
    render(<InboxPanel asks={asks} {...props} />);
    // One in the way from before, one approval and one verification.
    await waitFor(() => expect(document.querySelectorAll(".inbox-list .decision")).toHaveLength(3));
    const titles = () => screen.getAllByRole("heading", { level: 2 }).map((each) => each.textContent);
    const before = titles();
    const journal = within(screen.getByText(/1 of 2 approved/).closest<HTMLElement>(".decision")!);
    const deny = journal.getByRole("button", { name: "Deny" });
    await waitFor(() => expect(deny).toHaveProperty("disabled", false));
    await userEvent.click(deny);
    expect(await screen.findByText("You denied it, so nothing happened.")).toBeTruthy();
    expect(titles()).toEqual(before);
    expect(screen.queryByRole("button", { name: "Close request" })).toBeNull();
  });

  it("shows the only request at once, also when it arrives after the Inbox opened, and a new one last", async () => {
    const asks = [makeAsk({ expiresAt: Date.now() + 600_000 })];
    const { source } = fakeSource(asks);
    const props = { source, graph: EMPTY_GRAPH, complete: true, graphInput: EMPTY_INPUT, onClose: () => {} };
    const { rerender, unmount } = render(<InboxPanel asks={[]} {...props} />);
    rerender(<InboxPanel asks={asks} {...props} />);
    expect(await screen.findByRole("button", { name: "Deny" })).toBeTruthy();
    // It ends later than the first one. Where it opens on both, that would put it on top.
    const later = makeAsk({
      id: "ask-2" as AskId,
      intent: "The second one",
      expiresAt: Date.now() + 900_000,
    });
    const names = () =>
      [...document.querySelectorAll(".decision")].map((each) => /The second one/.test(each.textContent!));
    rerender(<InboxPanel asks={[later, ...asks]} {...props} />);
    await waitFor(() => expect(names()).toEqual([false, true]));
    unmount();
  });

  it("lists what this person asked apart from what they answer, with whom it waits for", async () => {
    const source = { ...fakeSource([]).source, requests: demoRequests() };
    render(
      <InboxPanel
        asks={[]}
        source={source}
        graph={EMPTY_GRAPH}
        complete
        graphInput={EMPTY_INPUT}
        onClose={() => {}}
      />,
    );
    const mine = within(await screen.findByRole("region", { name: "You asked" }));
    expect(mine.getAllByRole("button").map((each) => each.textContent)).toEqual([
      expect.stringMatching(/Recipes.*Waiting for Robin\.$/),
      expect.stringMatching(/Trek planning.*Everybody approved\. Do the same again on the map\.$/),
    ]);
    // Their own passkey is still missing for this one, so it stands with those that wait for them.
    expect(mine.queryByRole("button", { name: /you@example\.com asks/ })).toBeNull();
    await userEvent.click(mine.getByRole("button", { name: /Recipes/ }));
    // Dana approved already, so it asks once more.
    await userEvent.click(await screen.findByRole("button", { name: "Take back" }));
    await userEvent.click(screen.getByRole("button", { name: "Keep it" }));
    await userEvent.click(screen.getByRole("button", { name: "Take back" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, take it back" }));
    expect(await screen.findByText("It was taken back, so nothing happened.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Take back" })).toBeNull();
  });

  it("rests the buttons of a request that comes by itself, and leaves the focus where it is", async () => {
    const source = { ...fakeSource([]).source, requests: demoRequests() };
    const props = { source, graph: EMPTY_GRAPH, complete: true, graphInput: EMPTY_INPUT, onClose: () => {} };
    render(<InboxPanel asks={[]} {...props} />);
    const focused = document.activeElement;
    const [deny] = await screen.findAllByRole("button", { name: "Deny" });
    expect(deny).toHaveProperty("disabled", true);
    await waitFor(() => expect(deny).toHaveProperty("disabled", false));
    expect(document.activeElement).toBe(focused);
  });

  it("says when no Ask waits", () => {
    render(
      <InboxPanel
        asks={[]}
        source={fakeSource([]).source}
        graph={EMPTY_GRAPH}
        complete
        graphInput={EMPTY_INPUT}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Nothing waits for your answer.")).toBeTruthy();
  });

  it.each([
    ["ended", "Your login ended. Sign in again."],
    ["other-account", "This browser has another account now. Sign in again."],
    ["offline", "Could not connect to your requests."],
    ["loading", "Connecting to requests…"],
  ] as const)("never says that nothing waits while it does not know: %s", (state, text) => {
    const signIn = vi.fn();
    const nothing = { requests: [], asked: [], mine: [], fresh: [], count: 0, known: false };
    render(
      <InboxPanel
        asks={[]}
        identity={{ ...nothing, state, signIn } as never}
        source={fakeSource([]).source}
        graph={EMPTY_GRAPH}
        complete
        graphInput={EMPTY_INPUT}
        onClose={() => {}}
      />,
    );
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.queryByText(/Nothing waits/)).toBeNull();
  });

  it("reviews a first deploy as /ask does: Room, Wires, access diff and Approve · Create", async () => {
    const asks = demoDeployAsks(Date.now()).slice(0, 1);
    const { source } = fakeSource(asks);
    const graph = demoGraph(Date.now());
    render(
      <InboxPanel
        asks={asks}
        source={source}
        graph={buildGraph(graph)}
        complete
        graphInput={graph}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByRole("button", { name: "Room: Create new Room Homelab" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Wires of the new card" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "What the new app gets" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Approve · Create/ })).toBeTruthy();
  });
});

describe("a new request on the map", () => {
  const request = (id: string) => ({ id, headline: id }) as unknown as RequestView;
  const identity = (ids: string[], dismiss = () => {}) => {
    const requests = ids.map(request);
    // Without a sign-in, WebInbox shows no request. This is about their order.
    return { state: "offline", known: true, fresh: requests, requests, dismiss } as unknown as IdentityState;
  };
  it("stays while the queue cannot be read", async () => {
    const { rerender } = render(<RequestArrived identity={identity(["a", "b"])} />);
    rerender(<RequestArrived identity={{ ...identity([]), known: false }} />);
    await new Promise((done) => setTimeout(done, 1_700));
    expect(screen.getByText("1 of 2")).toBeTruthy();
  });
  it("shows several one after the other in the same place, and skips one that somebody else answered", async () => {
    const dismiss = vi.fn();
    const { rerender } = render(<RequestArrived identity={identity(["a", "b", "c"], dismiss)} />);
    expect(screen.getByText("1 of 3")).toBeTruthy();
    // b goes while a is still open, and then a is answered.
    rerender(<RequestArrived identity={identity(["a", "c"], dismiss)} />);
    expect(screen.getByText("1 of 3")).toBeTruthy();
    rerender(<RequestArrived identity={identity(["c"], dismiss)} />);
    await waitFor(() => expect(screen.getByText("3 of 3")).toBeTruthy(), { timeout: 3_000 });
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledOnce();
  });
});
