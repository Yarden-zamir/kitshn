import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi, afterEach } from "vitest";
import type { CardId, RoomId } from "@kitshn/core/client";
import { DropApproval } from "./deploy.ts";
import { DropDialog } from "./DropDialog.tsx";
import type { DropCandidate, DropOps } from "./types.ts";
import { checkSiteLink } from "../AutomaticLink.tsx";
import { SiteOutcome } from "./SiteAddress.tsx";

const automatic = "ks-0123456789abcdefabcd.sample.workers.dev";
const roomId = "team" as RoomId;
const review = {
  automatic,
  public: true,
  audience: "opaque",
  proposal: "proposal",
  remaining: 8,
};
function fixture(preferred?: string, remaining = 8) {
  const run = vi.fn(async () => ({ cardIds: [] }));
  const choice: DropCandidate = {
    id: "files:site",
    plugin: "files",
    cardLook: "site",
    label: "Site",
    description: "Page",
    staticSite: true,
    defaultTitle: "Lunch",
    needsInput: [],
    optionalInput: ["hostname"],
    suggestHostnames: () => (preferred ? [preferred] : []),
    priority: 1,
    run,
  };
  const ops = {
    plugin: vi.fn(async () => ({ ok: true, data: { ...review, remaining } })),
  } as unknown as DropOps;
  render(
    <DropDialog
      candidates={[choice]}
      ops={ops}
      roomId={roomId}
      rooms={[
        { id: roomId, parentRoomId: null, name: "Team" },
        { id: "open" as RoomId, parentRoomId: null, name: "Open" },
      ]}
      onClose={vi.fn()}
      onDone={vi.fn()}
    />,
  );
  return { run, user: userEvent.setup() };
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
afterEach(() => vi.unstubAllGlobals());

it("binds the full server audience even when the map sees no Room Wires", async () => {
  const { run, user } = fixture();
  await screen.findByText("Anyone can open this");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText(/addresses left/)).toBeNull();
  await user.click(button("Publish Site"));
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      roomId,
      hostname: null,
      addressReview: { automatic, audience: "opaque", proposal: "proposal" },
    }),
    expect.anything(),
  );
});

it("shows low capacity only for automatic addresses and keeps the audience when saving", async () => {
  const { run, user } = fixture(undefined, 2);
  await screen.findByText(/2 automatic addresses left/);
  await user.click(button("Save without a link"));
  expect(screen.queryByText(/addresses left/)).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText("Anyone can open this")).toBeTruthy();
  await user.click(button("Save Site"));
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ addressReview: { audience: "opaque", automatic: null } }),
    expect.anything(),
  );
});

it("keeps the reviewed destination and checks the original Ask after publishing needs approval", async () => {
  const { run, user } = fixture();
  const check = vi.fn(async () => ({ cardIds: ["lunch" as CardId] }));
  run.mockRejectedValueOnce(new DropApproval("Waiting for approval.", [], "existing", check));
  await screen.findByText("Anyone can open this");
  await user.click(button("Publish Site"));
  expect(screen.getByRole("link", { name: /Open the Ask/ }).getAttribute("href")).toContain("existing");
  expect(button("Custom domain").disabled).toBe(true);
  expect(screen.getByText("Anyone can open this")).toBeTruthy();
  await user.click(button("Check approval"));
  expect(check).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledOnce();
});

it("prefers a visible domain and validates the selected destination", async () => {
  const { user } = fixture("lunch.example.com");
  const field = (await screen.findByLabelText("Custom address")) as HTMLInputElement;
  expect(field.value).toBe("lunch.example.com");
  await user.clear(field);
  expect(button("Publish Site").disabled).toBe(true);
  await user.click(button("Automatic"));
  expect(screen.getByText("Anyone can open this")).toBeTruthy();
});

it("keeps a typed domain across Room reviews without changing the audience", async () => {
  const { user } = fixture();
  await screen.findByText("Anyone can open this");
  await user.click(button("Custom domain"));
  await user.type(screen.getByLabelText("Custom address"), "typed.example.org");
  await user.click(button("Team"));
  await user.click(button("Open"));
  expect(await screen.findByLabelText("Custom address")).toHaveProperty("value", "typed.example.org");
  expect(screen.getByText("Anyone can open this")).toBeTruthy();
});

it("checks only the existing revision and never copies stale or redirected results", async () => {
  const plugin = vi.fn(async () => ({ ok: true, data: { state: "confirmed" } }));
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { headers: { "x-kitshn-release": "old" } }))
    .mockResolvedValueOnce(new Response(null, { headers: { "x-kitshn-release": "current" } }));
  vi.stubGlobal("fetch", fetch);
  const user = userEvent.setup();
  render(
    <SiteOutcome
      initialLink={null}
      onClose={vi.fn()}
      ops={{ plugin } as unknown as DropOps}
      route={{ cardId: "lunch" as CardId, revision: "current", automatic, confirmed: false }}
    />,
  );
  await user.click(button("Check routing"));
  expect(screen.queryByText("Copy link")).toBeNull();
  await user.click(button("Check routing"));
  expect(button("Copy link")).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith(
    "https://" + automatic + "/",
    expect.objectContaining({ credentials: "omit", redirect: "error", method: "HEAD" }),
  );
  expect(plugin.mock.calls).toEqual(
    Array(2).fill(["release.activate", { cardId: "lunch", revision: "current" }]),
  );
});

it("relays only the matching browser receipt and waits for the original activation to confirm", async () => {
  const route = { automatic, revision: "current", cardId: "lunch" as CardId, confirmed: false };
  const plugin = vi
    .fn<DropOps["plugin"]>()
    .mockResolvedValueOnce({ ok: true, data: { state: "routing" } })
    .mockResolvedValueOnce({ ok: true, data: { state: "confirmed" } });
  const observed = Date.now() + "." + "a".repeat(64);
  const response = (revision: string) =>
    new Response(null, { headers: { "x-kitshn-release": revision, "x-kitshn-observed": observed } });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce(response("old")).mockResolvedValue(response("current")),
  );
  expect(await checkSiteLink({ plugin }, route)).toBeNull();
  expect(plugin).not.toHaveBeenCalled();
  expect(await checkSiteLink({ plugin }, route)).toBeNull();
  expect(await checkSiteLink({ plugin }, route)).toBe("https://" + automatic + "/");
  expect(plugin.mock.calls).toEqual(
    Array(2).fill(["release.activate", { cardId: "lunch", revision: "current", observed }]),
  );
});
