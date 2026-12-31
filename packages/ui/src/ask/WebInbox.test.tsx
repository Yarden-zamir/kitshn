import { type AskId, base64url } from "@kitshn/core/client";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import MobileInbox, { WebInbox } from "./WebInbox.tsx";
import { keptAsRequest } from "./source.ts";
import { TRY_AGAIN_MS } from "../lib/try-again.ts";
import { useIdentity } from "./use-identity.ts";
import { mapRequestWatcher } from "../lib/map-requests.ts";
import { resultNotice } from "../lib/plugin-op.ts";
import { REQUEST_DENIED } from "../lib/waiting.ts";
import { Identity, JOIN_MS, MANY_READS } from "./identity.ts";
import * as op from "../lib/op.ts";
import { holdPage, reloadView, resetReload } from "../lib/reload.ts";
import { resetSignIn, signInOver } from "../lib/sign-in-over.ts";
import { jsonBody } from "../lib/kernel-fixture.ts";

const origin = "https://home.example";
const person = { origin, installation: "home", member: "sam", email: "sam@example.org", kind: "person" };
const login = { person, expiresAt: Date.now() + 600000 };
const request = {
  id: "one",
  installation: "home",
  caller: "Builder",
  op: "Deploy",
  target: "Blog",
  originDevice: null,
  text: "deploy",
  effects: [],
  expiresAt: Date.now() + 120000,
  state: "pending",
  rows: [
    {
      id: "review",
      kind: "approval",
      nonce: "private",
      label: "Maintainer",
      answered: false,
      validUntil: null,
      actions: ["approve", "deny"],
    },
  ],
};
const inbox = { ...person, person, requests: [request], devices: [] };
const enabled = document.createElement("meta");
enabled.name = "kitshn-identity";
enabled.content = "1";
class Socket {
  static last: Socket;
  constructor() {
    Socket.last = this;
  }
  close = vi.fn();
  onmessage?: (event: MessageEvent) => void;
}
function routes(overrides: Record<string, () => unknown> = {}) {
  const calls = vi.fn(async (path: string, init: RequestInit) => {
    expect(init).toMatchObject({
      cache: "no-store",
      credentials: "same-origin",
      redirect: path.endsWith("/ready") ? "error" : "manual",
      mode: "same-origin",
    });
    const custom = overrides[path];
    if (custom) {
      const value = await custom();
      if (value instanceof Response || (value as Response).type === "opaqueredirect")
        return value as Response;
      return Response.json(value);
    }
    if (path === "/api/identity/refresh") return Response.json(login);
    if (path === "/api/identity/inbox") return Response.json(inbox);
    throw Error("Unexpected call");
  });
  vi.stubGlobal("fetch", calls);
  return calls;
}
const refusal = (reason: string) =>
  Response.json(
    { error: { code: "refused", reason, message: "Verify first.", next: null } },
    { status: 409 },
  );
/** Presses a button once it works: Approve and Verify wait until the request was on screen. */
async function press(name: string) {
  const button = () => screen.getByRole("button", { name });
  await waitFor(() => expect(button().matches(":disabled, :disabled *")).toBe(false));
  fireEvent.click(button());
}
beforeEach(() => {
  vi.spyOn(op, "identityLogin").mockResolvedValue(undefined);
  vi.stubGlobal("location", new URL(origin));
  vi.stubGlobal("WebSocket", Socket);
  document.head.append(enabled);
});
afterEach(() => {
  localStorage.clear();
  enabled.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("leaves unsupported pages and simulations silent", async () => {
  const calls = routes();
  enabled.remove();
  const { result } = renderHook(() => useIdentity(true, "sam"));
  expect(result.current).toBeNull();
  render(<MobileInbox opened="one" />);
  await screen.findByText(/unavailable/);
  expect(calls).not.toHaveBeenCalled();
});

it("ignores socket contents, reconciles the badge and removes actions on account change", async () => {
  let current = inbox;
  const calls = routes({ "/api/identity/inbox": () => current });
  const { result } = renderHook(() => useIdentity(true, "sam"));
  await waitFor(() => expect(result.current?.count).toBe(1));
  expect(result.current?.fresh).toHaveLength(1);
  act(() => result.current?.dismiss());
  expect(result.current?.fresh).toHaveLength(0);
  const invalidate = () =>
    act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: JSON.stringify(inbox) })));
  current = { ...inbox, requests: [] };
  await invalidate();
  await waitFor(() => expect(result.current?.count).toBe(0));
  current = { ...inbox, person: { ...person, email: "other@example.org" } };
  await invalidate();
  await waitFor(() => expect(result.current?.state).toBe("other-account"));
  expect([result.current?.count, result.current?.known]).toEqual([0, false]);
  expect(Socket.last.close).toHaveBeenCalledOnce();
  expect(calls.mock.calls.some(([path]) => path.endsWith("capabilities"))).toBe(false);
});

it.each([
  ["somebody said no to a change", { state: "denied" }, REQUEST_DENIED],
  [
    "a change went through that kitshn carried out itself",
    { state: "consumed" },
    "Everybody approved, and it went ahead.",
  ],
])("says that %s, which kitshn tells only whoever asks for that request", async (_, end, text) => {
  // Only an open request comes by itself. One that is over comes when the page names it.
  let answered = { ...request, id: "mine", caller: "sam", state: "pending" };
  const calls = vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/api/identity/refresh") return Response.json(login);
    const { opened = [] } = JSON.parse(init.body as string) as { opened?: string[] };
    const shown = answered.state === "pending" || opened.includes("mine");
    return Response.json({ ...inbox, requests: shown ? [answered] : [] });
  });
  vi.stubGlobal("fetch", calls);
  const said: string[] = [];
  renderHook(() => useIdentity(true, "sam", false, (text) => said.push(text)));
  await waitFor(() => expect(mapRequestWatcher()).toBeDefined());
  act(() => void mapRequestWatcher()!("mine", { retry: vi.fn() }));
  await waitFor(() => expect(said).toEqual([expect.stringContaining("Waiting for Maintainer")]));
  answered = { ...answered, ...end };
  await act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" })));
  await waitFor(() => expect(said.at(-1)).toBe(text));
});

