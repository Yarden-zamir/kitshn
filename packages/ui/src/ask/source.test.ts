// @vitest-environment node
import { VERIFIERS } from "@kitshn/core/client";
import type { AskId } from "@kitshn/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestUrl, EXPIRES_AT, askBody, routeFetch } from "../lib/kernel-fixture.ts";
import { decodeAsk } from "../lib/kernel.ts";
import { reloadView } from "../lib/reload.ts";
import { sentenceOf } from "./consequences.ts";
import { httpSource, pendingAskViews, toAskView } from "./source.ts";

afterEach(() => vi.unstubAllGlobals());

const view = (ask: Record<string, unknown>) => toAskView(decodeAsk(ask));

/** A fetch over `routes` that records each path, so a test can prove which reads ran. */
function stubFetch(routes: Readonly<Record<string, unknown>>) {
  const fetch = vi.fn(routeFetch(routes));
  vi.stubGlobal("fetch", fetch);
  return () => fetch.mock.calls.map(([url]) => requestUrl(url));
}

describe("toAskView", () => {
  it("takes the names, the intent and the requested window from askView, and binds the kernel text", () => {
    expect(view(askBody())).toEqual({
      id: "ask-1",
      caller: { id: "claude", name: "claude-laptop", verifier: "token" },
      approver: "Family",
      approverId: "family",
      card: { id: "riffle", name: "Riffle" },
      room: { id: "home-lab", name: "Home lab" },
      op: "deploy.start",
      level: "use",
      // This kernel states nothing, so the screen must not look harmless.
      decision: { headline: null, lines: [], undo: null, access: null },
      command: 'deploy.start {"cardId":"riffle"}',
      intent: "Ship the feed fix.",
      requested: "1h",
      needsPasskey: true,
      expiresAt: EXPIRES_AT,
      state: { status: "pending" },
      placeRunsOn: null,
      choices: null,
      chosenPlaceId: null,
      deploy: null,
    });
  });

  it("lets no name hide a character or turn the words around it, also in the title", () => {
    const name = "Shop\u202eelif eht";
    const said = "Shop\\u202eelif eht";
    const label = `"${said}" (riffle)`;
    const ask = view(
      askBody({
        cardName: name,
        roomName: name,
        callerName: name,
        approverName: name,
        text: `set the Actions of ${label}`,
        spots: [{ at: 19, length: label.length, is: "card" }],
      }),
    );
    expect([ask.card?.name, ask.room?.name, ask.caller.name, ask.approver]).toEqual([said, said, said, said]);
    expect(sentenceOf(ask).text).toBe(`Set the Actions of ${label}`);
  });

  it("takes the live machine choices of a deploy Ask, and the picked one of an approved Ask", () => {
    const studio = {
      id: "studio",
      label: "studio",
      detail: "linux/arm64",
      sets: ["Deploy machines", "Docker"],
      online: true,
      canApprove: true,
    };
    const pending = view(askBody({ placeRunsOn: "Docker", choices: [studio], chosenPlaceId: null }));
    expect(pending.placeRunsOn).toEqual("Docker");
    expect(pending.choices).toEqual([studio]);
    const approved = view(
      askBody({
        state: "approved",
        answeredBy: "ana",
        answeredByName: "Ana",
        chosenDuration: "once",
        placeRunsOn: "Docker",
        choices: [studio],
        chosenPlaceId: "studio",
      }),
    );
    expect(approved.state.status === "approved" && approved.state.choice.selectedPlaceId).toBe("studio");
    expect(() => view(askBody({ choices: [{ ...studio, canApprove: "yes" }] }))).toThrow(/machine choices/);
  });

  it("an Ask on a Room has no card, and a set caller has no verifier", () => {
    const room = { targetKind: "room", targetId: "attic", level: "control", op: null };
    const ask = view(
      askBody({
        caller: "bo",
        callerName: "bo",
        callerVerifier: null,
        pending: [{ requirement: room, needsPasskey: false }],
        needsPasskey: false,
        cardId: null,
        cardName: null,
        roomId: "attic",
        roomName: "Attic",
      }),
    );
    expect(ask.caller).toEqual({ id: "bo", name: "bo", verifier: null });
    expect(ask.card).toBeNull();
    expect(ask.room).toEqual({ id: "attic", name: "Attic" });
    expect(ask.level).toBe("control");
    expect(ask.needsPasskey).toBe(false);
  });

  it("names the answerer and the chosen window of an answered Ask", () => {
    expect(view(askBody({ state: "expired" })).state).toEqual({ status: "expired" });
    expect(view({ ...askBody({ state: "expired" }), replaced: true, newer: "ask-2" }).state).toEqual({
      status: "replaced",
      newer: "ask-2",
    });
    const run = { state: "byHand", why: null, url: "https://github.com/a/b/actions/runs/1" } as const;
    const ended = { ...askBody({ state: "expired" }), changed: true };
    expect(view({ ...ended, newer: "ask-2", run }).state).toEqual({
      status: "outdated",
      by: null,
      newer: "ask-2",
      run,
    });
    expect(view({ ...ended, answeredBy: "ana", answeredByName: "Ana" }).state).toEqual({
      status: "outdated",
      by: "Ana",
      newer: null,
    });
    expect(view({ ...askBody({ state: "expired" }), exists: true, run }).state).toEqual({
      status: "exists",
      run,
    });
    expect(view({ ...askBody({ state: "approved", answeredBy: "ana" }), run }).state).toMatchObject({ run });
    expect(
      view({ ...askBody({ state: "approved", answeredBy: "ana" }), run: null }).state,
    ).not.toHaveProperty("run");
    const pressed = { state: "approved", answeredBy: "ana", answeredByName: "Ana", chosenDuration: "once" };
    expect(view(askBody({ ...pressed, ran: "well", why: null })).state).toMatchObject({
      ran: "It ran and ended without an error.",
    });
    expect(view(askBody({ ...pressed, ran: "refused", why: "The button changed." })).state).toMatchObject({
      ran: "Everybody approved, but it could not start. The button changed.",
    });
    expect(view(askBody({ ...pressed, ran: null, why: null })).state).not.toHaveProperty("ran");
    const failed = {
      ...pressed,
      state: "expired",
      changed: true,
      ran: "refused",
      why: "The button changed.",
    };
    expect(view(askBody(failed)).state).toMatchObject({ status: "outdated", why: "The button changed." });
    expect(view(askBody({ state: "denied", answeredBy: "ana", answeredByName: "Ana" })).state).toEqual({
      status: "denied",
      by: "Ana",
      byYou: false,
    });
    expect(
      view(askBody({ state: "approved", answeredBy: "ana", answeredByName: "Ana", chosenDuration: "24h" }))
        .state,
    ).toEqual({
      status: "approved",
      by: "Ana",
      byYou: false,
      choice: { duration: "24h", targetScope: "card", opScope: "op" },
      wire: { kind: "unknown" },
    });
  });

  it("carries the first-deploy part of an Ask, and refuses one that is not a deploy view", () => {
    const deploy = {
      roomId: "private",
      roomName: "Private",
      missingRoom: "Homelab",
      wires: [],
      envSummary: [{ key: "DB_PASSWORD", kind: "secret", optional: false }],
      approvedRoom: null,
      transition: null,
      rooms: [{ id: "private", name: "Private", canPlace: true }],
      members: [],
    };
    expect(view(askBody({ deploy })).deploy).toEqual(deploy);
    expect(view(askBody()).deploy).toBeNull();
    expect(() => view(askBody({ deploy: { roomId: "private" } }))).toThrow(/deploy view/);
  });

  it.each(VERIFIERS)("shows a request of any kind of Member (%s)", (verifier) => {
    expect(view(askBody({ callerVerifier: verifier })).caller.verifier).toBe(verifier);
  });

  it("refuses a body that is not an enriched kernel Ask", () => {
    expect(() => view(askBody({ callerVerifier: "robot" as never }))).toThrow(/not a kernel Ask/);
    expect(() => view(askBody({ state: "maybe" }))).toThrow(/not a kernel Ask/);
    expect(() => view(askBody({ requestedDuration: "2h" }))).toThrow(/not a kernel Ask/);
    const { callerName: _callerName, ...bare } = askBody();
    expect(() => view(bare)).toThrow(/not a kernel Ask/);
  });
});

