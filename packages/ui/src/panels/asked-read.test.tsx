import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RequestView } from "@kitshn/core/client";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { mapRequestsWait, watchMapRequests } from "../lib/map-requests.ts";
import { ASK, BACKGROUND, PluginOpRefused, type ReadCall } from "../lib/plugin-op.ts";
import { Blocked, useLoad } from "./load.tsx";

const row = (label: string, answered: boolean) => ({ kind: "approval", label, answered });
const view = (state: string, ...rows: object[]) =>
  [
    { id: "one", op: "proxy.list_tokens", caller: "kim", state, expiresAt: Date.now() + 60_000, rows },
  ] as unknown as RequestView[];

function List({ read }: { readonly read: (call: ReadCall) => Promise<string> }) {
  const list = useLoad(read);
  if (list.state.status === "ready") return <p>{list.state.data}</p>;
  if (!list.asks) return <p>loading</p>;
  return <Blocked load={list} what="the list" who="Dana and Robin" />;
}
/** The server: it asks only for a call that may ask, and answers once everybody approved. */
const server = (combined = true) => {
  const at = { approved: false };
  const read = vi.fn(async (call: ReadCall) => {
    if (call.interactive === false) throw new PluginOpRefused("Nobody was asked.", false, "approval");
    if (!at.approved) throw new PluginOpRefused("It waits.", false, null, { askId: "one", combined });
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
  expect(screen.getAllByRole("button").map((each) => each.textContent)).toEqual(["Stop waiting"]);
  watch.update(view("pending", row("Dana", true), row("Robin", false)));
  await screen.findByText("Dana approved. Still waiting for Robin.");
  at.approved = true;
  watch.update(view("ready", row("Dana", true), row("Robin", true)));
  await screen.findByText("the tokens");
  const signal = expect.any(AbortSignal);
  // The page goes on by itself, so it asks nobody again.
  expect(read.mock.calls).toEqual([[BACKGROUND], [{ ...ASK, signal }], [{ ...ASK, signal, repeats: true }]]);
  expect(mapRequestsWait()).toBe(false);
});

for (const how of ["stops", "leaves"] as const)
  it(`sends nothing more once somebody ${how}`, async () => {
    watch = watching();
    const { at, read } = server();
    const { unmount } = render(<List read={read} />);
    fireEvent.click(await screen.findByRole("button", { name: "Ask" }));
    const stop = await screen.findByRole("button", { name: "Stop waiting" });
    expect(mapRequestsWait()).toBe(true);
    if (how === "stops") fireEvent.click(stop);
    else unmount();
    expect(mapRequestsWait()).toBe(false);
    at.approved = true;
    watch.update(view("ready"));
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    if (how === "stops") expect(screen.getByRole("button", { name: "Ask" })).toBeTruthy();
  });

it("ends a call that is on its way once somebody leaves, such as one that waits for a passkey", async () => {
  watch = watching();
  let sent: AbortSignal | undefined;
  const read = (call: ReadCall) => {
    if (call.interactive === false) return Promise.reject(new PluginOpRefused("No.", false, "approval"));
    sent = call.signal;
    return new Promise<string>(() => {});
  };
  const { unmount } = render(<List read={read} />);
  fireEvent.click(await screen.findByRole("button", { name: "Ask" }));
  expect(sent?.aborted).toBe(false);
  unmount();
  expect(sent?.aborted).toBe(true);
});

it("offers Show once the page does not hear about the request any more, and Show is no new question", async () => {
  watch = watching();
  const { at, read } = server();
  render(<List read={read} />);
  fireEvent.click(await screen.findByRole("button", { name: "Ask" }));
  await screen.findByText("Waiting for approval.");
  watch.close();
  at.approved = true;
  fireEvent.click(await screen.findByRole("button", { name: "Show" }));
  await screen.findByText("the tokens");
  expect(read.mock.calls.at(-1)![0].repeats).toBe(true);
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

it("does not take an ordinary request for ended, because this page never hears about it", async () => {
  watch = watching();
  const { at, read } = server(false);
  render(<List read={read} />);
  fireEvent.click(await screen.findByRole("button", { name: "Ask" }));
  await screen.findByText("Waiting for approval. Press Show once somebody approved.");
  expect(screen.getByRole("link", { name: "See the request" }).getAttribute("href")).toBe("/ask/one");
  watch.update([]);
  expect(screen.queryByText(/ended/)).toBeNull();
  // Too early: it goes on waiting.
  fireEvent.click(screen.getByRole("button", { name: "Show" }));
  await screen.findByRole("button", { name: "Show" });
  at.approved = true;
  fireEvent.click(screen.getByRole("button", { name: "Show" }));
  await screen.findByText("the tokens");
});

/** Files whose reads never answer `approval`, or that show nothing of their own about a refusal. */
const NO_LINE: Readonly<Record<string, string>> = {
  "panels/PluginsPanel.tsx": "/api, for owners",
  "panels/PortsReposPanel.tsx": "/api, for owners",
  "panels/BackupsPanel.tsx": "/api, for owners",
  "panels/InstallationSection.tsx": "/api, for owners",
  "panels/LibraryPanel.tsx": "/api, for owners",
  "panels/MachineDetail.tsx": "/api, for owners",
  "panels/ReturnDialog.tsx": "for owners",
  "panels/SettingsPanel.tsx": "/api, for owners",
  "panels/CopiesMachine.tsx": "/api, for owners",
  "panels/ConnectedApps.tsx": "each person reads their own, with no right",
  "panels/IdentitySwitch.tsx": "for owners",
  "panels/MachinesPanel.tsx": "/api, for owners",
  "rooms/CapabilityPicker.tsx": "/api, for owners",
  "rooms/CardUsage.tsx": "/api, for owners",
  "rooms/UploadStarts.tsx": "it sends people to the events of the card, which have the line",
};
it("offers Ask in every view that reads by itself", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx") && file !== "panels/load.tsx")
    .map((file) => ({ file, text: readFileSync(root + file, "utf8") }))
    .filter(({ text }) => /\buseLoad[(<]/.test(text));
  expect(files.length).toBeGreaterThan(20);
  const lacks = files.filter(({ text }) => !/<(AskLine|Blocked)\b|\bload=\{load\}/.test(text));
  expect(lacks.map(({ file }) => file).toSorted()).toEqual(Object.keys(NO_LINE).toSorted());
});