it("tries the login of a tab again after it failed, and then follows its requests", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let works = false;
    routes({
      "/api/identity/refresh": () => (works ? login : refusal("signed-out")),
    });
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.state).toBe("offline"));
    expect(result.current?.trying).toBe(true);
    // It does not hear of an answer, so it promises nothing.
    expect(mapRequestWatcher()).toBeUndefined();
    const asked = { ok: false, askId: "one" as AskId, identityRequest: true } as const;
    expect(resultNotice(asked)).toContain("do the same again here");
    works = true;
    await act(() => vi.advanceTimersByTimeAsync(TRY_AGAIN_MS[0]!));
    await waitFor(() => expect(result.current?.count).toBe(1));
    expect(resultNotice(asked)).toContain("this happens by itself");
  } finally {
    vi.useRealTimers();
  }
});

it("begins no login by itself once kitshn ended it, and one after the change of its own person", async () => {
  let ended = false;
  const begins = vi.fn(() => {
    ended = false;
    return login;
  });
  const signedOut = () =>
    Response.json({ error: { code: "refused", reason: "signed-out", message: "Ended." } }, { status: 403 });
  const window = vi.spyOn(op, "identityLogin");
  routes({
    "/api/identity/refresh": () => (ended ? signedOut() : login),
    "/api/identity/inbox": () => (ended ? signedOut() : inbox),
    "/api/identity/capabilities": begins,
  });
  const { result } = renderHook(() => useIdentity(true, "sam"));
  await waitFor(() => expect(result.current?.count).toBe(1));
  ended = true;
  await act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" })));
  await waitFor(() => expect(result.current?.state).toBe("ended"));
  // Somebody can have ended it on purpose, so a look at the page is no reason for a new one.
  await act(async () => globalThis.dispatchEvent(new Event("focus")));
  expect(begins).not.toHaveBeenCalled();
  await act(async () => result.current?.signInAgain());
  await waitFor(() => expect(result.current?.count).toBe(1));
  expect(begins).toHaveBeenCalledOnce();
  expect(window).not.toHaveBeenCalled();
});

it("reads the Inbox again a few times after a read failed, because no event comes a second time", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let works = true;
    let open = true;
    const mine = { ...request, id: "mine", caller: "sam", state: "pending" };
    const calls = routes({
      "/api/identity/inbox": () => {
        if (!works) throw new TypeError("Failed to fetch");
        return { ...inbox, requests: [open ? mine : { ...mine, state: "denied" }] };
      },
    });
    const said: string[] = [];
    renderHook(() => useIdentity(true, "sam", false, (text) => said.push(text)));
    await waitFor(() => expect(mapRequestWatcher()).toBeDefined());
    act(() => void mapRequestWatcher()!("mine", { retry: vi.fn() }));
    await waitFor(() => expect(said).toEqual([expect.stringContaining("Waiting for Maintainer")]));
    const reads = () => calls.mock.calls.filter(([path]) => path === "/api/identity/inbox").length;
    [works, open] = [false, false];
    const before = reads();
    await act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" })));
    await waitFor(() => expect(reads()).toBe(before + 1));
    for (const wait of TRY_AGAIN_MS) await act(() => vi.advanceTimersByTimeAsync(wait + 100));
    await act(() => vi.advanceTimersByTimeAsync(200_000));
    expect(reads()).toBe(before + 1 + TRY_AGAIN_MS.length);
    expect(said).toHaveLength(1);
    // A look at the tab reads it.
    works = true;
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(said.at(-1)).toBe(REQUEST_DENIED));
  } finally {
    vi.useRealTimers();
  }
});

it("reads the Inbox only a few times, however often something asks for it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const calls = routes();
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.count).toBe(1));
    calls.mockClear();
    const reads = () => calls.mock.calls.filter(([path]) => path === "/api/identity/inbox").length;
    // Ten seconds of a fault, with a hundred reads a second.
    for (let turn = 0; turn < 1_000; turn += 1) {
      Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" }));
      await act(() => vi.advanceTimersByTimeAsync(10));
    }
    expect(reads()).toBeLessThanOrEqual(MANY_READS.most + MANY_READS.within / MANY_READS.gap + 1);
    // Once it is calm, the next one goes out at once again, and nothing is missing.
    await act(() => vi.advanceTimersByTimeAsync(MANY_READS.within + MANY_READS.gap));
    const before = reads();
    await act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" })));
    await waitFor(() => expect(reads()).toBe(before + 1), { timeout: 100 });
  } finally {
    vi.useRealTimers();
  }
});

it("looks once at changes of the map that come close together, and at once at a request", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const calls = routes();
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.count).toBe(1));
    // The look at the start is over.
    await act(() => vi.advanceTimersByTimeAsync(MANY_READS.within + JOIN_MS));
    calls.mockClear();
    const reads = () => calls.mock.calls.filter(([path]) => path === "/api/identity/inbox").length;
    const hears = (data: string) =>
      act(async () => {
        Socket.last.onmessage?.(new MessageEvent("message", { data }));
        await vi.advanceTimersByTimeAsync(10);
      });
    const map = '{"type":"changed","map":true}';
    await hears(map);
    expect(reads()).toBe(1);
    // Alone, it needs no second look.
    await act(() => vi.advanceTimersByTimeAsync(JOIN_MS));
    expect(reads()).toBe(1);
    // A hundred changes in five seconds.
    for (let turn = 0; turn < 100; turn += 1) {
      await hears(map);
      await act(() => vi.advanceTimersByTimeAsync(40));
    }
    expect(reads()).toBeLessThanOrEqual(1 + 1 + Math.ceil(5_000 / JOIN_MS));
    // The last one counts too.
    const before = reads();
    await act(() => vi.advanceTimersByTimeAsync(JOIN_MS));
    expect(reads()).toBe(before + 1);
    await hears(map);
    expect(reads()).toBe(before + 1);
    await hears('{"type":"changed"}');
    expect(reads()).toBe(before + 2);
    // That look was newer than the change that waited.
    await act(() => vi.advanceTimersByTimeAsync(JOIN_MS * 2));
    expect(reads()).toBe(before + 2);
  } finally {
    vi.useRealTimers();
  }
});

