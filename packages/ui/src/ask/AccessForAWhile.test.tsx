import type { RequestView } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useAccessForAWhile } from "./AccessForAWhile.tsx";

const HOUR = 3_600_000;
const account = { installation: "home", member: "alex" };
const request = (op: string, more: object = {}) =>
  ({
    id: "r1",
    installation: "home",
    caller: "bot",
    op,
    target: "card:shop",
    names: { caller: "agent", target: "shop" },
    text: "x",
    effects: [],
    expiresAt: Date.now() + HOUR,
    state: "pending",
    rows: [
      {
        id: "a",
        kind: "approval",
        label: "alex",
        answered: false,
        validUntil: null,
        actions: ["approve", "deny"],
        nonce: "n",
      },
    ],
    ...more,
  }) as unknown as RequestView;
type Send = (body: object) => Promise<Record<string, unknown>>;
const offer = { id: "offer", count: 3, label: "x", expiresAt: Date.now() + 24 * HOUR };
const answers = (more: Record<string, () => Promise<Record<string, unknown>>> = {}) =>
  vi.fn<Send>(async (body) => {
    const { action } = body as { action: string };
    if (more[action]) return more[action]();
    if (action === "offer") return { revision: "v1", offer };
    if (action === "review") return { binding: "b1", effects: ["agent gets control of shop"] };
    if (action === "commit") return { state: "committed" };
    return { state: "stale" };
  });
const Page = (props: { send: Send; view: RequestView; done: (notice: string) => void }) => {
  const { note, page } = useAccessForAWhile(account, props.send, props.view, props.done);
  return <>{page ?? note ?? "only the request"}</>;
};
const show = (send: Send, view: RequestView) => {
  const done = vi.fn<(notice: string) => void>();
  render(<Page send={send} view={view} done={done} />);
  return done;
};
const sent = (send: ReturnType<typeof answers>, action: string) =>
  send.mock.calls
    .map(([body]) => body as Record<string, unknown>)
    .filter((body) => body["action"] === action);
const open = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "Give access for a while…" }));
const press = async (name: string) => {
  const button = await screen.findByRole<HTMLButtonElement>("button", { name });
  await waitFor(() => expect(button.disabled).toBe(false), { timeout: 3000 });
  fireEvent.click(button);
};

it("offers nothing, and says nothing, for a request that comes the first time or that asks somebody else", async () => {
  const none = answers({ offer: async () => ({ revision: "v1", offer: null }) });
  show(none, request("compose.restart"));
  await waitFor(() => expect(sent(none, "offer")).toHaveLength(1));
  expect(screen.queryByRole("button")).toBeNull();
  const send = answers();
  show(send, request("compose.restart", { rows: [] }));
  expect(send).not.toHaveBeenCalled();
});
it("shares one operation for an hour, and names who still approves", async () => {
  const send = answers();
  const rows = [
    ...request("x").rows,
    { id: "b", kind: "approval", label: "dana", actions: [], answered: false },
  ];
  const done = show(send, request("compose.restart", { rows }));
  expect((await screen.findByText(/Asked for the/)).textContent).toBe("Asked for the third time today.");
  await open();
  expect((await screen.findByText(/agent can restart shop until/)).textContent).toContain(
    "as often as needed",
  );
  expect(screen.getByText(/dana still approves each time/)).toBeTruthy();
  expect(screen.queryByText(/not only this one/)).toBeNull();
  await press("Share for 1 hour");
  await waitFor(() => expect(done).toHaveBeenCalledWith(expect.stringContaining("Shared until")));
  const [change] = sent(send, "commit");
  expect(change).toMatchObject({ request: "r1", id: "offer", revision: "v1", binding: "b1", viewer: "alex" });
  expect(change!["endsAt"]).toBeLessThanOrEqual(Date.now() + HOUR);
});
it("says first that a command can be any command, and takes 15 minutes", async () => {
  const send = answers();
  show(send, request("exec.run"));
  await open();
  const red = await screen.findByRole("region", { name: "Any command" });
  expect(red.textContent).toMatch(/agent can run any command on shop, not only this one, until/);
  await waitFor(() => expect(sent(send, "review")).toHaveLength(1));
  expect(sent(send, "review")[0]!["endsAt"]).toBeLessThanOrEqual(Date.now() + HOUR / 4);
  expect(screen.getByRole("button", { name: "Share for 15 min" })).toBeTruthy();
});
it("gives nothing on Cancel, and says why kitshn refuses", async () => {
  const send = answers({ commit: async () => ({ error: { message: "The map changed." } }) });
  const done = show(send, request("compose.restart"));
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Close" }));
  await screen.findByText(/Asked for the/);
  expect(sent(send, "commit")).toEqual([]);
  await open();
  await press("Share for 1 hour");
  expect((await screen.findByRole("alert")).textContent).toBe("The map changed.");
  expect(done).not.toHaveBeenCalled();
});
it("claims nothing for an answer that it does not know", async () => {
  const done = show(answers({ commit: async () => ({ state: "new" }) }), request("compose.restart"));
  await open();
  await press("Share for 1 hour");
  expect((await screen.findByRole("alert")).textContent).toContain("never shares twice");
  expect(done).not.toHaveBeenCalled();
});
it("finds a share whose answer got lost, and never makes a second one", async () => {
  const lost = () => Promise.reject(new Error("offline"));
  const send = answers({ commit: lost, status: async () => ({ state: "committed" }) });
  const done = show(send, request("compose.restart"));
  await open();
  await press("Share for 1 hour");
  await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(sent(send, "status")[0]!["requestId"]).toBe(sent(send, "commit")[0]!["requestId"]);
});
