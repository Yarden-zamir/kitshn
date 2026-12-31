import type { AppReview, CardId, OfferedCard } from "@kitshn/core/client";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jsonBody } from "../lib/kernel-fixture.ts";
import { resetPasskeySession } from "../lib/op.ts";
import AppConsent from "./AppConsent.tsx";

const requestId = "00000000-0000-4000-8000-000000000001";
const card = (cardId: string, more: Partial<OfferedCard> = {}): OfferedCard => ({
  cardId: cardId as CardId,
  name: cardId.toUpperCase(),
  roomName: "Notes",
  days: { see: [1, 7, 30], ask: [1, 7, 30] },
  others: false,
  ...more,
});
const pending: AppReview = {
  requestId,
  state: "pending",
  clientName: "Orbit",
  returnHost: "orbit.example",
  thisComputer: false,
  paused: false,
  expiresAt: Date.now() + 600_000,
  cards: [card("doc"), card("log")],
  everyoneSees: 0,
  person: { name: "Dana", address: "dana@example.com" },
  keeps: null,
  namesake: null,
};
const url = "https://orbit.example/back?code=1&state=2";
const ok = (data: unknown) => Response.json({ ok: true, data });
const no = (code: string, message: string) => Response.json({ ok: false, error: { code, message } });
const redirect = () => ({ type: "opaqueredirect", status: 0 }) as Response;
const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const navigate = vi.fn();
const requests = () => fetch.mock.calls.map(([to, init]) => [to, jsonBody(init.body)]);
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string) => act(async () => fireEvent.click(button(name)));
const box = (name: RegExp) => screen.getByRole<HTMLInputElement>("checkbox", { name });
const pick = (name: RegExp) => fireEvent.click(box(name));

async function open(more: Partial<AppReview> = {}) {
  fetch.mockImplementation(async () => ok({ ...pending, ...more }));
  const page = render(
    <StrictMode>
      <AppConsent requestId={requestId} />
    </StrictMode>,
  );
  await act(async () => {});
  fetch.mockClear();
  return page;
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.stubGlobal("fetch", fetch.mockReset());
  vi.stubGlobal("location", { origin: "https://kitshn.example", assign: navigate.mockReset(), search: "" });
});
afterEach(() => {
  resetPasskeySession();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("gives nothing by itself, and sends exactly what the person picked", async () => {
  await open();
  expect(button("Connect with passkey").disabled).toBe(true);
  expect(button("See them").getAttribute("aria-pressed")).toBe("true");
  expect(button("1 day").getAttribute("aria-pressed")).toBe("true");
  pick(/^LOG/);
  await click("See and ask to share");
  await click("7 days");
  fetch.mockResolvedValueOnce(ok({ returnUrl: url }));
  await click("Connect with passkey");
  expect(requests()).toEqual([
    ["/op/passkey/oauth.grant", { requestId, cardIds: ["log"], mode: "ask", days: 7 }],
  ]);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(url);
  // If the browser stays, the person opens the app themselves. Nothing sends the choice twice.
  expect(screen.getByRole("link", { name: "Back to the app" }).getAttribute("href")).toBe(url);
  expect(screen.queryByRole("button")).toBeNull();
});

it("puts the address that kitshn checked before the name that the app chose", async () => {
  const page = await open({ everyoneSees: 2, namesake: "other.example" });
  const rows = within(screen.getByRole("region", { name: "The app" })).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    "orbit.exampleGets access to what you pick.",
    "“Orbit”Name chosen by the app. You have another app with this name, on other.example.",
  ]);
  expect(
    screen.getByText(/^It also sees 2 open cards that everyone sees. What it read before stays with it/),
  ).toBeTruthy();
  pick(/^DOC/);
  expect(screen.getByText(/can see/).textContent).toBe("orbit.example (“Orbit”) can see DOC for 1 day.");
  await click("See and ask to share");
  pick(/^LOG/);
  expect(screen.getByText(/can see/).textContent).toBe(
    "orbit.example (“Orbit”) can see DOC, LOG and ask to share them for 1 day.",
  );
  page.unmount();
  await open({ thisComputer: true, returnHost: "127.0.0.1:4711" });
  expect(screen.getByText(/Continue only if you just started it/)).toBeTruthy();
  expect(screen.queryByText(/127\.0\.0\.1/)).toBeNull();
});