it("reads nothing in a hidden tab, and catches up when it returns", async () => {
  const calls = routes();
  const { result } = renderHook(() => useIdentity(true, "sam"));
  await waitFor(() => expect(result.current?.count).toBe(1));
  render(<MobileInbox opened="one" />);
  await screen.findByText("Approve");
  // The open request also asks for its share for a while, a moment after it is on screen.
  await waitFor(() => expect(calls.mock.calls.map(([path]) => path)).toContain("/api/identity/offer"));
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  calls.mockClear();
  await act(async () => {
    Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" }));
    window.dispatchEvent(new Event("online"));
  });
  expect(calls).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(calls).toHaveBeenCalled());
});

it("asks for a reload once an owner turned combined approvals off", async () => {
  let off = false;
  routes({
    "/api/identity/inbox": () =>
      off ? Response.json({}, { status: 404, headers: { "Kitshn-Identity": "off" } }) : inbox,
  });
  const { result } = renderHook(() => useIdentity(true, "sam"));
  await waitFor(() => expect(result.current?.count).toBe(1));
  expect(reloadView().reason).toBeNull();
  off = true;
  await act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" })));
  await waitFor(() => expect(reloadView().reason).toBe("rules"));
  resetReload();
});

it("rejects a different map viewer and duplicate request IDs", async () => {
  const calls = routes({ "/api/identity/inbox": () => ({ ...inbox, requests: [request, request] }) });
  const { result } = renderHook(() => useIdentity(true, "other"));
  await waitFor(() => expect(result.current?.state).toBe("other-account"));
  expect(calls).toHaveBeenCalledOnce();
  render(<MobileInbox opened="one" />);
  await screen.findByText("Could not refresh requests.");
  expect(screen.queryByText("Approve")).toBeNull();
});

/** What kitshn says beside the queue: these answers have to prove a passkey first. */
const need = (action: string, methods = ["access-passkey"]) => ({
  requestId: "one",
  rowId: "review",
  action,
  requirements: [{ id: "extra", methods, maxAgeMs: 600000 }],
});

it("sends a passkey and its answer in one call, once, and only for the version that the person read", async () => {
  for (const changes of [false, true]) {
    let changed = false;
    const calls = routes({
      "/api/identity/inbox": () => ({
        ...inbox,
        needs: [need("approve")],
        ...(changed && { requests: [{ ...request, text: "deploy something else" }] }),
      }),
      "/op/passkey/identity/answer": () => {
        throw Error("lost reply");
      },
    });
    const sent = (path: string) =>
      calls.mock.calls.filter(([url]) => path === url).map(([, init]) => jsonBody(init.body));
    if (changes)
      // The page hears of the change while the window is open.
      vi.mocked(op.identityLogin).mockImplementationOnce(async () => {
        changed = true;
        window.dispatchEvent(new Event("focus"));
        await new Promise((done) => setTimeout(done, 20));
      });
    const view = render(<MobileInbox opened="one" />);
    await press("Approve");
    if (changes) {
      await screen.findByText(/request changed/i);
      await act(() => new Promise((done) => setTimeout(done, 50)));
      expect(sent("/op/passkey/identity/answer")).toHaveLength(0);
    } else {
      await screen.findByText(/Response unconfirmed/);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(op.identityLogin).toHaveBeenCalledWith("passkey", expect.anything());
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await screen.findByText("Approve");
      // A lost reply is no reason to send it again.
      const response = { action: "approve", requestId: "one", rowId: "review", nonce: "private" };
      expect(sent("/op/passkey/identity/answer")).toEqual([
        { response, viewer: "sam", purpose: "access", requirement: "extra" },
      ]);
    }
    expect(sent("/api/identity/respond")).toEqual([]);
    view.unmount();
  }
});

it("drops a disconnected session and never replays a delayed answer after closing", async () => {
  const pending = Promise.withResolvers<unknown>();
  const calls = routes({ "/api/identity/respond": () => pending.promise });
  const view = render(<MobileInbox opened="one" />);
  await press("Deny");
  const sent = () => calls.mock.calls.filter(([path]) => /respond|requirements/.test(path)).length;
  await waitFor(() => expect(sent()).toBe(1));
  view.unmount();
  await act(async () => pending.resolve(refusal("verify-first")));
  expect(Socket.last.close).toHaveBeenCalledOnce();
  expect(sent()).toBe(1);
});

