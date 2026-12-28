import { jsonBody } from "../lib/kernel-fixture.ts";
import type { CardId } from "@kitshn/core/client";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ClientConsent from "./ClientConsent.tsx";
import type { Preview, Review } from "./client-access.ts";
import { resetPasskeySession } from "../lib/op.ts";

const connectionId = "00000000-0000-4000-8000-000000000001";
const relay = "relay" as CardId;
const desk = "desk" as CardId;
const approved = {
  state: "approved",
  op: "reader",
  cardIds: [desk],
  returnUrl: "https://entry.example/finish",
} as const;
const pending: Review = {
  connectionId,
  state: "pending",
  entryName: "Relay",
  clientName: "Orbit",
  redirectHost: "orbit.example",
  modes: [
    { op: "control", level: "control", label: "Full access", description: "Run commands without a prompt." },
    { op: "reader", level: "view", label: "Read only", description: "Read projects." },
  ],
  targets: [
    { cardId: relay, name: "Relay", local: true },
    { cardId: desk, name: "Desk", local: false },
  ],
  cardIds: [],
  endsAt: null,
  expiresAt: Date.now() + 60_000,
  askId: null,
  op: null,
  returnUrl: null,
  paused: false,
};
const run: Preview = {
  review: "review",
  decision: "run",
  needsPasskey: false,
  reason: "Your Wire allows access.",
  approver: null,
};
const ok = (data: unknown) => Response.json({ ok: true, data });
const redirect = () => ({ type: "opaqueredirect", status: 0 }) as Response;
const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const navigate = vi.fn();
const click = (name: string) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
const select = () => fireEvent.click(screen.getByRole("checkbox", { name: "Desk" }));
const tick = (ms = 250) => act(async () => vi.advanceTimersByTimeAsync(ms));
const requests = () => fetch.mock.calls.map(([url, init]) => [url, jsonBody(init.body)]);
async function mount(review: Review = pending) {
  fetch.mockImplementation(async () => ok(review));
  const page = render(
    <StrictMode>
      <ClientConsent connectionId={connectionId} />
    </StrictMode>,
  );
  await act(async () => {});
  fetch.mockClear();
  return page;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.stubGlobal("fetch", fetch.mockReset());
  vi.stubGlobal("location", {
    origin: "https://kitshn.example",
    assign: navigate.mockReset(),
    search: "?approve=1",
  });
});
afterEach(() => {
  resetPasskeySession();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("requires a Card, defaults to view, and submits only the last previewed selection", async () => {
  await mount();
  expect(screen.getByText("Read projects.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve access" }).hasAttribute("disabled")).toBe(true);
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  select();
  await click("30 days");
  fetch.mockResolvedValueOnce(ok(run));
  await tick();
  await click("Full access");
  expect(screen.getByText("Run commands without a prompt.")).toBeTruthy();
  await click("Approve access");
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch
    .mockResolvedValueOnce(ok(run))
    .mockResolvedValueOnce(ok(run))
    .mockResolvedValueOnce(ok({ ...pending, ...approved, op: "control" }));
  await tick();
  await click("Approve access");
  const base = { connectionId, cardIds: ["desk"], duration: "30d" };
  expect(requests()).toEqual([
    ["/op/client.preview", { ...base, op: "reader" }],
    ["/op/client.preview", { ...base, op: "control" }],
    ["/op/client.grant", { ...base, op: "control", review: "review" }],
    ["/op/client.review", { connectionId }],
  ]);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(approved.returnUrl);
});

it("resumes the exact passkey action once, even under StrictMode, with a fresh preview", async () => {
  const page = await mount();
  const proof = { ...run, needsPasskey: true };
  select();
  await click("Until revoked");
  fetch.mockResolvedValueOnce(ok(proof)).mockResolvedValueOnce(redirect());
  await tick();
  await click("Approve with passkey");
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/op/passkey/start?client=" + connectionId);
  const sent = requests()[1];
  expect(sent).toEqual([
    "/op/passkey/client.grant",
    { connectionId, op: "reader", cardIds: ["desk"], duration: "forever", review: "review" },
  ]);
  page.unmount();
  fetch
    .mockClear()
    .mockResolvedValueOnce(ok(pending))
    .mockResolvedValueOnce(ok(pending))
    .mockResolvedValueOnce(ok(run))
    .mockResolvedValueOnce(ok(run))
    .mockResolvedValueOnce(ok({ ...pending, ...approved }));
  const returned = render(
    <StrictMode>
      <ClientConsent connectionId={connectionId} />
    </StrictMode>,
  );
  await act(async () => {});
  expect(requests().slice(-3)).toEqual([
    ["/op/client.preview", { connectionId, op: "reader", cardIds: ["desk"], duration: "forever" }],
    sent,
    ["/op/client.review", { connectionId }],
  ]);
  expect(navigate).toHaveBeenLastCalledWith(approved.returnUrl);
  returned.unmount();
  await mount();
  await tick();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["changed", "expired"])("drops a %s passkey intent", async (kind) => {
  const page = await mount();
  select();
  fetch.mockResolvedValueOnce(ok({ ...run, needsPasskey: true })).mockResolvedValueOnce(redirect());
  await tick();
  await click("Approve with passkey");
  page.unmount();
  if (kind === "expired") vi.setSystemTime(Date.now() + 301_000);
  await mount(kind === "changed" ? { ...pending, redirectHost: "changed.example" } : pending);
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledTimes(1);
});

it("waits for a routed Ask and returns only after a confirmed approval", async () => {
  await mount();
  const ask = { ...run, decision: "ask", approver: "Family", reason: "Another person must approve." };
  select();
  fetch
    .mockResolvedValueOnce(ok(ask))
    .mockResolvedValueOnce(ok(ask))
    .mockResolvedValueOnce(ok({ ...pending, ...approved, state: "waiting", askId: "ask-1" }));
  await tick();
  expect(screen.getByText("Ask Family.")).toBeTruthy();
  await click("Send request");
  expect(screen.getByText("Waiting for approval")).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(ok({ ...pending, ...approved }));
  await tick(3000);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(approved.returnUrl);
});

it("stays on management and revokes one target with proof, then all, without returning", async () => {
  const both = { ...pending, ...approved, cardIds: [relay, desk] };
  await mount(both);
  fetch
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code: "passkey", message: "Confirm." } }))
    .mockResolvedValueOnce(ok({ ok: true }))
    .mockResolvedValueOnce(ok({ ...pending, ...approved }))
    .mockResolvedValueOnce(ok({ ok: true }))
    .mockResolvedValueOnce(ok({ ...pending, state: "revoked" }));
  await click("Revoke access to Relay");
  expect(screen.queryByRole("button", { name: "Revoke access to Relay" })).toBeNull();
  await click("Revoke all access");
  expect(screen.getByText("Access revoked")).toBeTruthy();
  expect(requests()).toEqual([
    ["/op/client.revoke", { connectionId, cardId: "relay" }],
    ["/op/passkey/client.revoke", { connectionId, cardId: "relay" }],
    ["/op/client.review", { connectionId }],
    ["/op/client.revoke", { connectionId, cardId: null }],
    ["/op/client.review", { connectionId }],
  ]);
  expect(navigate).not.toHaveBeenCalled();
});

