// @vitest-environment node
import {
  EVERYONE_MEMBER_ID,
  buildGraph,
  isGuest,
  type Graph,
  type GraphInput,
  type MemberId,
  type SetMember,
  type WireId,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { canApprove, canAssignMember, memberReach } from "./model.ts";
import { demoGraph } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import type { TierDiff } from "./impact.ts";
import type { RoomsSnapshot } from "./source.ts";
import {
  filterMembers,
  groupEditImpact,
  memberAccessView,
  memberDeleteImpact,
  memberGroupsOf,
  memberSummaries,
  signInCandidates,
} from "./who-model.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const M = (id: string) => id as MemberId;
const snapshotOf = (graph: GraphInput): RoomsSnapshot => ({
  graph,
  pauseMode: "off",
  viewer: M("you"),
  admin: true,
  layout: EMPTY_LAYOUT,
  recipeNeeds: {},
  cardHealth: {},
  cardAlerts: {},
  siteReleases: {},
});
const demo = (input = demoGraph(NOW)) => {
  return { input, graph: buildGraph(input), snapshot: snapshotOf(input) };
};
const setOf = (id: string) => {
  const member = demo().graph.members.get(M(id));
  if (member?.kind !== "set") throw new Error(`no set ${id}`);
  return member as SetMember;
};
/** `gain use sam`: the chips of the diffs below the top Room. */
const chips = (diffs: readonly { readonly diff: TierDiff }[]) =>
  diffs.flatMap(({ diff }) =>
    (["control", "use", "view"] as const).flatMap((level) =>
      diff.tiers[level]
        .filter((chip) => !chip.top && chip.tone !== "same")
        .map((chip) => `${chip.tone} ${level} ${chip.member.name}`),
    ),
  );

describe("memberSummaries", () => {
  it("marks only the permanent owners of K-105, never a scoped Wire on the top Room", () => {
    const { graph } = demo();
    const rows = new Map(memberSummaries(graph, [], NOW).map((row) => [row.member.id, row]));
    // `you` holds a passkey control Wire on kitshn, which still counts; `ops-bot` holds `ops: ["*"]`.
    expect(rows.get(M("you"))?.owner).toBe(true);
    expect(rows.get(M("ops-bot"))?.owner).toBe(false);
    expect(rows.get(M("ops-bot"))?.reach).toBe("global");
    expect(rows.get(M("you"))?.passkey).toBe(true);
    expect(rows.get(M("family"))?.sub).toBe("dana, sam");
    expect(rows.get(EVERYONE_MEMBER_ID)?.kind).toBe("everyone");
  });

  const names = (graph: Graph, query: string) =>
    filterMembers(memberSummaries(graph, [], NOW), query).map(({ member, holds }) => [member.name, holds]);

  it("finds a Member by what its row shows, and by nothing that it hides", () => {
    const { graph } = demo();
    expect(names(graph, "example/riffle")).toEqual([
      ["example/riffle", null],
      // The row of this group names it too.
      ["Repos", null],
    ]);
    expect(names(graph, "  SAM  ")[0]).toEqual(["sam", null]);
    expect(names(graph, "guest").length).toBe([...graph.members.values()].filter(isGuest).length);
    // dana reaches the Room Media, and the row does not say so.
    expect(names(graph, "media")).toEqual([]);
  });

  it("puts the name first, then a group by whom it holds, and never joins words of two places", () => {
    const leaf = (id: string, name: string) =>
      ({ id: M(id), kind: "leaf", verifier: "place", externalId: `x-${id}`, name }) as const;
    const input = demoGraph(NOW);
    const { graph } = demo({
      ...input,
      members: [
        ...input.members,
        leaf("a", "ChatGPT · client t3b"),
        leaf("b", "Desktop"),
        leaf("c", "Phone"),
        leaf("d", "Client of T3"),
        leaf("e", "T3"),
        leaf("f", "Client"),
        { id: M("g"), kind: "set", name: "T3 clients", memberIds: [M("b"), M("c")] },
        { id: M("h"), kind: "set", name: "Apart", memberIds: [M("b"), M("c"), M("e"), M("f")] },
        { id: M("i"), kind: "set", name: "Both", memberIds: [M("b"), M("c"), M("d")] },
      ],
    });
    expect(names(graph, "t3 client")).toEqual([
      ["T3 clients", null],
      ["ChatGPT · client t3b", null],
      ["Client of T3", null],
      ["Both", "Client of T3"],
    ]);
  });
});

describe("memberAccessView", () => {
  it("groups direct and inherited Wires by top-level Room and keeps the top Room apart", () => {
    const { graph } = demo();
    const sam = memberAccessView(graph, M("sam"), NOW);
    const games = sam.rooms.find((room) => room.room.id === "games");
    expect(games?.level).toBe("control");
    expect(games?.wires.map((each) => [each.wire.id, each.via?.name ?? null])).toEqual([
      ["w-games-family", "family"],
    ]);
    expect(games?.cards.map((each) => each.card.id)).toEqual(["minecraft"]);
    expect(sam.global).toEqual([]);

    const bot = memberAccessView(graph, M("ops-bot"), NOW);
    expect(bot.global.map((each) => each.wire.id)).toEqual(["w-top-bot"]);
    expect(bot.rooms).toEqual([]);

    const everyone = memberAccessView(graph, EVERYONE_MEMBER_ID, NOW);
    expect(everyone.rooms.flatMap((room) => room.cards.flatMap((card) => card.wires))[0]?.bypass).toBe(true);
  });
});

describe("memberGroupsOf", () => {
  it("lists the direct sets and the sets that hold them", () => {
    const { input } = demo();
    const nested = buildGraph({
      ...input,
      members: [
        ...input.members,
        { kind: "set", id: M("household"), name: "household", memberIds: [M("family")] },
      ],
    });
    const groups = memberGroupsOf(nested, M("dana"));
    expect(groups.direct.map((set) => set.name)).toEqual(["family", "People"]);
    expect(groups.indirect.map(({ set, via }) => `${set.name} via ${via.name}`)).toEqual([
      "household via family",
    ]);
  });
});

describe("accounts", () => {
  /** The demo plus a Wire of the account Dana on the Room games, and an account Sam that holds sam. */
  const withAccounts = () => {
    const { input } = demo();
    const more: GraphInput = {
      ...input,
      members: [
        ...input.members,
        { kind: "identity", id: M("sam-account"), name: "Sam", leafIds: [M("sam")] },
      ],
      wires: [
        ...input.wires,
        {
          id: "w-media-account" as never,
          targetKind: "room",
          targetId: "games" as never,
          who: M("dana-account"),
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    };
    return { input: more, graph: buildGraph(more) };
  };

  it("files an account under Accounts, finds it by its sign-ins, and names it on each sign-in", () => {
    const { graph } = withAccounts();
    const rows = memberSummaries(graph, [], NOW);
    const account = rows.find((row) => row.member.id === "dana-account");
    expect([account?.kind, account?.sub]).toEqual(["identity", "dana, Dana's Pixel"]);
    expect(filterMembers(rows, "pixel").map((row) => row.member.id)).toContain("dana-account");
    expect(memberGroupsOf(graph, M("dana-phone")).account?.id).toBe("dana-account");
    expect(memberGroupsOf(graph, M("sam")).account?.id).toBe("sam-account");
  });

  it("gives each sign-in the Wires of its account, through the account", () => {
    const { graph } = withAccounts();
    const games = memberAccessView(graph, M("dana-phone"), NOW).rooms.find(
      (room) => room.room.id === "games",
    );
    expect(games?.wires.map(({ wire, via }) => `${wire.id} via ${via?.name}`)).toEqual([
      "w-media-account via Dana",
    ]);
  });

  it("offers every leaf but everyone as a sign-in, and marks the leaves of another account", () => {
    const { graph } = withAccounts();
    const candidates = signInCandidates(graph, M("dana-account"));
    expect(candidates.some(({ leaf }) => leaf.id === EVERYONE_MEMBER_ID || leaf.kind !== "leaf")).toBe(false);
    const byId = new Map(candidates.map(({ leaf, takenBy }) => [leaf.id, takenBy?.id ?? null]));
    expect([byId.get(M("dana")), byId.get(M("sam")), byId.get(M("you"))]).toEqual([
      null,
      "sam-account",
      null,
    ]);
  });

  it("previews a sign-in edit as member.set of the account, with what a new sign-in gains", () => {
    const { input, graph } = withAccounts();
    const account = graph.members.get(M("dana-account"));
    if (account?.kind !== "identity") throw new Error("no account");
    const impact = groupEditImpact(graph, snapshotOf(input), account, [...account.leafIds, M("you")], NOW);
    expect(impact.calls).toEqual([
      {
        name: "member.set",
        input: {
          memberId: "dana-account",
          kind: "identity",
          add: ["you"],
        },
      },
    ]);
    expect(impact.refusal).toBeNull();
    // Taking a leaf of another account is refused locally, as the kernel refuses it.
    const taken = groupEditImpact(graph, snapshotOf(input), account, [...account.leafIds, M("sam")], NOW);
    expect(taken.refusal).not.toBeNull();
  });
});

describe("groupEditImpact", () => {
  it("shows what a new member gains on every Room that a Wire of the set reaches", () => {
    const { graph, snapshot } = demo();
    const family = setOf("family");
    const impact = groupEditImpact(graph, snapshot, family, [...family.memberIds, M("you")], NOW);
    expect(impact.refusal).toBeNull();
    // `you` holds control on Games behind an Ask of dana; family adds a use that runs at once.
    expect(chips(impact.diffs)).toContain("gain use you");
  });

  it("refuses to take the last owner out of the set that owns the top Room (K-105)", () => {
    const { input } = demo();
    const owned: GraphInput = {
      ...input,
      wires: input.wires.map((wire) => (wire.id === "w-owner" ? { ...wire, who: M("owners") } : wire)),
    };
    const graph = buildGraph(owned);
    const owners = graph.members.get(M("owners"));
    if (owners?.kind !== "set") throw new Error("no owners");
    const impact = groupEditImpact(graph, snapshotOf(owned), owners, [], NOW);
    expect(impact.refusal).toContain("K-105");
  });

  it("follows nested sets to the targets of the sets that hold the edited set", () => {
    const { input } = demo();
    const nested: GraphInput = {
      ...input,
      members: [...input.members, { kind: "set" as const, id: M("crew"), name: "crew", memberIds: [] }].map(
        (member) =>
          member.id === "family" && member.kind === "set"
            ? { ...member, memberIds: [...member.memberIds, M("crew")] }
            : member,
      ),
    };
    const graph = buildGraph(nested);
    const crew = graph.members.get(M("crew"));
    if (crew?.kind !== "set") throw new Error("no crew");
    const impact = groupEditImpact(graph, snapshotOf(nested), crew, [M("claude-laptop")], NOW);
    expect(chips(impact.diffs)).toContain("gain use claude-laptop");
  });
});

describe("memberDeleteImpact", () => {
  it("blocks the delete of an approver and of the last owner, and keeps everyone", () => {
    const { graph, snapshot } = demo();
    const member = (id: string) => {
      const found = graph.members.get(M(id));
      if (!found) throw new Error(`no ${id}`);
      return found;
    };
    // dana approves `w-games-you`.
    expect(memberDeleteImpact(graph, snapshot, member("dana"), NOW).block).toMatchObject({
      kind: "approves",
    });
    // `you` approves `w-home-claude`; with that Wire gone, `you` is still the last owner of kitshn.
    expect(memberDeleteImpact(graph, snapshot, member("you"), NOW).block?.kind).toBe("approves");
    const { input } = demo();
    const free: GraphInput = { ...input, wires: input.wires.filter((wire) => wire.asks !== M("you")) };
    const freeGraph = buildGraph(free);
    const you = memberDeleteImpact(freeGraph, snapshotOf(free), member("you"), NOW);
    expect(you.block).toBeNull();
    expect(you.refusal).toContain("K-105");
    expect(memberDeleteImpact(graph, snapshot, member(EVERYONE_MEMBER_ID), NOW).block?.kind).toBe("everyone");
  });

  it("blocks the delete of the last leaf of a set that approves a Wire", () => {
    const { input } = demo();
    const approvers: GraphInput = {
      ...input,
      members: [
        ...input.members,
        { kind: "set" as const, id: M("judges"), name: "judges", memberIds: [M("sam")] },
      ],
      wires: input.wires.map((wire) => (wire.id === "w-home-family" ? { ...wire, asks: M("judges") } : wire)),
    };
    const graph = buildGraph(approvers);
    const sam = graph.members.get(M("sam"));
    if (!sam) throw new Error("no sam");
    expect(memberDeleteImpact(graph, snapshotOf(approvers), sam, NOW).block).toMatchObject({
      kind: "orphans",
      wires: [expect.objectContaining({ id: "w-home-family" })],
    });
  });

  it("previews what each Room loses", () => {
    const { graph, snapshot } = demo();
    const sam = graph.members.get(M("sam"));
    if (!sam) throw new Error("no sam");
    const impact = memberDeleteImpact(graph, snapshot, sam, NOW);
    expect(impact.block).toBeNull();
    // sam loses its own Wire on minecraft and the use that family gives it on Games.
    expect(chips(impact.diffs)).toEqual(expect.arrayContaining(["lose control sam", "lose use sam"]));
  });
});

it("counts what Everyone gets in the reach of a connected app, and keeps it out of accounts and approvals", () => {
  const input = demoGraph(NOW);
  const id = M("connected-app");
  const graph = buildGraph({
    ...input,
    members: [
      ...input.members,
      { kind: "leaf", id, name: "Calendar", verifier: "oauth", externalId: "oauth:fixture" },
    ],
  });
  const everyone = memberReach(graph, EVERYONE_MEMBER_ID, NOW).cards;
  expect(everyone.size).toBeGreaterThan(0);
  expect(memberReach(graph, id, NOW).cards).toEqual(everyone);
  expect(memberSummaries(graph, [], NOW).find((r) => r.member.id === id)).toMatchObject({ kind: "oauth" });
  const target = input.cards.find((card) => !everyone.has(card.id))!;
  const scoped = buildGraph({
    ...input,
    members: [...graph.members.values()],
    wires: [
      ...input.wires,
      {
        id: "app-read" as WireId,
        who: id,
        targetKind: "card",
        targetId: target.id,
        ops: ["card.read"],
        level: "view",
        asks: null,
        needsPasskey: false,
        endsAt: NOW + 1,
      },
    ],
  });
  expect(memberReach(scoped, id, NOW).cards.has(target.id)).toBe(true);
  expect(memberReach(scoped, id, NOW + 1).cards.has(target.id)).toBe(false);
  expect(canAssignMember(graph.members.get(id)!)).toBe(true);
  expect(canApprove(graph.members.get(id)!)).toBe(false);
  expect(signInCandidates(graph, null).some(({ leaf }) => leaf.id === id)).toBe(false);
});
