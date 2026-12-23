// kitshn came back from a copy: an owner sees who can control everything and takes somebody out, resumes with the
// passkey, and finds what is left in Health until nothing is.
import { buildGraph, type GraphInput, type MemberId, type OpResult } from "@kitshn/core/client";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { decodeState } from "../lib/state.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { ReturnState } from "../rooms/demo-returned.ts";
import { httpReturned, takeOut } from "./returned.ts";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const CLOSED = "kitshn came back from a copy";
const LEFT = "After the return";

function open(returned: ReturnState) {
  const source = demoRoomsSource({ latencyMs: 0, live: false, returned });
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { source, call };
}
const dialog = async (name: string) => within(await screen.findByRole("dialog", { name }));
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => userEvent.click(button(name));
const refusal = (code: string, message: string) =>
  ({ ok: false, error: { code, message } }) as OpResult<"pause.set">;
const HEALTH = "Back from a copy";

async function openHealth() {
  await click(/^Health/);
  await screen.findByRole("heading", { name: /Fix now/ });
  // "Can wait" shows only five rows at first, and this is one of them.
  await screen.findByText(HEALTH);
}

describe("before the first Resume", () => {
  it("opens by itself and says what is gone, who can control everything and what waits", async () => {
    open("everything");
    const view = await dialog(CLOSED);
    expect(await view.findByText(/^Everything after .+ is gone\.$/)).toBeTruthy();
    expect(view.getByText(/from old\.example\.com, in another Cloudflare account/)).toBeTruthy();
    const control = within(view.getByRole("region", { name: /^Can control everything/ }));
    expect(control.getByRole("heading").textContent).toBe("Can control everything 5");
    expect(
      control.getAllByRole("listitem").map((row) => row.querySelector(".row-name")?.textContent),
    ).toEqual(["you", "Alex", "build agent", "night agent", "release agent"]);
    expect(control.getByText("Added by the installer").closest("li")?.textContent).toContain(
      "you@example.com",
    );
    expect(control.getByText("Agent, needs an approval each time")).toBeTruthy();
    expect(control.queryByRole("button", { name: "Take out you" })).toBeNull();
    const work = within(view.getByRole("region", { name: "To do after Resume" }));
    expect(work.getByRole("heading").textContent).toBe("To do after Resume 11");
    expect(view.getByRole("region", { name: "Others 8" })).toBeTruthy();
    for (const name of [
      "2 machines to connect again",
      "SSH on 2 machines",
      "2 webhooks without a token",
      "2 secrets without a value",
      "2 Sites without files",
      "Combined approvals are off",
    ])
      expect(work.getByText(name)).toBeTruthy();
    const know = within(view.getByRole("region", { name: "Good to know" }));
    expect(know.getByText(/^shop\.example\.com, beta\.example\.com\./)).toBeTruthy();
    // Nothing of it can run yet.
    await userEvent.click(work.getByRole("button", { name: /^2 webhooks/ }));
    expect(work.getByText("Reindex, riffle")).toBeTruthy();
    expect(work.queryByRole("button", { name: "New token" })).toBeNull();
  });

  it("warns only about a file that nobody could check", async () => {
    open("unchecked");
    expect(await (await dialog(CLOSED)).findByText("Nobody could check this copy")).toBeTruthy();
    cleanup();
    open("nothing");
    const view = await dialog(CLOSED);
    expect(await view.findByText(/^Nothing\. Machines/)).toBeTruthy();
    expect(view.queryByText("Nobody could check this copy")).toBeNull();
    expect(view.queryByText(/It is from/)).toBeNull();
  });

  it("warns when kitshn could not close the public pages", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false, returned: "nothing" });
    const read = source.panels.returned.read;
    vi.spyOn(source.panels.returned, "read").mockImplementation(async () => ({
      ...(await read())!,
      addresses: { state: "unmanaged", unknown: [] },
    }));
    render(<App demo source={source} />);
    const view = await dialog(CLOSED);
    expect(await view.findByText("Public pages may still be open")).toBeTruthy();
    expect(view.queryByText(/Public pages are closed/)).toBeNull();
    expect(view.queryByText("Nobody could check this copy")).toBeNull();
  });

  it("takes a person out for good, and only after a second click", async () => {
    const { call } = open("everything");
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out Alex" }));
    expect(screen.getByText("Alex loses all access.")).toBeTruthy();
    await click("Keep");
    expect(call).not.toHaveBeenCalled();
    await click("Take out Alex");
    await click("Take out Alex");
    await waitFor(() => expect(screen.queryByText("Alex")).toBeNull());
    expect(call.mock.calls).toEqual([["member.delete", { memberId: "alex" }, { passkey: false }]]);
    expect(screen.getByRole("heading", { name: "Can control everything 4" })).toBeTruthy();
  });

  it("names everybody who loses control with an agent", async () => {
    const { call } = open("everything");
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out build agent" }));
    expect(screen.getByText(/^build agent loses full control\. So does night agent/)).toBeTruthy();
    await click("Take out build agent");
    await waitFor(() => expect(screen.queryByText("night agent")).toBeNull());
    expect(call.mock.calls).toEqual([["wire.delete", { wireId: "w-back-helpers" }, { passkey: false }]]);
    // They lost control, not their place.
    expect(screen.getByRole("heading", { name: "Others 10" })).toBeTruthy();
    await click("Show names");
    expect(screen.getByText("build agent")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Take out build agent" })).toBeNull();
    expect(button("Take out sam")).toBeTruthy();
  });

  it("asks for the passkey when kitshn wants it, and says why somebody stays", async () => {
    const { call } = open("everything");
    await dialog(CLOSED);
    await screen.findByRole("button", { name: "Take out Alex" });
    call.mockResolvedValueOnce(refusal("passkey", "Confirm your passkey."));
    call.mockResolvedValueOnce(refusal("k105", "kitshn needs an owner."));
    await click("Take out Alex");
    await click("Take out Alex");
    expect(await screen.findByText("kitshn needs an owner.")).toBeTruthy();
    expect(call.mock.calls.map(([, , options]) => options)).toEqual([{ passkey: false }, { passkey: true }]);
    expect(screen.getByText("alex@example.com")).toBeTruthy();
  });

  it("can close, and the banner and Resume of the menu open it again", async () => {
    open("nothing");
    await dialog(CLOSED);
    await click("Close");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("kitshn came back from a copy. Nothing changes until you resume.")).toBeTruthy();
    await click("Resume…");
    await dialog(CLOSED);
    await click("Close");
    await click("Menu");
    await userEvent.click(screen.getByRole("menuitem", { name: "Resume…" }));
    await dialog(CLOSED);
  });

  it("resumes also when the list does not load", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false, returned: "nothing" });
    vi.spyOn(source.panels.returned, "read").mockRejectedValue(new Error("no answer"));
    render(<App demo source={source} />);
    expect(await screen.findByText("Could not load what came back: no answer")).toBeTruthy();
    await click("Resume kitshn");
    await waitFor(() => expect(document.querySelector(".pause-banner")).toBeNull());
  });
});