it.each(["pending", "waiting"] as const)("allows cancellation while paused and %s", async (state) => {
  const paused = { ...pending, state, paused: true };
  await mount(paused);
  if (state === "pending") select();
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  fetch
    .mockResolvedValueOnce(ok({ ok: true }))
    .mockResolvedValueOnce(ok({ ...paused, state: "denied", endedBy: "you", returnUrl: approved.returnUrl }));
  await click(state === "waiting" ? "Cancel request" : "Deny");
  expect(requests()[0]).toEqual(["/op/client.revoke", { connectionId, cardId: null }]);
  expect(screen.getByText("You cancelled this request")).toBeTruthy();
  await tick(3100);
  expect(fetch).toHaveBeenCalledTimes(2);
  // The app cannot go on while kitshn is paused.
  expect(navigate).not.toHaveBeenCalled();
});

const { returnUrl } = approved;
const ends = [
  ["Request denied", { state: "denied", returnUrl }],
  ["You cancelled this request", { state: "denied", endedBy: "you", returnUrl }],
  ["Access request expired", { state: "expired", returnUrl }],
] as const;
it.each(ends)("goes back to the app once from the page that waits: %s", async (title, end) => {
  await mount({ ...pending, state: "waiting", returnUrl });
  // The app would send the browser back here while the request is open.
  await tick(3000);
  expect(navigate).not.toHaveBeenCalled();
  fetch.mockImplementation(async () => ok({ ...pending, ...end }));
  await tick(3000);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
  await tick(9000);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(returnUrl);
});
it.each(ends)("stays on a page that somebody opens later: %s", async (title, end) => {
  await mount({ ...pending, ...end });
  await tick(9000);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
  expect(screen.queryAllByRole("button")).toEqual([]);
  expect(navigate).not.toHaveBeenCalled();
});
it.each(["pending", "waiting"] as const)("goes back once after a double press while %s", async (state) => {
  await mount({ ...pending, state, returnUrl });
  const stored = Promise.withResolvers<Response>();
  fetch
    .mockReturnValueOnce(stored.promise)
    .mockResolvedValueOnce(ok({ ...pending, state: "denied", endedBy: "you", returnUrl }));
  const name = state === "waiting" ? "Cancel request" : "Deny";
  await click(name);
  await click(name);
  expect(navigate).not.toHaveBeenCalled();
  await act(async () => stored.resolve(ok({ ok: true })));
  await tick(3100);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(returnUrl);
});
it.each([
  ["The app stopped waiting", "Start a new request in the app", { state: "denied", endedBy: "app" }],
  ["Access request expired", "Its time is over. Start the sign-in in the app again.", { state: "expired" }],
  ["Request denied", "Start a new request in the app", { state: "denied", returnUrl: "invalid://example" }],
] as const)("stays without an address to go to: %s, %s", async (title, text, end) => {
  await mount({ ...pending, state: "waiting" });
  fetch.mockImplementation(async () => ok({ ...pending, expiresAt: Date.now(), ...end }));
  await tick(3000);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
  expect(document.body.textContent).toContain(text);
  expect(navigate).not.toHaveBeenCalled();
});