it("says what it keeps, until when, and that it may ask already", async () => {
  const until = Date.UTC(2026, 11, 31, 12);
  const base = { names: ["Diary", "Menu"], more: 0, until, asks: false, ended: null } as const;
  const says = async (keeps: AppReview["keeps"]) => {
    const page = await open({ keeps });
    const text = [...document.querySelectorAll(".client-keeps")].map((each) => each.textContent);
    page.unmount();
    return text;
  };
  expect(await says(null)).toEqual([]);
  expect(await says(base)).toEqual([
    "Connected already. It keeps Diary and Menu until Dec 31, 2026. This comes on top.",
  ]);
  expect(await says({ ...base, more: 2, until: null, asks: true })).toEqual([
    "Connected already. It keeps Diary, Menu, and 2 more that you do not see, without an end, and may ask to share them. This comes on top.",
  ]);
  // Nothing of theirs shows, and the page still says that there is something.
  expect(await says({ ...base, names: [], more: 1 })).toEqual([
    "Connected already. It keeps 1 card until Dec 31, 2026. This comes on top.",
  ]);
  const [many] = await says({ ...base, names: ["A", "B", "C", "D"], more: 1 });
  expect(many).toMatch(
    /^Connected already. It keeps 5 cards until Dec 31, 2026.*A, B, C, D, and 1 more that you do not see$/,
  );
  expect(await says({ ...base, names: [] })).toEqual(["Connected already. It has no card now."]);
});

it("does not call an app connected whose connection ended, and warns when a token came twice", async () => {
  const keeps = { names: ["Diary"], more: 0, until: null, asks: false } as const;
  const page = await open({ keeps: { ...keeps, ended: "over" } });
  expect(screen.getByText(/^Connected before. With a yes, it gets back/)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  page.unmount();
  await open({ keeps: { ...keeps, ended: "twice" } });
  expect(screen.getByRole("alert").textContent).toContain("one of its tokens came twice");
  expect(screen.queryByText(/Connected already/)).toBeNull();
});

it("says who is signed in, and an address only once", async () => {
  const page = await open();
  expect(screen.getByText(/^Signed in as/).textContent).toBe("Signed in as Dana (dana@example.com)");
  page.unmount();
  await open({ person: { name: "dana@example.com", address: "dana@example.com" } });
  expect(screen.getByText(/^Signed in as/).textContent).toBe("Signed in as dana@example.com");
});

it("offers no dead button to somebody who has no card to give", async () => {
  await open({ cards: [card("team", { days: { see: [], ask: [] }, others: true })] });
  expect(screen.getByText("You have no card that you can share here.")).toBeTruthy();
  expect(screen.getAllByRole("button").map((each) => each.textContent)).toEqual(["Do not connect it"]);
});

it("never offers more time, or another choice, than the person can give", async () => {
  await open({
    cards: [
      card("doc"),
      card("log", { days: { see: [1, 7], ask: [] } }),
      card("team", { days: { see: [], ask: [] }, others: true }),
    ],
  });
  expect(box(/^TEAM.*Needs other approvers/).disabled).toBe(true);
  pick(/^DOC/);
  await click("30 days");
  pick(/^LOG/);
  expect(screen.queryByRole("button", { name: "30 days" })).toBeNull();
  expect(button("7 days").getAttribute("aria-pressed")).toBe("true");
  await click("See and ask to share");
  expect(box(/^LOG.*only see this one/).checked).toBe(false);
  fetch.mockResolvedValueOnce(ok({ returnUrl: url }));
  await click("Connect with passkey");
  expect(requests()[0]?.[1]).toEqual({ requestId, cardIds: ["doc"], mode: "ask", days: 30 });
});

it("goes to the passkey login and comes back to the same choice, once", async () => {
  const cards = [card("doc", {})];
  const page = await open({ cards });
  pick(/^DOC/);
  fetch.mockResolvedValueOnce(redirect());
  await click("Connect with passkey");
  const sent = ["/op/passkey/oauth.grant", { requestId, cardIds: ["doc"], mode: "see", days: 1 }];
  expect(requests()).toEqual([sent]);
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/op/passkey/start?oauth=" + requestId);
  page.unmount();
  fetch
    .mockClear()
    .mockResolvedValueOnce(ok({ ...pending, cards }))
    .mockResolvedValueOnce(ok({ ...pending, cards }))
    .mockResolvedValueOnce(ok({ returnUrl: url }));
  const back = render(
    <StrictMode>
      <AppConsent requestId={requestId} />
    </StrictMode>,
  );
  await act(async () => {});
  expect(requests().slice(-1)).toEqual([sent]);
  expect(navigate).toHaveBeenLastCalledWith(url);
  back.unmount();
  await open({ cards });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["changed", "late"])("drops the choice when the request is %s after the login", async (kind) => {
  const cards = [card("doc", {})];
  const page = await open({ cards });
  pick(/^DOC/);
  fetch.mockResolvedValueOnce(redirect());
  await click("Connect with passkey");
  page.unmount();
  if (kind === "late") vi.setSystemTime(Date.now() + 301_000);
  await open({ cards, ...(kind === "changed" && { returnHost: "other.example" }) });
  expect(fetch).not.toHaveBeenCalled();
  expect(box(/^DOC/).checked).toBe(false);
});

it("goes nowhere by itself after a no", async () => {
  await open();
  fetch.mockResolvedValueOnce(ok({ returnUrl: "https://orbit.example/back?error=access_denied" }));
  await click("Deny");
  expect(requests()).toEqual([["/op/oauth.deny", { requestId }]]);
  expect(screen.getByRole("heading", { name: "App not connected" })).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
  const back = screen.getByRole("link", { name: "Back to the app" });
  expect([back.getAttribute("href"), back.className]).toEqual([
    "https://orbit.example/back?error=access_denied",
    "btn",
  ]);
});

it("stays when kitshn refuses, or when the address is no website", async () => {
  await open();
  pick(/^DOC/);
  fetch.mockResolvedValueOnce(no("refused", "You cannot share one of these cards for that long."));
  await click("Connect with passkey");
  expect(screen.getByRole("alert").textContent).toContain("You cannot share one of these cards");
  expect(button("Connect with passkey").disabled).toBe(true);
  expect(navigate).not.toHaveBeenCalled();
});

it("never opens an address of another kind", async () => {
  await open();
  pick(/^DOC/);
  fetch.mockResolvedValueOnce(ok({ returnUrl: "javascript:alert(1)" }));
  await click("Connect with passkey");
  expect(screen.getByRole("alert").textContent).toContain("not valid");
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.queryByRole("link")).toBeNull();
});

it.each([
  ["approved", "App connected"],
  ["denied", "App not connected"],
  ["expired", "This request is over"],
] as const)("offers nothing once it is %s", async (state, title) => {
  await open({ state, cards: [] });
  expect(screen.getByRole("heading", { name: title })).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(700_000));
  expect(fetch).not.toHaveBeenCalled();
});