/** The calls of one press on Approve, up to the answer that kitshn took, and what was open before the first one. */
async function pressed(
  overrides: Record<string, () => unknown>,
  needs: readonly object[] = [],
  says?: RegExp,
) {
  const calls = routes({
    "/api/identity/inbox": () => ({ ...inbox, needs, devices }),
    ...overrides,
  });
  const view = render(<MobileInbox opened="one" />);
  await waitFor(() => expect(calls.mock.calls.some(([path]) => path.endsWith("offer"))).toBe(true));
  const before = calls.mock.calls.map(([path]) => path.replace(/^.*identity\//, ""));
  calls.mockClear();
  await press("Approve");
  await waitFor(() => expect(calls.mock.calls.map(([path]) => path)).toContain("/api/identity/inbox"));
  if (says) await screen.findByText(says);
  view.unmount();
  const paths = calls.mock.calls.map(([path]) => path.replace(/^.*identity\//, ""));
  return { before, after: paths.slice(0, paths.indexOf("inbox")) };
}
let devices: readonly object[] = [];
const accepts = () => ({ accepted: true });

it("sends one call for a press, also with a passkey", async () => {
  devices = [];
  expect((await pressed({ "/api/identity/respond": accepts })).after).toEqual(["respond"]);
  expect(op.identityLogin).not.toHaveBeenCalled();
  expect((await pressed({ "/op/passkey/identity/answer": accepts }, [need("approve")])).after).toEqual([
    "answer",
  ]);
  expect(op.identityLogin).toHaveBeenCalledOnce();
  // The queue did not say it yet, such as after a change of the share.
  let first = true;
  const late = await pressed({
    "/api/identity/respond": () => refusal("verify-first"),
    "/api/identity/requirements": () => ({ requirements: need("approve").requirements }),
    "/op/passkey/identity/answer": accepts,
  });
  expect(late.after).toEqual(["respond", "requirements", "answer"]);
  // Two different passkeys, one after the other.
  const two = await pressed(
    {
      "/api/identity/requirements": () => ({ requirements: [{ id: "other", methods: ["access-passkey"] }] }),
      "/op/passkey/identity/answer": () => (first ? ((first = false), refusal("verify-first")) : accepts()),
    },
    [need("approve")],
  );
  expect(two.after).toEqual(["answer", "requirements", "answer"]);
});

it("takes no request to move something for a changed one", async () => {
  routes({ "/api/identity/inbox": () => ({ ...inbox, moves: { one: "home-lab" } }) });
  const client = renderHook(() => useIdentity(true, "sam"));
  await waitFor(() => expect(client.result.current?.requests).toHaveLength(1));
  expect(client.result.current!.requests[0]).toMatchObject({ movesTo: "home-lab" });
  const reads = vi.spyOn(client.result.current!.state as Identity, "load");
  render(<WebInbox connection={client.result.current!} standing={client.result.current!.requests} />);
  await waitFor(() => expect(reads).toHaveBeenCalled());
  await act(async () => void (await reads.mock.results[0]!.value));
  expect(screen.queryByText(/This request changed/)).toBeNull();
  expect(screen.getByRole("button", { name: "Approve" })).toBeDefined();
});

describe("a passkey login that this page saw in the last ten minutes", () => {
  const redirect = () => ({ type: "opaqueredirect", status: 0 }) as Response;
  const signedOut = (reason: string) =>
    Response.json({ error: { code: "refused", reason, message: "Too old.", next: null } }, { status: 403 });
  /** One request, answered with the window. Then a second one, whose calls get these answers. */
  async function second(answers: (() => unknown)[], after = 0) {
    devices = [];
    let id = "one";
    const replies: (() => unknown)[] = [accepts];
    const calls = vi.fn(async (path: string) => {
      if (path === "/api/identity/refresh") return Response.json(loginOf());
      if (path === "/api/identity/inbox") {
        const requests = [{ ...request, id }];
        return Response.json({ ...inbox, requests, needs: [{ ...need("approve"), requestId: id }] });
      }
      if (path !== "/op/passkey/identity/answer") return Response.json({}, { status: 500 });
      const value = await replies.shift()!();
      return "type" in (value as object) ? (value as Response) : Response.json(value);
    });
    vi.stubGlobal("fetch", calls);
    const sent = () => calls.mock.calls.filter(([path]) => path.endsWith("/answer")).length;
    const client = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(client.result.current?.state).toBeInstanceOf(Identity));
    const show = () =>
      render(<WebInbox connection={client.result.current!} standing={[{ ...request, id } as never]} />);
    const first = show();
    await press("Approve");
    await waitFor(() => expect(sent()).toBe(1));
    await screen.findByText(/You approved/);
    first.unmount();
    expect(vi.mocked(op.identityLogin)).toHaveBeenCalledTimes(1);
    vi.mocked(op.identityLogin).mockClear();
    calls.mockClear();
    id = "two";
    replies.push(...answers);
    if (after) (client.result.current!.state as Identity).passkeyAt -= after;
    show();
    await press("Approve");
    return { sent };
  }
  const loginOf = () => ({ person, expiresAt: Date.now() + 600000 });

  it("sends the answer without a window", async () => {
    const { sent } = await second([accepts]);
    await screen.findByText(/You approved/);
    expect([sent(), vi.mocked(op.identityLogin).mock.calls.length]).toEqual([1, 0]);
  });
  it("opens the window first once it is nearly over", async () => {
    const { sent } = await second([accepts], 9 * 60_000);
    await screen.findByText(/You approved/);
    expect([sent(), vi.mocked(op.identityLogin).mock.calls.length]).toEqual([1, 1]);
  });
  it.each([
    ["Cloudflare asks for a login", redirect],
    ["kitshn finds it too old", () => signedOut("passkey-too-old")],
    ["it is from before a sign-out", () => signedOut("passkey-from-before")],
  ])("opens the window late and sends it once more where %s", async (_, answer) => {
    const { sent } = await second([answer, accepts]);
    await screen.findByText(/You approved/);
    expect([sent(), vi.mocked(op.identityLogin).mock.calls.length]).toEqual([2, 1]);
  });
  it("shows the button at once where the browser blocks the late window", async () => {
    vi.mocked(op.identityLogin)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new op.OpTransportError(401, "blocked", true));
    const { sent } = await second([redirect, accepts]);
    const dialog = await screen.findByRole("dialog");
    expect(screen.queryByText(/unconfirmed|Nothing was sent/)).toBeNull();
    expect(sent()).toBe(1);
    fireEvent.click(within(dialog).getByRole("button", { name: /passkey/i }));
    await screen.findByText(/You approved/);
    expect(sent()).toBe(2);
  });
  it.each([
    ["a lost reply", () => Promise.reject(new TypeError("lost")), /Response unconfirmed/],
    ["an error of the server", () => Response.json({}, { status: 500 }), /Response unconfirmed/],
    ["another refusal", () => refusal("request-changed"), /Verify first\./],
  ])("sends nothing again after %s", async (_, answer, words) => {
    const { sent } = await second([answer]);
    await screen.findByText(words);
    await act(() => new Promise((done) => setTimeout(done, 30)));
    expect([sent(), vi.mocked(op.identityLogin).mock.calls.length]).toEqual([1, 0]);
  });
  it("says that nothing was sent where Cloudflare still asks after the window", async () => {
    const { sent } = await second([redirect, redirect]);
    await screen.findByText(/Nothing was sent/);
    expect(sent()).toBe(2);
  });
});

it("says that nothing was sent where the login at Cloudflare ended", async () => {
  devices = [];
  const stopped = () => ({ type: "opaqueredirect", status: 0 }) as Response;
  const { after } = await pressed({ "/api/identity/respond": stopped }, [], /^Nothing was sent/);
  expect(after).toEqual(["respond"]);
});

it("fetches the challenge of a key as the request comes on screen, and none for anybody without a key", async () => {
  vi.stubGlobal("isSecureContext", true);
  class Key {
    id = "key";
    toJSON() {
      return { id: this.id };
    }
  }
  vi.stubGlobal("PublicKeyCredential", Key);
  const get = vi.fn(async () => new Key());
  vi.stubGlobal("navigator", { credentials: { get } });
  const text = new TextEncoder().encode(JSON.stringify(["browser", "key"]));
  const id = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", text)));
  const purpose = "key:" + id;
  let left = 110_000;
  const answers = {
    "/api/identity/challenge": () => ({ purpose, nonce: "a".repeat(43), expires: Date.now() + left }),
    "/api/identity/answer": accepts,
  };
  const needs = [need("approve", ["browser-webauthn"]), need("deny", ["browser-webauthn"])];
  devices = [{ id, label: "browser", expiresAt: null }];
  const early = await pressed(answers, needs);
  expect(early.before.filter((path) => path === "challenge")).toHaveLength(1);
  expect(early.after).toEqual(["answer"]);
  expect(get).toHaveBeenCalledOnce();
  // One that is about to end is no use, so the press fetches another one.
  left = 5_000;
  expect((await pressed(answers, needs)).after).toEqual(["challenge", "answer"]);
  // Nothing to prove, and no key.
  left = 110_000;
  const nothing = await pressed({ ...answers, "/api/identity/respond": accepts });
  expect([nothing.before.includes("challenge"), nothing.after]).toEqual([false, ["respond"]]);
  devices = [];
  const both = [need("approve", ["access-passkey", "browser-webauthn"])];
  const without = await pressed({ "/op/passkey/identity/answer": accepts }, both);
  expect([without.before.includes("challenge"), without.after]).toEqual([false, ["answer"]]);
});

it("never reads the queue twice at the same moment, whoever asks, and names the ones that are over", async () => {
  let running = 0;
  let most = 0;
  const gate = { open: Promise.resolve() };
  const over = {
    ...request,
    state: "consumed",
    rows: [{ ...request.rows[0], answered: true, actions: [], nonce: null }],
  };
  const queue = { ...inbox, requests: [{ ...request, id: "two" }] };
  const calls = vi.fn(async (_: string, init: RequestInit) => {
    most = Math.max(most, ++running);
    await gate.open;
    running--;
    const { opened = [] } = jsonBody(init.body) as { opened?: string[] };
    return Response.json(opened.includes("one") ? { ...queue, requests: [over, ...queue.requests] } : queue);
  });
  vi.stubGlobal("fetch", calls);
  const client = new Identity(
    { origin, installation: "home", member: "sam", email: person.email },
    Date.now() + 60000,
    () => {},
  );
  const all = await Promise.all([client.load(), client.load("two"), client.load("one")]);
  expect(calls).toHaveBeenCalledTimes(1);
  expect(new Set(all).size).toBe(1);
  expect(all[0]!.requests.map(({ id }) => id).sort()).toEqual(["one", "two"]);
  calls.mockClear();
  const held = Promise.withResolvers<void>();
  gate.open = held.promise;
  const first = client.load("one");
  await waitFor(() => expect(calls).toHaveBeenCalledOnce());
  // Messages during a read cause one more after it, and not one for each.
  const later = [client.load("one"), client.load("two"), client.load()];
  held.resolve();
  expect((await first).requests).toHaveLength(2);
  await Promise.all(later);
  expect(calls).toHaveBeenCalledTimes(2);
  expect(most).toBe(1);
  client.close();
});

it("reads again after a read that failed", async () => {
  let fails = true;
  vi.stubGlobal("fetch", async () => (fails ? Response.json({}, { status: 500 }) : Response.json(inbox)));
  const client = new Identity(
    { origin, installation: "home", member: "sam", email: person.email },
    Date.now() + 60000,
    () => {},
  );
  const [one, two] = [client.load(), client.load()];
  await expect(one).rejects.toThrow();
  await expect(two).rejects.toThrow();
  fails = false;
  expect((await client.load()).requests).toHaveLength(1);
  client.close();
});

const verifying = {
  ...request,
  names: { caller: "The Builder", target: "Our blog" },
  rows: [{ ...request.rows[0], kind: "verification", actions: ["verify"] }],
};
it("opens the passkey login with the press on Verify, and closes it once the request ended", async () => {
  let window: AbortSignal | undefined;
  vi.mocked(op.identityLogin).mockImplementation(
    (_, signal) =>
      new Promise((_, reject) => {
        window = signal;
        signal?.addEventListener("abort", () => reject(new Error("closed")));
      }),
  );
  let resolved = false;
  const calls = routes({
    "/api/identity/inbox": () => ({ ...inbox, requests: resolved ? [] : [verifying] }),
  });
  render(<MobileInbox opened="one" />);
  await screen.findByText("The Builder");
  expect(screen.getAllByText("Our blog").length).toBeGreaterThan(0);
  expect(screen.queryByText("Blog")).toBeNull();
  await press("Verify");
  await waitFor(() => expect(window?.aborted).toBe(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  resolved = true;
  await act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: "{}" })));
  await screen.findByText(/This request is over/);
  expect(window?.aborted).toBe(true);
  expect(calls.mock.calls.some(([path]) => path.endsWith("respond"))).toBe(false);
});