describe("how to take somebody out", () => {
  const NOW = Date.now();
  async function with_(change: (graph: GraphInput) => GraphInput) {
    const loaded = await demoRoomsSource({ latencyMs: 0, live: false, returned: "everything" }).load();
    const snapshot = { ...loaded, graph: change(loaded.graph) };
    return (id: string) => takeOut(buildGraph(snapshot.graph), snapshot, id as MemberId, NOW);
  }

  it("never ends the control of the viewer", async () => {
    const out = await with_((graph) => ({
      ...graph,
      members: graph.members.map((each) =>
        each.kind === "set" && each.id === "helpers"
          ? { ...each, memberIds: [...each.memberIds, "you" as MemberId] }
          : each,
      ),
      wires: graph.wires.filter((each) => each.id !== "w-owner"),
    }));
    expect(out("build-agent")).toEqual({
      refusal: "You have full control through the same group. Change the group after Resume.",
    });
    expect(out("you")).toBeNull();
  });

  it("ends only the control of a person who approves for others", async () => {
    const out = await with_((graph) => ({
      ...graph,
      wires: graph.wires.map((each) =>
        each.id === "w-back-release-agent" ? { ...each, asks: "alex" as MemberId } : each,
      ),
    }));
    expect(out("alex")).toEqual({
      calls: [{ name: "wire.delete", input: { wireId: "w-back-alex" } }],
      all: false,
      others: [],
    });
    expect(out("sam")).toMatchObject({ all: true });
  });
});

describe("Resume", () => {
  it("goes straight to the passkey and then lists what is left", async () => {
    const { call } = open("everything");
    await dialog(CLOSED);
    await waitFor(() => expect(button("Resume kitshn")).toHaveProperty("disabled", false));
    await click("Resume kitshn");
    const view = await dialog(LEFT);
    expect(call.mock.calls).toEqual([["pause.set", { paused: false }, { passkey: true }]]);
    expect(await view.findByText(/11 things are left to do/)).toBeTruthy();
    expect(view.queryByRole("region", { name: /^Can control/ })).toBeNull();
    expect(view.queryByRole("button", { name: "Resume kitshn" })).toBeNull();
    expect(document.querySelector(".pause-banner")).toBeNull();
  });

  it("stays closed after a refused passkey, says so, and tries again", async () => {
    const { call } = open("nothing");
    await dialog(CLOSED);
    await waitFor(() => expect(button("Resume kitshn")).toHaveProperty("disabled", false));
    call.mockRejectedValueOnce(new Error("Passkey confirmation cancelled."));
    await click("Resume kitshn");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Passkey confirmation cancelled. kitshn is still closed.",
    );
    expect(document.querySelector(".pause-banner")).toBeTruthy();
    await click("Resume kitshn");
    expect(await screen.findByText("kitshn runs again. Nothing is left to do.")).toBeTruthy();
  });
});