it("says that a request is over, whether it is unknown, of somebody else or a wrong link", async () => {
  fetch.mockImplementation(async () => no("not-found", "No such request of an app."));
  const page = render(<AppConsent requestId={requestId} />);
  await act(async () => {});
  expect(screen.getByRole("heading", { name: "This request is over" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  page.unmount();
  fetch.mockClear();
  render(<AppConsent requestId="wrong" />);
  await act(async () => {});
  expect(screen.getByRole("heading", { name: "This request is over" })).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it("waits for the end of a pause, and can say no meanwhile", async () => {
  await open({ paused: true });
  pick(/^DOC/);
  expect(button("Connect with passkey").disabled).toBe(true);
  expect(button("Deny").disabled).toBe(false);
  fetch.mockResolvedValueOnce(ok(pending));
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(button("Connect with passkey").disabled).toBe(false);
});

it("finds a card in a long list by its name or its Room", async () => {
  await open({
    cards: [card("doc", { roomName: "Attic" }), ...Array.from({ length: 9 }, (_, i) => card(`page-${i}`))],
  });
  fireEvent.change(screen.getByLabelText("Find a card"), { target: { value: "attic" } });
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  pick(/^DOC/);
  fireEvent.change(screen.getByLabelText("Find a card"), { target: { value: "page-3" } });
  // What a filter hides stays chosen, and the sentence names it.
  expect(screen.getByText("Cards · 1 of 10 chosen")).toBeTruthy();
  expect(screen.getByText("DOC")).toBeTruthy();
  await click("Clear");
  expect(screen.getByText("Cards · 0 of 10 chosen")).toBeTruthy();
});