it("asks for another press when the browser blocks the passkey window, and stops asking once the request ended", async () => {
  vi.mocked(op.identityLogin).mockRejectedValue(new op.OpTransportError(401, "blocked", true));
  let resolved = false;
  const calls = routes({
    "/api/identity/inbox": () => ({
      ...inbox,
      requests: resolved ? [] : [verifying],
    }),
  });
  render(<MobileInbox opened="one" />);
  await press("Verify");
  await screen.findByRole("dialog");
  resolved = true;
  await act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: '{"type":"changed"}' })));
  await screen.findByText(/This request is over/);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(calls.mock.calls.some(([path]) => path.endsWith("challenge") || path.endsWith("respond"))).toBe(
    false,
  );
});

it("expires an idle review, and a press signs in only to the pinned account", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let account = person;
    const calls = routes({
      "/api/identity/refresh": () => ({ person: account, expiresAt: Date.now() + 1000 }),
    });
    const { result } = renderHook(() => useIdentity(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5);
    });
    expect(result.current?.state).toMatchObject({ account: expect.objectContaining({ member: "sam" }) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current?.state).toBe("ended");
    expect(Socket.last.close).toHaveBeenCalledOnce();
    // It never signs in by itself.
    await act(async () => void (await vi.advanceTimersByTimeAsync(200_000)));
    expect(calls).toHaveBeenCalledTimes(1);
    await act(async () => result.current?.signIn());
    expect(result.current?.state).toMatchObject({
      account: expect.objectContaining({ installation: "home" }),
    });
    expect(calls.mock.calls.map(([path]) => path)).toEqual(Array(2).fill("/api/identity/refresh"));
    expect(op.identityLogin).not.toHaveBeenCalled();
    account = { ...person, installation: "elsewhere" };
    await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
    await act(async () => result.current?.signIn());
    expect(result.current?.state).toBe("other-account");
  } finally {
    vi.useRealTimers();
  }
});