describe("httpSource", () => {
  it("loads the queue from the Ask routes alone, with no read of /api/state", async () => {
    const other = askBody({ id: "ask-2" });
    const paths = stubFetch({ "/api/asks/pending": { asks: [askBody(), other] }, "/api/asks/ask-2": other });
    const queue = await httpSource.load("ask-2" as AskId);
    expect(queue.map((ask) => [ask.id, ask.caller.name, ask.card?.name])).toEqual([
      ["ask-1", "claude-laptop", "Riffle"],
      ["ask-2", "claude-laptop", "Riffle"],
    ]);
    expect((await pendingAskViews()).map((ask) => ask.id)).toEqual(["ask-1", "ask-2"]);
    expect(paths()).not.toContain("/api/state");
  });

  it("puts an Ask from /api/asks/<askId> that is no longer pending in front, and skips one that is missing", async () => {
    stubFetch({
      "/api/asks/pending": { asks: [askBody({ id: "ask-2" })] },
      "/api/asks/ask-1": askBody({ state: "denied", answeredBy: "ana", answeredByName: "Ana" }),
    });
    const queue = await httpSource.load("ask-1" as AskId);
    expect(queue.map((ask) => [ask.id, ask.state.status])).toEqual([
      ["ask-1", "denied"],
      ["ask-2", "pending"],
    ]);
    expect((await httpSource.load("gone" as AskId)).map((ask) => ask.id)).toEqual(["ask-2"]);
  });
});

