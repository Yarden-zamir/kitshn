// kitshn came back from a copy: an owner sees who can control everything and takes somebody out, resumes with the
// passkey, and finds what is left in Health until nothing is.
import {
  buildGraph,
  type GraphInput,
  type MemberId,
  type OpResult,
  type ReturnedMember,
  type WireId,
} from "@kitshn/core/client";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { decodeState } from "../lib/state.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { ReturnState } from "../rooms/demo-returned.ts";
import { PluginOpRefused } from "../lib/plugin-op.ts";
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
    expect(work.getByRole("heading").textContent).toBe("To do after Resume 12");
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
    expect(work.queryByRole("button", { name: /^New token/ })).toBeNull();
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

  it("revokes an agent, which ends all its access and nothing of its group", async () => {
    const { source, call } = open("everything");
    const revoke = vi.spyOn(source.devices, "revoke");
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out build agent" }));
    expect(screen.getByText("build agent loses all access.")).toBeTruthy();
    await click("Take out build agent");
    await waitFor(() => expect(screen.queryByText("build agent")).toBeNull());
    expect(revoke.mock.calls).toEqual([["build-agent"]]);
    expect(call).not.toHaveBeenCalled();
    expect(screen.getByText("night agent")).toBeTruthy();
    // The others too, but a machine only after Resume.
    await click("Show names");
    expect(screen.getByText("Machines can go after Resume.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Take out t3 on studio" })).toBeNull();
    await click("Take out claude-laptop");
    await click("Take out claude-laptop");
    await waitFor(() => expect(revoke.mock.calls).toEqual([["build-agent"], ["claude-laptop"]]));
  });

  it("ends only the control when kitshn refuses the revoke, after another question", async () => {
    const { source, call } = open("everything");
    vi.spyOn(source.devices, "revoke").mockRejectedValue(
      new PluginOpRefused("build agent approves the Wires w-far.", false, "invalid"),
    );
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out build agent" }));
    await click("Take out build agent");
    expect(
      await screen.findByText(
        "build agent cannot go completely before Resume. build agent loses full control. So does night agent, through the same group. Other access stays. Change that after Resume.",
      ),
    ).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
    await click("Take out build agent");
    await waitFor(() =>
      expect(call.mock.calls).toEqual([["wire.delete", { wireId: "w-back-helpers" }, { passkey: false }]]),
    );
  });

  it("keeps the revoke after a passkey that somebody closed", async () => {
    const { source } = open("everything");
    const revoke = vi
      .spyOn(source.devices, "revoke")
      .mockRejectedValueOnce(new PluginOpRefused("Passkey confirmation cancelled.", true, "passkey"));
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out build agent" }));
    await click("Take out build agent");
    expect((await screen.findByRole("alert")).textContent).toBe("Passkey confirmation cancelled.");
    expect(screen.getByText("build agent loses all access.")).toBeTruthy();
    await click("Take out build agent");
    await waitFor(() => expect(revoke).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("build agent")).toBeNull());
  });

  it("keeps Resume and Close waiting until a removal has its answer", async () => {
    const { source } = open("everything");
    const answer = Promise.withResolvers<never>();
    vi.spyOn(source.devices, "revoke").mockReturnValue(answer.promise);
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out build agent" }));
    await click("Take out build agent");
    expect(button("Resume kitshn")).toHaveProperty("disabled", true);
    expect(button("Close")).toHaveProperty("disabled", true);
    answer.reject(new Error("The connection broke."));
    expect((await screen.findByRole("alert")).textContent).toBe("The connection broke.");
    expect(button("Resume kitshn")).toHaveProperty("disabled", false);
  });

  it("tries again with what is still there, and takes what is gone for done", async () => {
    const { source, call } = open("unchecked");
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out t3 on studio" }));
    // The first try works, and only its answer gets lost.
    const real = call.getMockImplementation()!;
    call.mockImplementationOnce(async (name, input, options) => {
      await real(name, input, options);
      throw new Error("The connection broke.");
    });
    const read = vi.spyOn(source.panels.returned, "read").mockRejectedValue(new Error("no answer"));
    await click("Take out t3 on studio");
    expect(await screen.findByText("The connection broke.")).toBeTruthy();
    expect(await screen.findByText("t3 on studio is out already.")).toBeTruthy();
    call.mockClear();
    read.mockRestore();
    await click("Take out t3 on studio");
    await waitFor(() => expect(screen.queryByText("t3 on studio is out already.")).toBeNull());
    expect(call).not.toHaveBeenCalled();
    // A server that no longer knows it means the same.
    call.mockResolvedValueOnce(refusal("not-found", "No member alex.") as never);
    await click("Take out Alex");
    await click("Take out Alex");
    await waitFor(() => expect(screen.queryByText("Alex loses all access.")).toBeNull());
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
  });

  it("gives the focus back to Take out after Keep, and adds no empty line to a row", async () => {
    open("everything");
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out Alex" }));
    expect(document.activeElement).toBe(button("Keep"));
    await click("Keep");
    expect(document.activeElement).toBe(button("Take out Alex"));
    expect(document.querySelector(".return-dialog .row-status")).toBeNull();
  });

  it("names everybody who loses control with a machine", async () => {
    const { call } = open("unchecked");
    await dialog(CLOSED);
    await userEvent.click(await screen.findByRole("button", { name: "Take out t3 on studio" }));
    expect(
      screen.getByText(/^t3 on studio loses full control\. So do build agent and night agent, through/),
    ).toBeTruthy();
    await click("Take out t3 on studio");
    await waitFor(() => expect(screen.queryByText("night agent")).toBeNull());
    expect(call.mock.calls).toEqual([["wire.delete", { wireId: "w-back-helpers" }, { passkey: false }]]);
    // They lost control, not their place.
    expect(screen.getByRole("heading", { name: "Others 10" })).toBeTruthy();
    await click("Show names");
    expect(screen.getByText("build agent")).toBeTruthy();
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
    // Another question first, because the second way does less.
    expect(await screen.findByText(/^Alex cannot go completely before Resume\./)).toBeTruthy();
    expect(call.mock.calls.map(([, , options]) => options)).toEqual([{ passkey: false }, { passkey: true }]);
    call.mockResolvedValueOnce(refusal("k105", "kitshn needs an owner."));
    await click("Take out Alex");
    expect((await screen.findByRole("alert")).textContent).toBe("kitshn needs an owner.");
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

  it("shows an ordinary Pause to anybody but an owner", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false, returned: "nothing" });
    const load = source.load;
    vi.spyOn(source, "load").mockImplementation(async () => ({
      ...(await load()),
      viewer: "sam" as MemberId,
    }));
    render(<App demo source={source} />);
    expect(await screen.findByText(/kitshn refuses changes and new requests/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Nothing offers a button that kitshn would refuse.
    expect(screen.queryByRole("button", { name: /Resume/ })).toBeNull();
    await click("Menu");
    expect(screen.queryByRole("menuitem", { name: /Resume|Pause/ })).toBeNull();
  });

  it("takes a read without an answer for failed after 10 seconds, and can resume then", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const source = demoRoomsSource({ latencyMs: 0, live: false, returned: "nothing" });
      vi.spyOn(source.panels.returned, "read").mockReturnValue(new Promise(() => {}));
      render(<App demo source={source} />);
      const seconds = async (count: number) => {
        for (let each = 0; each < count; each++) await act(() => vi.advanceTimersByTimeAsync(1_000));
      };
      await seconds(9);
      expect(button("Resume kitshn")).toHaveProperty("disabled", true);
      await seconds(3);
      expect(screen.getByText("Could not load what came back: kitshn did not answer.")).toBeTruthy();
      expect(button("Retry")).toBeTruthy();
      expect(button("Resume kitshn")).toHaveProperty("disabled", false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says that nobody knows about combined approvals apart from the work, and names no empty address", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false, returned: "nothing" });
    const read = source.panels.returned.read;
    vi.spyOn(source.panels.returned, "read").mockImplementation(async () => ({
      ...(await read())!,
      combinedApprovals: "unknown",
      from: { address: "", sameAccount: false },
    }));
    render(<App demo source={source} />);
    const view = await dialog(CLOSED);
    const know = within(await view.findByRole("region", { name: "Good to know" }));
    expect(know.getByText("Combined approvals are off")).toBeTruthy();
    expect(view.getAllByText("Combined approvals are off")).toHaveLength(1);
    expect(view.getByText(/It is from another Cloudflare account\./)).toBeTruthy();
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
    const loaded = await demoRoomsSource({ latencyMs: 0, live: false, returned: "unchecked" }).load();
    const snapshot = { ...loaded, graph: change(loaded.graph) };
    return (id: string, fullControl: ReturnedMember["fullControl"] = "yes") => {
      const name = snapshot.graph.members.find((each) => each.id === id)?.name ?? id;
      const member = {
        memberId: id as MemberId,
        name,
        kind: "person",
        email: null,
        machineId: null,
      } as const;
      return takeOut(buildGraph(snapshot.graph), snapshot, { ...member, fullControl }, NOW);
    };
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
    expect(out("t3-studio")).toEqual({
      refusal: "You have full control through the same group. Change the group after Resume.",
    });
    expect(out("you")).toEqual({ refusal: "This can only change after Resume." });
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
      asks: [],
      approves: true,
    });
    expect(out("sam")).toMatchObject({ all: true });
  });

  it("says who then needs an approval each time, and who cannot go at all", async () => {
    const out = await with_((graph) => ({
      ...graph,
      wires: [
        ...graph.wires.map((each) =>
          each.id === "w-back-release-agent" ? { ...each, asks: "helpers" as MemberId } : each,
        ),
        {
          ...graph.wires.find((each) => each.id === "w-back-alex")!,
          id: "w-asks" as WireId,
          who: "night-agent" as MemberId,
          asks: "you" as MemberId,
        },
      ],
    }));
    expect(out("t3-studio")).toMatchObject({
      others: ["build agent"],
      asks: ["night agent"],
      approves: true,
    });
    expect(out("dana", "no")).toEqual({
      refusal: "dana approves requests for others. Change that after Resume.",
    });
    expect(out("nobody")).toMatchObject({ calls: [], all: true });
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
    expect(await view.findByText(/12 things are left to do/)).toBeTruthy();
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
    expect(screen.getByText("12 things are left to do.")).toBeTruthy();
    const again = async () => {
      await click("Open the list");
      return dialog(LEFT);
    };
    const row = async (name: string) => within((await (await again()).findByText(name)).closest("li")!);
    await userEvent.click((await row("pi")).getByRole("button", { name: "Connect again: pi" }));
    await screen.findByRole("dialog", { name: /Connect pi again/ });
    await userEvent.keyboard("{Escape}");
    await userEvent.click((await row("secrets")).getByRole("button", { name: "Open: secrets" }));
    expect(screen.queryByRole("dialog", { name: LEFT })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "secrets" })).toBeTruthy();
  });

  it("shows a new token where the person tapped, with the focus, and keeps the order of the list", async () => {
    open("left");
    await screen.findByRole("region", { name: "Room Games" });
    await openHealth();
    await click("Open the list");
    const row = (await screen.findByText("2 webhooks without a token")).closest<HTMLElement>(".row")!;
    await userEvent.click(within(row).getByRole("button", { name: "New token: Reindex, riffle" }));
    const token = await within(row).findByRole("group", { name: "New token: Reindex, riffle" });
    expect(document.activeElement).toBe(token);
    expect(await within(row).findByText("1 webhook without a token")).toBeTruthy();
    expect([...row.querySelectorAll(".return-item")].map((each) => each.textContent)).toEqual([
      "Reindex, riffle",
      "Sync the photos, studio",
    ]);
    expect(document.activeElement).toBe(token);
    expect(within(row).getByRole("button", { name: "New token: Sync the photos, studio" })).toBeTruthy();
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
          keySeen: true,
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
    await userEvent.click(await screen.findByRole("button", { name: "New token: Reindex, riffle" }));
    const made = within(await screen.findByRole("group", { name: "New token: Reindex, riffle" }));
    expect(made.getByText(/\/join\/hooks\/actions\/riffle\/reindex$/)).toBeTruthy();
    expect(await screen.findByText("kitshn runs again. Nothing is left to do.")).toBeTruthy();
    expect(made.getByRole("button", { name: "Copy the token: Reindex, riffle" })).toBeTruthy();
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