it("sends a denial once and trusts only the refreshed inbox for dismissal", async () => {
  let complete = false;
  const calls = routes({
    "/api/identity/inbox": () => (complete ? { ...inbox, requests: [] } : inbox),
    "/api/identity/requirements": () => ({ requirements: [] }),
    "/api/identity/respond": () => {
      complete = true;
      return { accepted: true };
    },
  });
  render(<MobileInbox opened="one" />);
  fireEvent.click(await screen.findByText("Deny"));
  await screen.findByText(/This request is over/);
  const replies = calls.mock.calls.filter(([path]) => path.endsWith("/respond"));
  expect(replies).toHaveLength(1);
  expect(jsonBody(replies[0]?.[1].body)).toEqual({
    response: { requestId: "one", rowId: "review", action: "deny", nonce: "private" },
    viewer: "sam",
  });
});

describe("once the login of the page is over", () => {
  const no = (reason: string) =>
    Response.json({ error: { code: "refused", reason, message: "No.", next: null } }, { status: 403 });
  /** What a fetch gives for the redirect of Cloudflare to its sign-in. */
  const toCloudflare = () => ({ type: "opaqueredirect", status: 0, headers: new Headers() }) as Response;
  const event = () =>
    act(async () => Socket.last.onmessage?.(new MessageEvent("message", { data: '{"type":"changed"}' })));

  it.each([
    ["kitshn ended it", () => no("signed-out")],
    ["Cloudflare asks again", toCloudflare],
  ])("says so with one button that signs in right there: %s", async (_, ends) => {
    let over = false;
    const calls = routes({
      "/api/identity/refresh": () => (over ? ends() : login),
      "/api/identity/inbox": () => (over ? ends() : inbox),
      "/api/identity/capabilities": () => {
        over = false;
        return login;
      },
    });
    vi.mocked(op.identityLogin).mockImplementation(async () => {
      over = false;
    });
    render(<MobileInbox opened="one" />);
    await screen.findByRole("button", { name: "Approve" });
    over = true;
    await event();
    expect((await screen.findByRole("alert")).textContent).toBe("Your login ended. Sign in again.");
    expect(screen.getAllByRole("button").map((each) => each.textContent)).toEqual(["Sign in"]);
    const before = calls.mock.calls.length;
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(calls).toHaveBeenCalledTimes(before);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    // The window opens only where Cloudflare has to ask.
    expect(op.identityLogin).toHaveBeenCalledTimes(ends === toCloudflare ? 1 : 0);
  });

  it("asks Cloudflare in a window when kitshn refuses the sign-in that the browser still has", async () => {
    let fresh = false;
    routes({
      "/api/identity/refresh": () => (fresh ? login : no("signed-out")),
      "/api/identity/capabilities": () => no("signed-out"),
    });
    vi.mocked(op.identityLogin).mockImplementation(async () => {
      fresh = true;
    });
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.state).toBe("ended"));
    expect([result.current?.trying, vi.mocked(op.identityLogin).mock.calls.length]).toEqual([false, 0]);
    await act(async () => result.current?.signIn());
    await waitFor(() => expect(result.current?.count).toBe(1));
    expect(op.identityLogin).toHaveBeenCalledOnce();
  });

  it("opens the window at once with the next press when the browser blocked the first one", async () => {
    routes({ "/api/identity/refresh": toCloudflare });
    vi.mocked(op.identityLogin).mockRejectedValue(new Error("blocked"));
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.state).toBe("ended"));
    for (const times of [1, 2]) {
      await act(async () => result.current?.signIn());
      expect([result.current?.state, vi.mocked(op.identityLogin).mock.calls.length]).toEqual([
        "ended",
        times,
      ]);
    }
  });

  it("goes on with the other account of this browser only after a press, on a new page", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", Object.assign(new URL(origin), { reload }));
    const other = { ...person, member: "robin", email: "robin@example.org" };
    let now = person;
    const calls = routes({
      "/api/identity/refresh": () => (now === person ? login : no("another-account")),
      "/api/identity/inbox": () => (now === person ? inbox : no("another-account")),
      "/api/identity/capabilities": () => ({ ...login, person: other }),
    });
    render(<MobileInbox opened="one" />);
    await screen.findByRole("button", { name: "Approve" });
    now = other;
    await event();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This browser has another account now. Sign in again.",
    );
    const asked = () => calls.mock.calls.filter(([path]) => path === "/api/identity/capabilities");
    expect([asked(), reload.mock.calls]).toEqual([[], []]);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(jsonBody(asked()[0]![1].body)).toEqual({ version: 1, replace: true });
  });
});

