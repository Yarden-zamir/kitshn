import type { RequestView } from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { IdentityReview, Proposal } from "./identity-sharing.ts";
import { Refusal } from "./identity.ts";
import { useAccessForAWhile } from "./AccessForAWhile.tsx";

const HOUR = 3_600_000;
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
type Outcome = "committed" | "stale" | "pending";
const scope = {
  who: "bot",
  targetKind: "card",
  targetId: "shop",
  level: "control",
  ops: ["x"],
  requirements: [],
};
const offer = { count: 3, expiresAt: Date.now() + 24 * HOUR, scope };
const answers = ({ commit = "committed", status = "stale", offered = offer as object | null } = {}) => {
  const review = vi.fn(async (proposal: Proposal) => ({
    proposal,
    reviewKey: "k",
    effects: ["agent gets control"],
  }));
  const share = {
    viewer: "alex" as never,
    review,
    commit: vi.fn(async (_review: IdentityReview) => commit as Outcome),
    status: vi.fn(async (_id: string) => status as Outcome),
  };
  return {
    ...share,
    offer: vi.fn(async (_request: string) => ({ revision: "v1", offer: offered })),
    share: vi.fn((_revision: string) => share),
  };
};
type Source = ReturnType<typeof answers>;
const Page = (props: { source: Source; view: RequestView; done: (notice: string) => void }) => {
  const { note, page } = useAccessForAWhile(props.source, props.view, props.done);
  return <>{page ?? note ?? "only the request"}</>;
};
const show = (source: Source, view: RequestView) => {
  const done = vi.fn<(notice: string) => void>();
  render(<Page source={source} view={view} done={done} />);
  return done;
};
/** The one share of a change that kitshn reads or gives. */
const wireOf = ({ wires }: Proposal & { wires?: unknown }) => (wires as { id: string; endsAt: number }[])[0]!;
const open = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "Give access for a while…" }));
const press = async (name: string) => {
  const button = await screen.findByRole<HTMLButtonElement>("button", { name });
  await waitFor(() => expect(button.disabled).toBe(false), { timeout: 3000 });
  fireEvent.click(button);
};

it("offers nothing, and says nothing, for a request that comes the first time or that asks somebody else", async () => {
  const none = answers({ offered: null });
  show(none, request("compose.restart"));
  await waitFor(() => expect(none.offer).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("button")).toBeNull();
  const source = answers();
  show(source, request("compose.restart", { rows: [] }));
  expect(source.offer).not.toHaveBeenCalled();
});
it("shares one operation for an hour, and names who still approves", async () => {
  const source = answers();
  const rows = [
    ...request("x").rows,
    { id: "b", kind: "approval", label: "dana", actions: [], answered: false },
  ];
  const done = show(source, request("compose.restart", { rows }));
  expect((await screen.findByText(/Asked for the/)).textContent).toBe("Asked for the third time this week.");
  await open();
  expect((await screen.findByText(/agent can restart shop until/)).textContent).toContain(
    "as often as needed",
  );
  expect(screen.getByText(/dana still approves each time/)).toBeTruthy();
  expect(screen.queryByText(/not only this one/)).toBeNull();
  await press("Share for 1 hour");
  await waitFor(() => expect(done).toHaveBeenCalledWith(expect.stringContaining("Shared until")));
  // What the person read is what kitshn gets, whole.
  const read = (await source.review.mock.results[0]!.value) as IdentityReview;
  expect(source.commit.mock.calls).toEqual([[read]]);
  expect(read.proposal).toMatchObject({ viewer: "alex", revision: "v1", wires: [scope] });
  expect(wireOf(read.proposal).endsAt).toBeLessThanOrEqual(Date.now() + HOUR);
});
it("says first that a command can be any command, and takes 15 minutes", async () => {
  const source = answers();
  show(source, request("exec.run", { command: { argv: ["ls"], facts: [], variables: [], input: "none" } }));
  await open();
  const red = await screen.findByRole("region", { name: "Any command" });
  expect(red.textContent).toMatch(/agent can run any command on shop, not only this one, until/);
  await waitFor(() => expect(source.review).toHaveBeenCalledTimes(1));
  expect(wireOf(source.review.mock.calls[0]![0]).endsAt).toBeLessThanOrEqual(Date.now() + HOUR / 4);
  expect(screen.getByRole("button", { name: "Share for 15 min" })).toBeTruthy();
});
it("gives nothing on Cancel, and says why kitshn refuses", async () => {
  const source = answers();
  source.commit.mockRejectedValue(new Refusal("The map changed."));
  const done = show(source, request("compose.restart"));
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Close" }));
  await screen.findByText(/Asked for the/);
  expect(source.commit).not.toHaveBeenCalled();
  await open();
  await press("Share for 1 hour");
  expect((await screen.findByRole("alert")).textContent).toBe("The map changed.");
  expect(done).not.toHaveBeenCalled();
});
it("says that nothing is shared when somebody changed access meanwhile", async () => {
  const done = show(answers({ commit: "stale" }), request("compose.restart"));
  await open();
  await press("Share for 1 hour");
  expect((await screen.findByRole("alert")).textContent).toContain("Access changed");
  expect(done).not.toHaveBeenCalled();
});
it.each([
  ["committed", /^Shared until/],
  ["pending", /^Not shared yet: .*Go on in the Inbox/],
] as const)("looks once for a share that has no answer yet: %s", async (status, words) => {
  const source = answers({ commit: "pending", status });
  const done = show(source, request("compose.restart"));
  await open();
  await press("Share for 1 hour");
  await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(done.mock.calls[0]![0]).toMatch(words);
  const { proposal } = source.commit.mock.calls[0]![0];
  expect(source.status.mock.calls).toEqual([[proposal.requestId]]);
  expect(source.commit).toHaveBeenCalledTimes(1);
});