it("checks for Resume when the consent page opens during Pause", async () => {
  await mount({ ...pending, paused: true });
  fetch.mockResolvedValueOnce(ok(pending));
  await tick(3000);
  expect(requests()).toEqual([["/op/client.review", { connectionId }]]);
  expect(screen.queryByText(/Kitshn is paused/)).toBeNull();
});

it("stops at revoked even with a return address", async () => {
  await mount({ ...pending, ...approved, state: "revoked" });
  await tick(3100);
  expect(screen.queryAllByRole("button")).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it("blocks refused grants and reports failed previews without granting", async () => {
  await mount();
  select();
  fetch
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(ok({ ...run, decision: "refuse", reason: "No Wire." }));
  await tick();
  expect(screen.getByRole("alert").textContent).toContain("Offline");
  await click("Retry");
  await tick();
  expect(screen.getByText("No Wire.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Access unavailable" }).hasAttribute("disabled")).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("disambiguates duplicate Card names and never defaults to control", async () => {
  await mount({
    ...pending,
    targets: pending.targets.map((t) => ({ ...t, name: "Node" })),
    modes: pending.modes.slice(0, 1),
  });
  fireEvent.click(screen.getByRole("checkbox", { name: "Node (desk)" }));
  expect(screen.getByRole("checkbox", { name: /Node \(relay\)/ })).toBeTruthy();
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Full access" }).getAttribute("aria-pressed")).toBe("false");
});

it("requires a fresh review after a lost confirmation and never replays the write", async () => {
  await mount();
  select();
  fetch
    .mockResolvedValueOnce(ok(run))
    .mockResolvedValueOnce(ok(run))
    .mockRejectedValueOnce(new Error("Offline"));
  await tick();
  await click("Approve access");
  expect(screen.getByRole("alert").textContent).toContain("Could not confirm the change.");
  await click("Approve access");
  await tick(3500);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(navigate).not.toHaveBeenCalled();
});

it("keeps management available without a valid return address", async () => {
  await mount({ ...pending, ...approved, returnUrl: "invalid://example" });
  expect(screen.queryByRole("button", { name: "Return to app" })).toBeNull();
  expect(screen.getByRole("button", { name: "Revoke all access" })).toBeTruthy();
});

it("checks the approver again after passkey login before it sends a routed request", async () => {
  const page = await mount();
  const ask = { ...run, decision: "ask", approver: "Family", needsPasskey: true };
  select();
  fetch.mockResolvedValueOnce(ok(ask)).mockResolvedValueOnce(redirect());
  await tick();
  await click("Send with passkey");
  page.unmount();
  fetch
    .mockClear()
    .mockResolvedValueOnce(ok(pending))
    .mockResolvedValueOnce(ok({ ...ask, approver: "Guests" }));
  render(<ClientConsent connectionId={connectionId} />);
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toContain("The approval rules changed.");
  expect(requests()).toEqual([
    ["/op/client.review", { connectionId }],
    ["/op/client.preview", { connectionId, op: "reader", cardIds: ["desk"], duration: "1d" }],
  ]);
});

it("resumes a passkey revoke without saving the return address or opening the app", async () => {
  const both = { ...pending, ...approved, cardIds: [relay, desk] };
  const page = await mount(both);
  fetch
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code: "passkey", message: "Confirm." } }))
    .mockResolvedValueOnce(redirect());
  await click("Revoke access to Relay");
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/op/passkey/start?client=" + connectionId);
  expect(sessionStorage.getItem(sessionStorage.key(0)!)).not.toContain(approved.returnUrl);
  page.unmount();
  fetch
    .mockClear()
    .mockResolvedValueOnce(ok(both))
    .mockResolvedValueOnce(ok({ ok: true }))
    .mockResolvedValueOnce(ok({ ...pending, ...approved }));
  render(<ClientConsent connectionId={connectionId} />);
  await act(async () => {});
  expect(requests()).toEqual([
    ["/op/client.review", { connectionId }],
    ["/op/passkey/client.revoke", { connectionId, cardId: "relay" }],
    ["/op/client.review", { connectionId }],
  ]);
  expect(navigate).toHaveBeenCalledTimes(1);
});

it("ignores an older preview that arrives after the next selection", async () => {
  await mount();
  select();
  const older = Promise.withResolvers<Response>();
  fetch
    .mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce(ok({ ...run, decision: "refuse", reason: "No Wire." }));
  await tick();
  await click("7 days");
  await tick();
  await act(async () => older.resolve(ok(run)));
  expect(screen.getByText("No Wire.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Access unavailable" }).hasAttribute("disabled")).toBe(true);
});