describe("httpSource.subscribe", () => {
  /** The socket that `connectLive` opens, so a test can send it a live event. */
  class FakeSocket {
    static last: FakeSocket | null = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      FakeSocket.last = this;
    }
    close() {}
    send(event: unknown) {
      this.onmessage?.({ data: JSON.stringify(event) });
    }
  }

  it("re-reads the pending Asks on graph.changed, so a machine labelled meanwhile shows as a choice", async () => {
    const studio = {
      id: "studio",
      label: "studio",
      detail: "linux/arm64",
      sets: ["Deploy machines", "Docker"],
      online: true,
      canApprove: true,
    };
    const routes: Record<string, unknown> = {
      "/api/asks/pending": { asks: [askBody({ placeRunsOn: "Docker", choices: [] })] },
    };
    const paths = stubFetch(routes);
    vi.stubGlobal("window", { location: { protocol: "https:", host: "kit.example.com" } });
    vi.stubGlobal("WebSocket", FakeSocket);
    const onAsk = vi.fn();
    const unsubscribe = httpSource.subscribe(onAsk);
    expect(FakeSocket.last?.url).toBe("wss://kit.example.com/ws");

    routes["/api/asks/pending"] = { asks: [askBody({ placeRunsOn: "Docker", choices: [studio] })] };
    FakeSocket.last?.send({ type: "graph.changed", changeId: "change-1" });
    await vi.waitFor(() => expect(onAsk).toHaveBeenCalled());
    expect(onAsk.mock.calls.map(([ask]) => [ask.id, ask.choices])).toEqual([["ask-1", [studio]]]);
    expect(paths()).toEqual(["/api/asks/pending"]);
    unsubscribe();
  });

  it("asks for a new login when a re-read says that it expired, and takes that back when a read works", async () => {
    const routes: Record<string, unknown> = { "/api/asks/pending": { asks: [askBody()] } };
    const read = routeFetch(routes);
    let login = false;
    vi.stubGlobal("fetch", (url: string) =>
      login ? read(url) : Promise.resolve(new Response(null, { status: 401 })),
    );
    vi.stubGlobal("window", { location: { protocol: "https:", host: "kit.example.com" } });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const unsubscribe = httpSource.subscribe(vi.fn());
    for (const event of [{ type: "graph.changed" }, { type: "ask.answered", askId: "ask-1" }]) {
      login = false;
      FakeSocket.last?.send(event);
      await vi.waitFor(() => expect(reloadView().reason).toBe("login"));
      login = true;
      FakeSocket.last?.send({ type: "graph.changed" });
      await vi.waitFor(() => expect(reloadView().reason).toBeNull());
    }
    unsubscribe();
  });

  it("reads nothing for 100 events in a hidden tab, and the pending Asks once when it returns", async () => {
    const paths = stubFetch({ "/api/asks/pending": { asks: [askBody()] } });
    const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", page);
    vi.stubGlobal("window", { location: { protocol: "https:", host: "kit.example.com" } });
    vi.stubGlobal("WebSocket", FakeSocket);
    const onAsk = vi.fn();
    const unsubscribe = httpSource.subscribe(onAsk);
    for (let turn = 0; turn < 50; turn += 1) {
      FakeSocket.last?.send({ type: "graph.changed", changeId: null });
      FakeSocket.last?.send({ type: "ask.created", askId: "ask-1" });
    }
    expect(paths()).toEqual([]);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(onAsk).toHaveBeenCalledOnce());
    expect(paths()).toEqual(["/api/asks/pending"]);
    unsubscribe();
  });
});
