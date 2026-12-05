import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fakeSource, makeAsk } from "../ask/fixture.ts";
import { buildGraph, type AskId } from "@kitshn/core/client";
import { AddressPill, addressUrl } from "./AddressPill.tsx";
import { InboxPanel } from "./Inbox.tsx";
import { LiveStreamViewer, type StreamLine, type StreamSource } from "./LiveStreamViewer.tsx";

function controlled() {
  let push: (line: StreamLine) => void = () => {};
  let end: (state: "done" | "failed") => void = () => {};
  const stop = vi.fn();
  const source: StreamSource = (onLine, onEnd) => {
    push = onLine;
    end = onEnd;
    return stop;
  };
  return {
    source,
    stop,
    line: (text: string, tone: StreamLine["tone"] = "plain") => act(() => push({ at: 0, text, tone })),
    end: (state: "done" | "failed") => act(() => end(state)),
  };
}

describe("LiveStreamViewer", () => {
  it("shows lines as they arrive, then the end state as text", () => {
    const stream = controlled();
    render(<LiveStreamViewer source={stream.source} label="Logs" />);
    expect(screen.getByText("LIVE")).toBeTruthy();
    stream.line("pull image");
    stream.line("env changed", "warn");
    expect(screen.getByRole("log").textContent).toContain("pull image");
    expect(screen.getByText("env changed").closest(".stream-line")?.classList.contains("warn")).toBe(true);
    stream.end("failed");
    expect(screen.getByText("FAILED")).toBeTruthy();
  });

  it("filters by search and counts the matches", async () => {
    const stream = controlled();
    render(<LiveStreamViewer source={stream.source} label="Logs" />);
    stream.line("layer 1 done");
    stream.line("start web");
    stream.line("layer 2 done");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search Logs" }), "LAYER");
    expect(screen.getByText("2 of 3 lines")).toBeTruthy();
    expect(screen.getByRole("log").querySelectorAll("mark")).toHaveLength(2);
  });

  it("turns Follow off when the reader scrolls up, and stops the stream on unmount", async () => {
    const stream = controlled();
    const { unmount } = render(<LiveStreamViewer source={stream.source} label="Logs" />);
    const follow = screen.getByRole("switch", { name: "Follow" }) as HTMLInputElement;
    expect(follow.checked).toBe(true);
    const log = screen.getByRole("log");
    Object.defineProperties(log, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 200, configurable: true },
    });
    log.scrollTop = 100;
    act(() => log.dispatchEvent(new Event("scroll")));
    expect(follow.checked).toBe(false);
    unmount();
    expect(stream.stop).toHaveBeenCalledOnce();
  });

  it("shows why a stream ended with its Ask link, and Restart starts the source again with no old lines", async () => {
    const starts = vi.fn();
    let push: (line: StreamLine) => void = () => {};
    let end: Parameters<StreamSource>[1] = () => {};
    const source: StreamSource = (onLine, onEnd) => {
      starts();
      push = onLine;
      end = onEnd;
      return () => {};
    };
    render(<LiveStreamViewer source={source} label="Logs" />);
    act(() => push({ at: 0, text: "old line", tone: "plain" }));
    act(() => end("asked", { text: "Live logs wait for an approval.", askId: "ask 1" }));
    expect(screen.getByText("WAITS FOR ASK")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Live logs wait for an approval.");
    expect(screen.getByRole("link", { name: "Open the Ask ↗" }).getAttribute("href")).toBe("/ask/ask%201");

    await userEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(starts).toHaveBeenCalledTimes(2);
    expect(screen.getByText("LIVE")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("log").textContent).not.toContain("old line");
  });

  it("waits on a passkey gate, then starts the passkey stream from the gated button", async () => {
    const plain = controlled();
    const passkey = controlled();
    const started = vi.fn(passkey.source);
    const gate = { kind: "passkey", reason: "Requires passkey via Owner → control Wire on Owner." } as const;
    render(
      <LiveStreamViewer
        source={plain.source}
        passkeySource={started}
        gate={gate}
        label="Logs of riffle"
        startLabel="Open live logs"
      />,
    );
    expect(screen.getByText("NOT STARTED")).toBeTruthy();
    expect(
      screen.getByText("🔑 Requires passkey via Owner → control Wire on Owner.", {
        selector: ".muted",
      }),
    ).toBeTruthy();
    expect(started).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open live logs Passkey" }));
    expect(started).toHaveBeenCalledTimes(1);
    expect(screen.getByText("LIVE")).toBeTruthy();
    passkey.line("web-1 | up");
    expect(screen.getByRole("log").textContent).toContain("web-1 | up");
  });

  it("turns a passkey refusal at run time into the gated button, not a raw refusal", async () => {
    let end: (state: "passkey", note: { text: string; askId: null }) => void = () => {};
    const source: StreamSource = (_onLine, onEnd) => {
      end = onEnd;
      return () => {};
    };
    const passkey = controlled();
    const started = vi.fn(passkey.source);
    render(
      <LiveStreamViewer source={source} passkeySource={started} label="Logs" startLabel="Open live logs" />,
    );
    act(() => end("passkey", { text: "Live logs need a passkey. Confirm it to start them.", askId: null }));
    expect(screen.getByText("NEEDS PASSKEY")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open live logs Passkey" }));
    expect(started).toHaveBeenCalledTimes(1);
  });

  it("blocks a denied stream with a disabled button and never starts it", () => {
    const plain = controlled();
    const started = vi.fn(plain.source);
    render(
      <LiveStreamViewer
        source={started}
        gate={{ kind: "deny", reason: "Needs use on riffle." }}
        label="Logs"
      />,
    );
    expect((screen.getByRole("button", { name: "Open logs Blocked" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(started).not.toHaveBeenCalled();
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

const EMPTY_GRAPH = buildGraph({ rooms: [], cards: [], wires: [], members: [] });

describe("Inbox", () => {
  it("embeds the Approval card for the queue", async () => {
    const asks = [makeAsk(), makeAsk({ id: "ask-2" as AskId })];
    const { source } = fakeSource(asks);
    render(<InboxPanel asks={asks} source={source} graph={EMPTY_GRAPH} complete onClose={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Inbox" })).toBeTruthy();
    expect(await screen.findByText("ASK 1 OF 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
  });

  it("says when no Ask waits", () => {
    render(
      <InboxPanel asks={[]} source={fakeSource([]).source} graph={EMPTY_GRAPH} complete onClose={() => {}} />,
    );
    expect(screen.getByText("No asks wait for you.")).toBeTruthy();
  });
});