describe("a browser that other tabs and other people use too", () => {
  const no = (reason: string) =>
    Response.json({ error: { code: "refused", reason, message: "No.", next: null } }, { status: 403 });
  const toCloudflare = () => ({ type: "opaqueredirect", status: 0, headers: new Headers() }) as Response;

  it("goes on when another tab of the same person signed in first", async () => {
    // Both tabs open after their login ended. The other one was first, so this one finds its login.
    let signedIn = false;
    const calls = routes({
      "/api/identity/refresh": () => (signedIn ? login : no("signed-out")),
      "/api/identity/capabilities": () => {
        signedIn = true;
        return no("another-account");
      },
    });
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.count).toBe(1));
    const begins = calls.mock.calls.filter(([path]) => path === "/api/identity/capabilities");
    expect(begins.map(([, init]) => jsonBody(init.body))).toEqual([{ version: 1 }]);
  });

  it.each([
    ["the login at Cloudflare is over", toCloudflare],
    ["it is from before everybody was signed out", () => no("signed-out")],
  ])("asks Cloudflare before another account takes over: %s", async (_, refuses) => {
    const reload = vi.fn();
    vi.stubGlobal("location", Object.assign(new URL(origin), { reload }));
    let fresh = false;
    const calls = routes({
      "/api/identity/refresh": () => no("another-account"),
      // Without a press, kitshn leaves the login of the account before alone.
      "/api/identity/capabilities": () =>
        (jsonBody(calls.mock.calls.at(-1)![1].body) as { replace?: true }).replace !== true
          ? no("another-account")
          : fresh
            ? login
            : refuses(),
    });
    vi.mocked(op.identityLogin).mockImplementation(async () => {
      fresh = true;
    });
    const { result } = renderHook(() => useIdentity(true, "robin"));
    const state = async (now: string) => waitFor(() => expect(result.current?.state).toBe(now));
    const press = () => act(async () => result.current?.signIn());
    await state("other-account");
    await press();
    await state("ended");
    expect(op.identityLogin).not.toHaveBeenCalled();
    // The window opens at once with this press. The browser still has the login of the account before.
    await press();
    expect(op.identityLogin).toHaveBeenCalledOnce();
    await state("other-account");
    expect(reload).not.toHaveBeenCalled();
    await press();
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe("a sign-out", () => {
  const ok = () => ({ accepted: true });
  it.each([
    ["with a passkey login", ok, ok, "signed-out"],
    // Cloudflare answers with its login page.
    [
      "without a passkey login",
      () => ({ type: "opaqueredirect", status: 0, headers: new Headers() }),
      ok,
      "signed-out",
    ],
    ["where the passkey address fails", () => new Response("", { status: 502 }), ok, "unknown"],
    [
      "where the passkey address does not answer",
      () => Promise.reject(new TypeError("Failed")),
      ok,
      "unknown",
    ],
    ["where kitshn fails", ok, () => new Response("", { status: 502 }), "unknown"],
  ] as const)("%s", async (_, passkey, plain, state) => {
    routes({
      "/op/passkey/identity/logout": passkey as never,
      "/api/identity/logout": plain as never,
    });
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.count).toBe(1));
    await act(async () => result.current?.signOut());
    expect(result.current?.state).toBe(state);
  });
});