it("no longer says that kitshn is closed once it is open, although the answer got lost", async () => {
  const { source, call } = open("nothing");
  await dialog(CLOSED);
  await waitFor(() => expect(button("Resume kitshn")).toHaveProperty("disabled", false));
  call.mockRejectedValueOnce(new Error("The connection broke."));
  await click("Resume kitshn");
  await screen.findByRole("alert");
  await act(() => source.call("pause.set", { paused: false }, { passkey: true }));
  await dialog(LEFT);
  expect(screen.queryByRole("alert")).toBeNull();
});

describe("after Resume", () => {
  it("has one Health entry, whose list leads to each place", async () => {
    open("left");
    await screen.findByRole("region", { name: "Room Games" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await openHealth();
    expect(screen.getByText("11 things are left to do.")).toBeTruthy();
    const again = async () => {
      await click("Open the list");
      return dialog(LEFT);
    };
    const row = async (name: string) => within((await (await again()).findByText(name)).closest("li")!);
    await userEvent.click((await row("pi")).getByRole("button", { name: "Connect again…" }));
    await screen.findByRole("dialog", { name: /Connect pi again/ });
    await userEvent.keyboard("{Escape}");
    await userEvent.click((await row("secrets")).getByRole("button", { name: "Open" }));
    expect(screen.queryByRole("dialog", { name: LEFT })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "secrets" })).toBeTruthy();
  });

  it("gives a new webhook token, which stays when that was the last thing left, and Health forgets the return", async () => {
    const { source } = open("left");
    const read = source.panels.returned.read;
    vi.spyOn(source.panels.returned, "read").mockImplementation(async () => {
      const copy = await read();
      return (
        copy && {
          ...copy,
          machines: [],
          secrets: [],
          sites: [],
          combinedApprovals: "off",
          webhooks: copy.webhooks.filter((each) => each.action === "reindex"),
        }
      );
    });
    await screen.findByRole("region", { name: "Room Games" });
    await openHealth();
    expect(screen.getByText("1 thing is left to do.")).toBeTruthy();
    await click("Open the list");
    await dialog(LEFT);
    await userEvent.click(await screen.findByRole("button", { name: "New token" }));
    const made = within(await screen.findByRole("region", { name: "New token for Reindex, riffle" }));
    expect(made.getByText(/\/join\/hooks\/actions\/riffle\/reindex$/)).toBeTruthy();
    expect(await screen.findByText("kitshn runs again. Nothing is left to do.")).toBeTruthy();
    expect(made.getByRole("button", { name: "Copy the token" })).toBeTruthy();
    await click("Close");
    await waitFor(() => expect(screen.queryByText(HEALTH)).toBeNull());
  });
});

describe("the calls", () => {
  const answer = (data: unknown) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true, data }));
    vi.stubGlobal("fetch", fetch);
    return () => fetch.mock.calls.map(([url, init]) => [url, init?.body]);
  };

  it("reads on the plain login and takes null for nothing left", async () => {
    const calls = answer({ returned: null });
    expect(await httpReturned.read()).toBeNull();
    expect(calls()).toEqual([["/op/copies.returned", "{}"]]);
    answer({ returned: { madeAt: 1 } });
    await expect(httpReturned.read()).rejects.toThrow("bad answer");
  });

  it("makes a new token, because the old one stopped", async () => {
    const calls = answer({ token: "demo-token", path: "/join/hooks/actions/nas/sync" });
    expect(await httpReturned.webhookToken("nas" as never, "sync")).toEqual({
      url: `${window.location.origin}/join/hooks/actions/nas/sync`,
      token: "demo-token",
    });
    expect(calls()).toEqual([
      ["/op/actions.webhook_token", '{"cardId":"nas","action":"sync","rotate":true}'],
    ]);
  });
});

it("takes only the two states from /api/state", () => {
  const state = {
    rooms: [],
    cards: [],
    members: [],
    wires: [],
    memberEdges: [],
    uiLayout: {},
    pauseMode: "off",
    admin: true,
    viewer: "you",
    pendingAsksCount: 0,
    siteMeta: {},
    recipeNeeds: {},
    cardHealth: {},
    cardAlerts: {},
    siteReleases: {},
  };
  expect(decodeState({ ...state, returned: "left" }).returned).toBe("left");
  expect(decodeState(state).returned).toBeUndefined();
  expect(() => decodeState({ ...state, returned: "soon" })).toThrow("invalid returned state");
});