it.each([
  [
    "release.deploy",
    {},
    "Any files",
    ["agent can publish any files to shop, not only these, until"],
    ["each later run"],
  ],
  [
    "release.deploy",
    { caller: "repo:acme/shop" },
    "Any files",
    ["not only these", "each later run of any workflow"],
    [],
  ],
  [
    "service.apply",
    { command: { argv: ["serve"], service: true, facts: [], variables: [], input: "none" } },
    "Any command",
    ["agent can run any command on shop, not only this one"],
    [],
  ],
  [
    "site.sql",
    { command: { argv: ["SELECT 1"], query: true, facts: [], variables: [], input: "none" } },
    "Any query",
    ["agent can run any query on shop, not only this one"],
    [],
  ],
])("says first what else a share for %s covers", async (op, more, title, says, saysNot) => {
  show(answers(), request(op, more));
  await open();
  const red = (await screen.findByRole("region", { name: title })).textContent;
  for (const words of says) expect(red).toContain(words);
  for (const words of saysNot) expect(red).not.toContain(words);
  expect(screen.getByRole("button", { name: "Share for 15 min" })).toBeTruthy();
});
const COMMAND = "Any command";
it.each([
  [
    "actions.configure",
    COMMAND,
    /agent can set up any command as an Action of shop, not only this one, until .*\.$/,
  ],
  [
    "exec.ssh",
    COMMAND,
    /agent can open a terminal and run any command on shop, not only this one, until .*\.$/,
  ],
  [
    "jobs.attach",
    "Any running Job",
    /agent can join any running Job on shop, not only this one, until .*, and type any command into an open terminal\.$/,
  ],
  [
    "github.dispatch",
    "Any workflow",
    /agent can start any workflow of shop, not only this one, until .*, on any branch and with any input\.$/,
  ],
  [
    "site.configure",
    "Any setting",
    /agent can change any setting of shop, not only this one, until .*: who may read, add and upload there, and with it what strangers can start\.$/,
  ],
])("says first how far a share for %s goes, and takes 15 minutes", async (op, title, says) => {
  // None of them comes with a command.
  show(answers(), request(op));
  await open();
  expect((await screen.findByRole("region", { name: title })).textContent).toMatch(says);
  expect(screen.getByRole("button", { name: "Share for 15 min" })).toBeTruthy();
});
it.each(["action.backup", "compose.restart"])(
  "says that %s counts for each later run of a repository",
  async (op) => {
    const command = { argv: ["x"], facts: [], variables: [], input: "none" };
    const more = op.startsWith("action.") ? { command } : {};
    show(answers(), request(op, { caller: "repo:acme/shop", ...more }));
    await open();
    await screen.findByText(/^That counts for each later run of any workflow/);
    expect(screen.queryByText(/^Any /)).toBeNull();
  },
);
it("says nothing about workflows for an agent", async () => {
  show(answers(), request("compose.restart"));
  await open();
  await screen.findByText(/as often as needed/);
  expect(document.body.textContent).not.toContain("workflow");
});
it("names the one Action that the share is for", async () => {
  const command = { argv: ["make", "backup"], facts: [], variables: [], input: "none" };
  show(answers(), request("action.backup", { command }));
  await open();
  await screen.findByText(/^agent can run the Action backup of shop until .*, as often as needed\.$/);
  expect(screen.queryByText(/^Any /)).toBeNull();
});
it("reads the offer again each time its page opens, because the map can have changed", async () => {
  const source = answers();
  show(source, request("compose.restart"));
  await screen.findByRole("button", { name: "Give access for a while…" });
  expect(source.offer).toHaveBeenCalledTimes(1);
  for (const revision of ["v2", "v3"]) {
    source.offer.mockResolvedValue({ revision, offer });
    await open();
    await waitFor(() => expect(source.share).toHaveBeenLastCalledWith(revision));
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
  }
  expect(source.offer).toHaveBeenCalledTimes(3);
});
/** The map changes after the page of the share is open: kitshn refuses the first offer, and makes a second one. */
async function changedMeanwhile(more: { effects?: string[]; scope?: object; again?: string } = {}) {
  const source = answers();
  const changed = new Refusal("Somebody changed access while you edited this. Review it again.", "changed");
  source.commit.mockImplementation(async ({ proposal: { revision } }) => {
    if (revision === "v1") throw changed;
    return "committed";
  });
  const done = show(source, request("compose.restart"));
  await open();
  await screen.findByRole("button", { name: "Share for 1 hour" });
  await waitFor(() => expect(source.review).toHaveBeenCalledTimes(1));
  source.offer.mockResolvedValue({
    revision: more.again ?? "v2",
    offer: { ...offer, expiresAt: offer.expiresAt + 1000, scope: { ...scope, ...more.scope } },
  });
  if (more.effects)
    source.review.mockImplementation(async (proposal) => ({
      proposal,
      reviewKey: "k2",
      effects: more.effects!,
    }));
  await press("Share for 1 hour");
  return { source, done, changed };
}
it("gives the same share with one press, also when the map changed since it was read", async () => {
  const { source, done } = await changedMeanwhile();
  await waitFor(() => expect(done).toHaveBeenCalledWith(expect.stringContaining("Shared until")));
  const [first, second] = source.commit.mock.calls.map(([review]) => review.proposal);
  expect(second).toEqual({ ...first, revision: "v2" });
  // One for the request, one for its page and one for the second try.
  expect(source.offer).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("alert")).toBeNull();
});
it.each([
  ["one effect more", { effects: ["agent gets control", "Sam can open shop"] }, ["New: Sam can open shop"]],
  [
    "another effect",
    { effects: ["agent gets view"] },
    ["New: agent gets view", "No longer: agent gets control"],
  ],
  ["other operations", { scope: { ops: ["x", "y"] } }, []],
])("shares nothing with that press when the share has %s, and shows it", async (_, more, lines) => {
  const { source, done } = await changedMeanwhile(more);
  expect((await screen.findByRole("alert")).textContent).toContain("Access changed, and nothing is shared");
  expect(source.commit).toHaveBeenCalledTimes(1);
  expect(done).not.toHaveBeenCalled();
  for (const line of lines) expect(screen.getByText(line)).toBeTruthy();
  // The new share is on screen now, so the next press gives it.
  expect(screen.getByRole("button", { name: "Share for 1 hour" }).matches(":disabled, :disabled *")).toBe(
    true,
  );
  await press("Share for 1 hour");
  await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect(source.commit).toHaveBeenCalledTimes(2);
});
it("tries once more for each press, and not without a newer offer", async () => {
  const { source, done, changed } = await changedMeanwhile({ again: "v1" });
  expect((await screen.findByRole("alert")).textContent).toBe(changed.message);
  expect(source.commit).toHaveBeenCalledTimes(1);
  source.offer.mockResolvedValue({ revision: "v3", offer });
  source.commit.mockRejectedValue(changed);
  await press("Share for 1 hour");
  await waitFor(() => expect(source.commit).toHaveBeenCalledTimes(3));
  expect((await screen.findByRole("alert")).textContent).toBe(changed.message);
  source.commit.mockRejectedValue(new Refusal("kitshn is paused.", "paused"));
  const before = source.offer.mock.calls.length;
  await press("Share for 1 hour");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("kitshn is paused."));
  expect(source.offer).toHaveBeenCalledTimes(before);
  expect(source.commit).toHaveBeenCalledTimes(4);
  expect(done).not.toHaveBeenCalled();
});
it("shares nothing after its page is gone", async () => {
  const source = answers();
  source.commit.mockRejectedValue(new Refusal("Somebody changed access.", "changed"));
  const page = render(<Page source={source} view={request("compose.restart")} done={vi.fn()} />);
  await open();
  const late = Promise.withResolvers<{ revision: string; offer: object }>();
  await waitFor(() => expect(source.review).toHaveBeenCalledTimes(1));
  source.offer.mockReturnValue(late.promise);
  await press("Share for 1 hour");
  await waitFor(() => expect(source.offer).toHaveBeenCalledTimes(3));
  // Somebody else denied the request.
  page.rerender(
    <Page source={source} view={request("compose.restart", { state: "denied" })} done={vi.fn()} />,
  );
  await act(async () => late.resolve({ revision: "v2", offer }));
  await waitFor(() => expect(source.review).toHaveBeenCalledTimes(2));
  await act(async () => {});
  expect(source.commit).toHaveBeenCalledTimes(1);
});
it("checks another time with a newer offer when the map changed", async () => {
  const source = answers();
  show(source, request("compose.restart"));
  await open();
  await waitFor(() => expect(source.review).toHaveBeenCalledTimes(1));
  source.review.mockRejectedValueOnce(new Refusal("Somebody changed access.", "changed"));
  source.offer.mockResolvedValue({ revision: "v2", offer });
  fireEvent.click(screen.getByRole("button", { name: "15 min" }));
  await press("Share for 15 min");
  await waitFor(() => expect(source.commit).toHaveBeenCalledTimes(1));
  expect(source.commit.mock.calls[0]![0].proposal.revision).toBe("v2");
});
it("opens with the last offer when there is no new one, and says what is wrong with it", async () => {
  const source = answers();
  source.review.mockRejectedValue(new Refusal("Somebody changed access while you edited this."));
  show(source, request("compose.restart"));
  await screen.findByRole("button", { name: "Give access for a while…" });
  source.offer.mockRejectedValue(new Error("offline"));
  await open();
  expect((await screen.findByRole("alert")).textContent).toContain("Somebody changed access");
  expect(source.share).toHaveBeenLastCalledWith("v1");
});
it("promises no time that the share of the caller does not have", async () => {
  const source = answers({ offered: { ...offer, expiresAt: Date.now() + HOUR / 6 } });
  show(source, request("compose.restart"));
  await open();
  await screen.findByRole("button", { name: /^Share until / });
  expect(screen.queryByRole("button", { name: "Share for 1 hour" })).toBeNull();
});

it.each([
  "cf-app.teardown",
  "service.stop",
  "service.logs",
  "cf-app.logs",
  "release.rollback",
  "deploy.recipe_read",
])("says no word of files for %s", async (op) => {
  show(answers(), request(op));
  await open();
  await screen.findByText(/You are not asked|Nobody is asked/);
  expect(document.body.textContent).not.toContain("any files");
});
it("does not say that a run asks nobody while dana still approves", async () => {
  const rows = [
    ...request("x").rows,
    { id: "b", kind: "approval", label: "dana", actions: [], answered: false },
  ];
  show(answers(), request("release.deploy", { caller: "repo:acme/shop", rows }));
  await open();
  await screen.findByText(/dana still approves each time/);
  expect(document.body.textContent).not.toContain("without asking");
});