describe("after this sign-in at Cloudflare was signed out here", () => {
  const logout = "/cdn-cgi/access/logout?returnTo=" + encodeURIComponent("https://home.example/ask/one");
  const ended = (status: number, body: object) =>
    Response.json(body, { status, headers: { "Kitshn-Sign-In": "ended" } });
  const no = () => ended(403, { error: { code: "refused", reason: "signed-out", message: "No." } });
  const page = () => {
    const assign = vi.fn();
    const at = new URL(origin + "/ask/one?request=1#secret");
    vi.stubGlobal("location", Object.assign(at, { assign, reload: vi.fn() }));
    return assign;
  };
  beforeEach(resetReload);
  afterEach(() => {
    resetReload();
    resetSignIn();
    sessionStorage.clear();
  });

  it("signs out at Cloudflare with the first press, and tries the old sign-in no more", async () => {
    const assign = page();
    let over = false;
    routes({
      "/api/identity/refresh": () => (over ? no() : login),
      "/api/identity/logout": () => {
        over = true;
        return ended(200, { accepted: true });
      },
      "/op/passkey/identity/logout": () => ({ accepted: true }),
      "/api/identity/capabilities": no,
    });
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.count).toBe(1));
    await act(async () => result.current?.signOut());
    expect(result.current?.state).toBe("signed-out");
    render(<WebInbox connection={result.current!} />);
    expect(
      screen.getByText("Signing in again also signs you out of other apps behind Cloudflare Access."),
    ).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    // It names the page, and nothing that stands behind its path.
    expect(assign.mock.calls).toEqual([[logout]]);
    expect(op.identityLogin).not.toHaveBeenCalled();
  });

  it("learns nothing about this sign-in from an answer to the passkey", async () => {
    const accepted = { accepted: true };
    routes({
      "/api/identity/logout": () => ended(200, accepted),
      "/op/passkey/identity/logout": () => accepted,
    });
    const client = new Identity(person, Date.now() + 60_000, vi.fn());
    const { signal } = new AbortController();
    await client.send("logout", {}, signal);
    expect(signInOver()).toBe("leave");
    await client.send("logout", {}, signal, true);
    expect(signInOver()).toBe("leave");
    client.close();
  });

  it("waits with it for unfinished work", async () => {
    const assign = page();
    routes({ "/api/identity/refresh": no, "/api/identity/capabilities": no });
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.state).toBe("ended"));
    const release = holdPage();
    await act(async () => result.current?.signIn());
    expect(assign).not.toHaveBeenCalled();
    release();
    expect(assign).toHaveBeenCalledExactlyOnceWith(logout);
  });

  it("says so and stops when kitshn still refuses after that", async () => {
    page();
    let works = false;
    routes({
      "/api/identity/refresh": () => (works ? login : no()),
      "/api/identity/capabilities": no,
    });
    const first = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(first.result.current?.state).toBe("ended"));
    await act(async () => first.result.current?.signIn());
    first.unmount();
    resetReload();
    // The person comes back to a new page.
    const { result } = renderHook(() => useIdentity(true, "sam"));
    await waitFor(() => expect(result.current?.state).toBe("ended"));
    const { unmount } = render(<WebInbox connection={result.current!} />);
    expect(screen.getByRole("alert").textContent).toBe(
      "kitshn still refuses this sign-in. Wait a minute, then reload this page.",
    );
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    // A sign-in that works ends that, so the next sign-out has its way again.
    works = true;
    await act(async () => result.current?.signInAgain());
    await waitFor(() => expect(result.current?.count).toBe(1));
    expect([signInOver(), sessionStorage.getItem("kitshn:sign-in-again")]).toEqual([null, null]);
  });
});

it("holds the page while the passkey sheet is open, for a proof and for an enrollment", async () => {
  const sheet = Promise.withResolvers<never>();
  const credentials = { get: vi.fn(() => sheet.promise), create: vi.fn(() => sheet.promise) };
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "PublicKeyCredential",
    class {
      toJSON() {}
    },
  );
  vi.stubGlobal("navigator", { credentials });
  const row = { ...request.rows[0], kind: "verification", actions: ["verify"] };
  routes({
    "/api/identity/inbox": () => ({
      ...inbox,
      requests: [{ ...request, rows: [row] }],
      devices: [{ id: "device-1", label: "browser", expiresAt: null }],
    }),
    "/op/passkey/identity/ready": () => ({}),
    "/api/identity/challenge": () => ({ purpose, nonce: "a".repeat(43), expires: Date.now() + 60_000 }),
  });
  let purpose = "key:device-1";
  // The key worked in this browser before, so the press on Verify opens its sheet at once.
  localStorage.setItem("kitshn:passkey-way", purpose);
  render(<MobileInbox opened="one" />);
  await press("Verify");
  await waitFor(() => expect(credentials.get).toHaveBeenCalledOnce());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(reloadView().held).toBe(true);
  purpose = "register-browser";
  fireEvent.click(screen.getByText("Enroll a passkey"));
  await waitFor(() => expect(credentials.create).toHaveBeenCalledOnce());
  await act(async () => sheet.reject(new Error("Cancelled")));
  await screen.findByText(/Enrollment unconfirmed/);
  await waitFor(() => expect(reloadView().held).toBe(false));
});

it.each([
  ["one that combined approvals keep", 200, { id: "r1", request: true }, true],
  ["one that this browser does not see yet", 404, {}, true],
  ["one from before", 200, { id: "r1" }, false],
  ["one while kitshn does not answer", 500, {}, false],
])("/ask/<id> finds the page of %s", async (_, status, body, combined) => {
  document.head.append(enabled);
  const fetch = vi.fn(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  expect(await keptAsRequest("r1" as AskId)).toBe(combined);
  // Where combined approvals are off, there is only the ordinary page.
  enabled.remove();
  expect(await keptAsRequest("r1" as AskId)).toBe(false);
  expect(fetch).toHaveBeenCalledOnce();
});

it("answers in a browser that keeps nothing for a page", async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("denied");
    },
    clear: () => {},
  });
  const calls = routes({ "/api/identity/respond": () => ({ accepted: true }) });
  render(<MobileInbox opened="one" />);
  await press("Approve");
  await waitFor(() => expect(calls.mock.calls.some(([path]) => path.endsWith("/respond"))).toBe(true));
});

it("reads on when a read hangs", async () => {
  let calls = 0;
  vi.stubGlobal("fetch", (_: string, { signal }: RequestInit) =>
    ++calls === 1
      ? new Promise((_done, fail) => signal!.addEventListener("abort", () => fail(signal!.reason)))
      : Promise.resolve(Response.json(inbox)),
  );
  const client = new Identity(
    { origin, installation: "home", member: "sam", email: person.email },
    Date.now() + 60000,
    () => {},
  );
  const hangs = client.load().catch(() => "closed");
  await waitFor(() => expect(calls).toBe(1));
  expect((await client.load()).requests).toHaveLength(1);
  client.close();
  expect(await hangs).toBe("closed");
});
