// Agents change the map all day, so somebody who shares reads, reviews and sends while it changes under them.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { buildGraph, CHANGED_SINCE_READ, type Wire } from "@kitshn/core/client";
import { leaf, M, onCard, wire, world } from "../../../core/src/testkit.ts";
import { Identity } from "../ask/identity.ts";
import { SharingClient } from "../ask/sharing-client.ts";
import * as op from "../lib/op.ts";
import { resetReload } from "../lib/reload.ts";
import { MapIdentitySettings } from "../panels/SettingsPanel.tsx";
import { AccessMatrix } from "./AccessMatrix.tsx";
import { EMPTY_LAYOUT } from "./grid.ts";
import { MapSharing } from "./MapSharing.tsx";
import type { ReadAccess } from "./sharing.ts";
import type { RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";

beforeEach(() => {
  sessionStorage.clear();
  resetReload();
});

const target = onCard("app");
const bobs = wire("bobs", target, "bob");
const GAINS = "carol gains use on app.";

/** A page with the real client of the login. `kitshn` is the state of the Worker, and `change` is somebody else. */
function page(what: "share" | "settings" = "share") {
  const kitshn = {
    revision: 1,
    wires: [bobs] as Wire[],
    trust: { defaultAgeMs: 600_000, providers: [] },
    effects: [GAINS],
  };
  const viewer = M("alice");
  const mapOf = (): RoomsSnapshot => ({
    viewer,
    admin: true,
    pauseMode: "off",
    graph: world(kitshn.wires, { members: [leaf("carol", "person")] }),
    layout: EMPTY_LAYOUT,
    siteReleases: {},
    cardAlerts: {},
    cardHealth: {},
    recipeNeeds: {},
  });
  const account = {
    origin: location.origin,
    installation: "home",
    member: viewer,
    email: "alice@example.test",
  };
  const login = new Identity(account, Date.now() + 600_000, vi.fn());
  /** Holds back each answer of this route until the test lets it go. */
  const held = { review: null as Promise<void> | null };
  const send = vi.spyOn(login, "send").mockImplementation(async (route, body, signal) => {
    const now = { ...kitshn };
    if (route === "sharing/review" && held.review) await held.review;
    await Promise.resolve();
    signal.throwIfAborted();
    const says = { person: { kind: "person", ...account }, expiresAt: Date.now() + 600_000 };
    if (route === "sharing/review")
      return { ...says, proposal: body, reviewKey: now.effects.join(), effects: now.effects };
    return {
      ...says,
      viewer,
      revision: "r" + now.revision,
      wires: now.wires,
      methods: [],
      trust: now.trust,
      extendedWrites: true,
      manageTrust: true,
      changesTrust: true,
    };
  });
  const read = vi.fn<ReadAccess>(
    async () =>
      ({
        caller: viewer,
        partial: false,
        revision: "r" + kitshn.revision,
        kind: "card",
        cardId: "app",
        name: "App",
        site: null,
        grants: kitshn.wires.map((w) => ({ ...w, inherited: false, wireId: w.id, leafId: w.who })),
        wires: kitshn.wires,
        inheritedWires: [],
        directWiresComplete: true,
        canInvite: true,
        canRemove: true,
        canEnroll: true,
      }) as never,
  );
  const runCall = vi.fn<ReturnType<typeof useRooms>["runCall"]>();
  const client = new SharingClient(login);
  const store = { access: read, run: vi.fn(), runBatch: vi.fn(), trackAction: vi.fn(), setNotice: vi.fn() };
  const nextMap = vi.fn(async () => false);
  const view = (map: RoomsSnapshot) => (
    <MapSharing.Provider
      value={
        { client, login, map, trying: false, openInbox: vi.fn(), nextMap, signInAgain: vi.fn() } as never
      }
    >
      {what === "settings" ? (
        <MapIdentitySettings />
      ) : (
        <AccessMatrix
          dropTier={null}
          highlight={null}
          graph={buildGraph(map.graph)}
          snapshot={map}
          target={target}
          store={store}
          runCall={runCall}
          now={Date.now()}
          onClose={() => {}}
        />
      )}
    </MapSharing.Provider>
  );
  const { rerender } = render(view(mapOf()));
  const user = userEvent.setup();
  const button = (name: string | RegExp) => screen.findByRole("button", { name });
  return {
    kitshn,
    held,
    send,
    runCall,
    login,
    click: async (name: string | RegExp) => user.click(await button(name)),
    who: async (name: string) =>
      user.click(within(await screen.findByRole("group", { name: "Who" })).getByRole("button", { name })),
    /** Somebody else changes something, and this page hears of it. */
    change: async (patch: Partial<typeof kitshn> = {}) => {
      Object.assign(kitshn, { revision: kitshn.revision + 1 }, patch);
      rerender(view(mapOf()));
      await act(async () => {});
    },
    reviews: () => send.mock.calls.filter(([route]) => route === "sharing/review").length,
  };
}
/** What a page never says while its connection works. */
const calm = () => {
  expect(document.body.textContent).not.toMatch(/connection|Reopen|Could not/i);
  expect(screen.queryByRole("alert")).toBeNull();
};
async function draft(on: ReturnType<typeof page>) {
  await on.click("Add a Member at USE");
  await on.who("carol");
}

it("keeps an open review while others change the map, and moves nothing when it says the same", async () => {
  const on = page();
  await draft(on);
  await on.click("Review access");
  const line = await screen.findByText(GAINS);
  const confirm = screen.getByRole("button", { name: "Confirm changes" });
  for (let i = 0; i < 3; i++) await on.change();
  await vi.waitFor(() => expect(on.reviews()).toBeGreaterThan(1));
  expect(screen.getByText(GAINS)).toBe(line);
  expect(screen.getByRole("button", { name: "Confirm changes" })).toBe(confirm);
  expect(confirm).toHaveProperty("disabled", false);
  expect(screen.queryByText("New")).toBeNull();
  calm();
});

it("answers a review that was asked before somebody else changed the map", async () => {
  const on = page();
  await draft(on);
  const { promise, resolve } = Promise.withResolvers<void>();
  on.held.review = promise;
  await on.click("Review access");
  await on.change();
  await on.change();
  expect(screen.getByText("Checking this change…")).toBeTruthy();
  on.held.review = null;
  await act(async () => resolve());
  expect(await screen.findByText(GAINS)).toBeTruthy();
  calm();
});

it("shows the new text of a review that says something else now, and says so", async () => {
  const on = page();
  await draft(on);
  await on.click("Review access");
  await screen.findByText(GAINS);
  await on.change({ effects: [GAINS, "carol gains use on Garden."] });
  expect(await screen.findByText("carol gains use on Garden.")).toBeTruthy();
  expect(screen.getAllByText("New")).toHaveLength(1);
  expect(screen.getByText(/^Somebody changed access meanwhile/)).toBeTruthy();
  calm();
});

it("keeps what was chosen after Back, and while nothing is reviewed", async () => {
  const on = page();
  await draft(on);
  await on.click("1h");
  await on.change();
  await on.click("Review access");
  await screen.findByText(GAINS);
  await on.change();
  await on.click("Back");
  await on.change();
  expect(screen.getByRole("button", { name: "1h" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("group", { name: "Who" }).textContent).toContain("carol");
  calm();
  await on.click("Review access");
  expect(await screen.findByText(GAINS)).toBeTruthy();
});

it("stays with the draft after Back, also when the review was just read again", async () => {
  const on = page();
  await draft(on);
  await on.click("Review access");
  await screen.findByText(GAINS);
  const { promise, resolve } = Promise.withResolvers<void>();
  on.held.review = promise;
  await on.change();
  expect(on.reviews()).toBe(2);
  await on.click("Back");
  await act(async () => resolve());
  expect(screen.getByRole("button", { name: "Review access" })).toBeTruthy();
  expect(screen.queryByText("Review changes")).toBeNull();
});

it("lets somebody read, review and send while something changes all the time and answers are slow", async () => {
  const on = page();
  on.runCall.mockResolvedValue({ ok: true, data: { wireId: bobs.id, changeId: "1" as never } });
  const slow = () => {
    on.held.review = new Promise((done) => setTimeout(done, 60));
  };
  const step = async () => {
    slow();
    await on.change();
    await act(async () => void (await new Promise((done) => setTimeout(done, 15))));
  };
  await step();
  await draft(on);
  await step();
  await on.click("Review access");
  for (let i = 0; i < 12; i++) await step();
  // The review itself also keeps up, although no answer comes before the next change.
  on.kitshn.effects = ["carol gains use on Garden."];
  for (let i = 0; i < 12; i++) await step();
  expect(screen.getByText("carol gains use on Garden.")).toBeTruthy();
  calm();
  await vi.waitFor(
    () => expect(screen.getByText("Confirm changes").closest("button")!.disabled).toBe(false),
    {
      timeout: 2_000,
    },
  );
  await step();
  await on.click("Confirm changes");
  expect(on.runCall).toHaveBeenCalledOnce();
  expect(await screen.findByText(/carol has access/)).toBeTruthy();
});

it("says what somebody else did to the share that is edited, and goes on with what was chosen", async () => {
  const on = page();
  const endsAt = Date.now() + 86_400_000;
  await on.click(/^bob/);
  await on.click("USE");
  await on.change({ wires: [{ ...bobs, level: "control", endsAt }] });
  expect((await screen.findByText(/^Somebody changed this share meanwhile\./)).textContent).toContain(
    "Now it is Control ·",
  );
  expect(screen.getByRole("button", { name: "USE" }).getAttribute("aria-pressed")).toBe("true");
  // The end that nobody chose here is that of the share as it is now.
  expect(screen.queryByText("No expiry")).toBeNull();
  calm();
  await on.click("Review access");
  expect(await screen.findByText(GAINS)).toBeTruthy();
  expect(on.send.mock.lastCall![1]).toMatchObject({ wires: [{ id: "bobs", level: "use", endsAt }] });
});

it("makes a new share of what was chosen when somebody took the edited one away", async () => {
  const on = page();
  await on.click(/^bob/);
  await on.click("USE");
  await on.change({ wires: [] });
  expect(await screen.findByText(/^Somebody took this share away meanwhile\./)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Review removal" })).toBeNull();
  await on.click("Review access");
  await screen.findByText(GAINS);
  const [change] = (on.send.mock.lastCall![1] as { wires: { id: string; who: string }[] }).wires;
  expect(change).toMatchObject({ who: "bob", level: "use" });
  expect(change!.id).not.toBe("bobs");
});

it("says that the connection failed only when it did", async () => {
  const on = page();
  await draft(on);
  const answers = on.send.getMockImplementation()!;
  const fails = (error: unknown) =>
    on.send.mockImplementation(async (...asked) => {
      if (asked[0] === "sharing/review") throw error;
      return answers(...asked);
    });
  fails(new Error("Sharing answer"));
  await on.click("Review access");
  expect((await screen.findByRole("alert")).textContent).not.toMatch(/connection/);
  await on.click("Back");
  fails(new TypeError("Failed to fetch"));
  await on.click("Review access");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Check your connection/);
  await on.click("Back");
  // The page itself ended the read. The draft is there again, and nothing went wrong.
  fails(new DOMException("over", "AbortError"));
  await on.click("Review access");
  expect(await screen.findByRole("button", { name: "Review access" })).toBeTruthy();
  calm();
});

it("keeps a review of the settings for verification in the same way", async () => {
  const call = vi.spyOn(op, "callOp");
  onTestFinished(() => call.mockRestore());
  const on = page("settings");
  on.kitshn.effects = ["2 shares ask more often."];
  await on.click("9 hours");
  await on.change();
  await on.click("Review settings");
  const line = await screen.findByText("2 shares ask more often.");
  for (let i = 0; i < 3; i++) await on.change();
  expect(screen.getByText("2 shares ask more often.")).toBe(line);
  calm();
  // What it does changes as it is sent. It is read again, and nobody starts over.
  call.mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: CHANGED_SINCE_READ } });
  on.kitshn.effects = ["3 shares ask more often."];
  await on.click("Confirm changes");
  await on.change();
  expect(await screen.findByText("3 shares ask more often.")).toBeTruthy();
  await on.click("Back");
  // Somebody else changed these very settings, and what was typed can still go on.
  await on.change({ trust: { defaultAgeMs: 60_000, providers: [] } });
  await screen.findByText(/^Somebody changed these settings meanwhile\./);
  await on.click("Go on with mine");
  await on.click("Review settings");
  await screen.findByText("3 shares ask more often.");
  expect(on.send.mock.lastCall![1]).toMatchObject({ trust: { defaultAgeMs: 32_400_000 } });
});

it("goes on with only what this person changed in the settings, and leaves what somebody else set", async () => {
  const ci = { id: "ci", issuer: "https://ci.example.com", predicate: "passed", subject: "app" };
  const key = { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" };
  const provider = { ...ci, maxLifetimeMs: 600_000, algorithm: "EdDSA", publicKey: key };
  const on = page("settings");
  await on.change({ trust: { defaultAgeMs: 600_000, providers: [provider] as never } });
  await on.click("9 hours");
  await on.change({ trust: { defaultAgeMs: 600_000, providers: [] } });
  await screen.findByText(/The trusted providers changed too\./);
  await on.click("Go on with mine");
  await on.click("Review settings");
  await screen.findByText(GAINS);
  expect(on.send.mock.lastCall![1]).toMatchObject({ trust: { defaultAgeMs: 32_400_000, providers: [] } });
});
