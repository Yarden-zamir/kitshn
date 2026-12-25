import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RequestView } from "@kitshn/core/client";
import { afterEach, expect, it, vi } from "vitest";
import { watchMapRequests } from "../lib/map-requests.ts";
import { ASK, BACKGROUND, PluginOpRefused, type ReadCall } from "../lib/plugin-op.ts";
import { NeedsApproval, useLoad } from "./load.tsx";

const op = "proxy.list_tokens";
const row = (label: string, answered: boolean) => ({ kind: "approval", label, answered });
const view = (state: string, ...rows: object[]) =>
  [{ id: "one", op, caller: "kim", state, expiresAt: Date.now() + 60_000, rows }] as unknown as RequestView[];

function List({ read }: { readonly read: (call: ReadCall) => Promise<string> }) {
  const list = useLoad(read, "", 0, undefined, op);
  if (list.state.status === "ready") return <p>{list.state.data}</p>;
  if (!list.asks) return <p>loading</p>;
  return (
    <NeedsApproval what="The list." who="Dana and Robin" asked={list.asked} onAsk={list.ask} why={list.why} />
  );
}
/** The server: it asks only for a call that may ask, and answers once everybody approved. */
const server = () => {
  const at = { approved: false };
  const read = vi.fn(async (call: ReadCall) => {
    if (call.interactive === false) throw new PluginOpRefused("Nobody was asked.", false, "approval");
    if (!at.approved) throw new PluginOpRefused("It waits.", false, null, "one");
    return "the tokens";
  });
  return { at, read };
};
const watching = () => watchMapRequests("kim", () => {}, vi.fn());
let watch: ReturnType<typeof watching> | undefined;
afterEach(() => watch?.close());

it("asks only after a tap, says who still has to approve, and then shows the answer", async () => {
  watch = watching();
  const { at, read } = server();
  render(<List read={read} />);
  await screen.findByText("The list. Dana and Robin approve.");
  expect(read.mock.calls).toEqual([[BACKGROUND]]);
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  await screen.findByText("Waiting for approval.");
  expect(screen.getByRole("link", { name: "See the request" }).getAttribute("href")).toBe(
    "/ask/one?request=1",
  );
  expect(screen.queryByRole("button")).toBeNull();
  watch.update(view("pending", row("Dana", true), row("Robin", false)));
  await screen.findByText("Dana approved. Still waiting for Robin.");
  at.approved = true;
  watch.update(view("ready", row("Dana", true), row("Robin", true)));
  await screen.findByText("the tokens");
  expect(read.mock.calls).toEqual([[BACKGROUND], [ASK], [ASK]]);
});

it("offers Ask again when somebody denied it", async () => {
  watch = watching();
  render(<List read={server().read} />);
  fireEvent.click(await screen.findByRole("button", { name: "Ask" }));
  await screen.findByText("Waiting for approval.");
  watch.update(view("denied"));
  await screen.findByText("The request ended without all approvals.");
  expect(screen.getByRole("button", { name: "Ask" })).toBeTruthy();
});

it("lets the person look again where the page does not hear about the request", async () => {
  const { at, read } = server();
  render(<List read={read} />);
  fireEvent.click(await screen.findByRole("button", { name: "Ask" }));
  at.approved = true;
  fireEvent.click(await screen.findByRole("button", { name: "Show" }));
  await waitFor(() => expect(screen.getByText("the tokens")).toBeTruthy());
});
