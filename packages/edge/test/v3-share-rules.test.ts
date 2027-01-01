// The rules of a share with conditions of its own, such as two approvers. Each way to make one has to pass all of them.
import {
  CHANGED_SINCE_READ,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  normalizeWireRequirements,
  parseWireRequirements,
  type WireRequirement,
} from "@kitshn/core";
import { describe, expect } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { addMemberEdge, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { accessToken } from "./access.ts";
import { type Fixture, TWO, approval, kimVerifies, plainScenario, scenario } from "./two-approvals.ts";

const SIGNED = { kind: "signed-check", predicate: "passed", subject: "app", parameters: {} } as const;
const PROVIDER = {
  id: "ci",
  issuer: "https://ci.example.com",
  predicate: "passed",
  subject: "app",
  maxLifetimeMs: 600_000,
  algorithm: "EdDSA",
  publicKey: { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" },
} as const;
const VERIFY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
const ID = "3f0c0a4e-9a53-4c4c-8f67-2f6f2c1f0a11";
/** `id`: null for a new share. */
interface Give {
  readonly id?: string | null;
  readonly who?: string;
  readonly targetKind?: "card" | "room";
  readonly targetId?: string;
  readonly level?: string;
  readonly requirements?: readonly WireRequirement[];
  readonly endsAt?: number | null;
  /** Takes the share `id` away. */
  readonly remove?: true;
}
type Said = { readonly said: "made" | "asked" | "refused"; readonly why?: string; readonly askId?: string };
interface Way {
  /** What the person reads first, and how they send exactly that. */
  readonly review: (f: Fixture, by: string, give: Give) => Promise<{ readonly send: () => Promise<Said> }>;
  /** What each refusal is called here. */
  readonly why: (reason: string) => unknown;
  /** Whether they read what the share does, and send exactly that. */
  readonly reads: boolean;
}

const filled = ({ id = null, requirements = TWO, ...more }: Give) => ({
  id: id ?? crypto.randomUUID(),
  who: "kim",
  targetKind: "card",
  targetId: "app",
  level: "view",
  ops: null,
  endsAt: null,
  ...more,
  requirements: parseWireRequirements(requirements),
});
type Refusal = { readonly error?: { readonly reason?: string; readonly message: string } };
const refusedBy = ({ error }: Refusal): Said => ({ said: "refused", why: error?.reason ?? error!.message });

/** What an ordinary call says for each reason. */
const SAID: Readonly<Record<string, string>> = {
  "more-than-you-hold": "You can't give more access than you have.",
  "owners-only": "Only an owner of this kitshn can change this.",
  "no-issuer": 'No trusted issuer can answer the check "passed".',
  "cannot-hold": "it holds no Wire, approves none",
  "not-for-sign-in": "with no passkey and no approver",
  "share-gone": "No wire",
  "last-owner": "Nobody would keep full control of this kitshn.",
  "last-plain-owner": "Nobody would keep full control of this kitshn without asking somebody else.",
  "already-shared": "This share already exists. Edit that one to change when it ends.",
  "not-a-person": "Only a person can verify, and bot is not one person.",
  "nobody-can-approve": "Not enough different people can approve. This share needs jo and solo.",
  "member-gone": "Somebody in this share is no longer in this kitshn.",
  "target-gone": "No card nothing",
  "end-passed": "The end of this share is in the past.",
  "recipient-not-visible": "You can't share with somebody whom you can't see here.",
  "approver-not-visible": "This share must keep an approver whom you can't see.",
  "cannot-approve": "approve",
  "needs-control": "needs control on",
};

const WAYS: Readonly<Record<string, Way>> = {
  "with a review of its own": {
    reads: true,
    // The review has reasons of its own for what it checks itself. The rest is what the call says.
    why: (reason) => expect.toSatisfy((why: string) => why === reason || why.includes(SAID[reason]!)),
    async review(f, by, give) {
      const { viewer, revision } = await f.identity<Record<string, string>>(by, "sharing/snapshot", {});
      const proposal = {
        viewer,
        revision,
        requestId: crypto.randomUUID(),
        wires: [give.remove ? { id: give.id, delete: true } : filled(give)],
      };
      const review = await f.identity<Refusal & object>(by, "sharing/review", proposal);
      const send = async (): Promise<Said> => {
        if (review.error) return refusedBy(review);
        const done = await f.confirm(by, review);
        if (done.state === "committed") return { said: "made" };
        if (done.state === "pending") return { said: "asked", askId: done.parent };
        const why = done.error!.message;
        return { said: "refused", why: why === CHANGED_SINCE_READ ? "changed" : why };
      };
      return { send };
    },
  },
  "by a call": {
    reads: false,
    why: (reason) => expect.stringContaining(SAID[reason]!),
    async review(f, by, { remove, ...give }) {
      const { id, ...input } = filled(give);
      const call = remove
        ? { name: "wire.delete", input: { wireId: give.id } }
        : { name: "wire.set", input: { ...input, wireId: give.id === undefined ? null : id } };
      const send = async (): Promise<Said> => {
        const answer = await f.own(by, call.name, call.input);
        if (answer.ok) return { said: "made" };
        return answer.askId
          ? { said: "asked", askId: answer.askId }
          : { said: "refused", why: answer.error!.message };
      };
      return { send };
    },
  },
};

const person = (id: string, more: object = {}) =>
  ({
    kind: "leaf",
    id,
    verifier: "person",
    externalId: `${id}@example.com`,
    body: { name: id },
    ...more,
  }) as const;
const made = (f: Fixture, who = "kim") =>
  f.sql.exec("SELECT id FROM wires WHERE who=? AND target_id='app'", who).toArray().length;

for (const [way, { review, why, reads }] of Object.entries(WAYS)) {
  const give = async (f: Fixture, by: string, what: Give) => (await review(f, by, what)).send();
  const refuses = async (f: Fixture, by: string, what: Give, reason: string) => {
    const before = f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"];
    expect(await give(f, by, what)).toEqual({ said: "refused", why: why(reason) });
    expect(f.sql.exec("SELECT count(*) AS n FROM wires").one()["n"]).toBe(before);
  };

  describe(`a share with conditions, ${way}: who may give what`, () => {
    /** Kim may do everything in the garden, each time that owner and jo approve. */
    const kimAsksTwo = (f: Fixture) =>
      f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);

    scenario("somebody who holds all of it makes it at once", async (f) => {
      expect(await give(f, "owner", {})).toEqual({ said: "made" });
      expect(made(f)).toBe(1);
    });
    scenario("a share in place of an old one needs the right over both places", async (f) => {
      f.grant("garden", "jo", { id: "jo-app", targetKind: "card", targetId: "app" });
      f.sql.exec("DELETE FROM wires WHERE id='jo'");
      // They see both.
      f.grant(KITSHN_ROOM_ID, "jo", { ops: ["state.read"] });
      const old = { needsPasskey: false, asks: null, ops: null, endsAt: null, level: "view" } as const;
      putWire(f.sql, { ...old, id: ID, who: "kim", targetKind: "card", targetId: "site" });
      expect(await give(f, "jo", { id: ID })).toEqual({ said: "refused", why: why("needs-control") });
      expect(f.sql.exec("SELECT target_id FROM wires WHERE id=?", ID).one()["target_id"]).toBe("site");
    });
    scenario("nobody makes a share that they have easier than their own conditions", async (f) => {
      kimAsksTwo(f);
      f.shareAll([
        { id: ID, targetKind: "card", targetId: "app", level: "view", who: "kim", requirements: TWO },
      ]);
      for (const requirements of [[], [approval("owner")]])
        await refuses(f, "kim", { id: ID, requirements }, "more-than-you-hold");
      const same = [...TWO, { kind: "verification", methods: ["access-passkey"], maxAgeMs: null }] as const;
      expect((await give(f, "kim", { id: ID, requirements: same })).said).toBe("asked");
    });
    // Both have to answer, whoever approves the new one later.
    plainScenario(
      "somebody proposes a share that is easier than their own, and those who hold it decide",
      async (f) => {
        kimAsksTwo(f);
        f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
        const { said, askId } = await give(f, "kim", { requirements: [approval("owner")] });
        expect(said).toBe("asked");
        expect(await f.approve("jo", askId)).toEqual({ accepted: true });
        expect(made(f)).toBe(0);
        expect(await f.approve("owner", askId)).toEqual({ accepted: true });
        await f.settle();
        expect(made(f)).toBe(1);
        // One that is there gets no easier that way.
        const id = f.sql.exec("SELECT id FROM wires WHERE target_id='app'").one()["id"] as string;
        await refuses(f, "kim", { id, requirements: [] }, "more-than-you-hold");
      },
    );
    for (const [who, conditions, said] of [
      ["one person", [approval("jo")], "asked"],
      ["several people", [approval("jo"), approval("bot")], "refused"],
    ] as const)
      scenario(`an owner decides in the place of ${who} who holds too little for it: ${said}`, async (f) => {
        f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: conditions }]);
        f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
        f.sql.exec("UPDATE wires SET ops='[\"wire.*\"]' WHERE who='jo'");
        f.changed();
        const answer = await give(f, "kim", { level: "control", requirements: [] });
        expect(answer.said).toBe(said);
        if (said === "refused") return;
        // Whoever asks does not learn who the owners are.
        expect((await f.view("kim", answer.askId!))!.rows).toMatchObject([{ label: "an owner" }]);
        expect(await f.approve("owner", answer.askId)).toEqual({ accepted: true });
        await f.settle();
        expect(made(f)).toBe(1);
      });
    scenario("whoever holds all of it makes a share easier, and harder again", async (f) => {
      f.shareAll([
        { id: ID, targetKind: "card", targetId: "app", level: "view", who: "kim", requirements: TWO },
      ]);
      for (const requirements of [[approval("jo")], TWO, []]) {
        expect(await give(f, "owner", { id: ID, requirements })).toEqual({ said: "made" });
        const wire = identitySnapshot(f.sql).wires.find(({ id }) => id === ID)!;
        expect(normalizeWireRequirements(wire)).toEqual(parseWireRequirements(requirements));
      }
    });
    scenario("an owner stays, also by the ordinary rules", async (f) => {
      const own = {
        id: "admin",
        who: "owner",
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        level: "control",
      } as const;
      await refuses(f, "owner", { ...own, requirements: [approval("jo"), approval("kim")] }, "last-owner");
    });
    scenario("the same share is there only once", async (f) => {
      expect(await give(f, "owner", {})).toEqual({ said: "made" });
      await refuses(f, "owner", {}, "already-shared");
    });
    scenario("an owner stays whom the ordinary rules know, for a Pause", async (f) => {
      // A device proves the owner each time. Only combined approvals can check that.
      const device = crypto.randomUUID();
      await f.identity("owner", "inbox", {});
      f.sql.exec(
        "INSERT INTO verification_keys SELECT DISTINCT ?,member,authority,'native','{}',0,0 FROM auth_sessions WHERE member='owner'",
        device,
      );
      const own = {
        id: "admin",
        who: "owner",
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        level: "control",
      } as const;
      const each = { kind: "verification", methods: ["trusted-device"], maxAgeMs: 0 } as const;
      await refuses(f, "owner", { ...own, requirements: [each] }, "last-plain-owner");
    });
    scenario("only an owner asks for a signed check", async (f) => {
      f.trust([PROVIDER]);
      const requirements = [{ ...SIGNED, issuers: ["ci"] }];
      await refuses(f, "jo", { who: "jo", requirements }, "owners-only");
      expect(await give(f, "owner", { who: "jo", requirements })).toEqual({ said: "made" });
    });
    scenario("a signed check names an issuer that kitshn trusts", (f) =>
      refuses(f, "owner", { requirements: [{ ...SIGNED, issuers: ["ci"] }] }, "no-issuer"),
    );
  });

  describe(`a share with conditions, ${way}: whom it names`, () => {
    scenario("a set that machines report about themselves holds no share", async (f) => {
      addMemberEdge(f.sql, "place:docker", "kim");
      await refuses(f, "owner", { who: "place:docker" }, "cannot-hold");
    });
    scenario("whoever only signed in takes no conditions", (f) =>
      refuses(f, "owner", { who: KERNEL_SETS.signedIn.id, targetId: "site" }, "not-for-sign-in"),
    );
    const SOLO = approval("solo");
    for (const [what, by, give, reason] of [
      ["an agent verifies nothing", "owner", { who: "bot", requirements: [VERIFY] }, "not-a-person"],
      [
        "an app approves nothing",
        "owner",
        { requirements: [approval("jo"), approval("app1")] },
        "cannot-approve",
      ],
      [
        "one person gives no two approvals",
        "owner",
        { requirements: [approval("jo"), SOLO] },
        "nobody-can-approve",
      ],
      ["a Member that is gone", "owner", { who: "nobody" }, "member-gone"],
      ["a card that is gone", "owner", { targetId: "nothing" }, "target-gone"],
      ["an end that passed", "owner", { endsAt: 1 }, "end-passed"],
      ["somebody whom they do not see", "jo", { who: "hidden" }, "recipient-not-visible"],
      [
        "an approver whom they do not see",
        "jo",
        { who: "jo", requirements: [approval("hidden"), approval("jo")] },
        "approver-not-visible",
      ],
    ] as const)
      scenario(`nobody gives it with this fault: ${what}`, async (f) => {
        putMember(f.sql, person("hidden"));
        putMember(f.sql, {
          kind: "leaf",
          id: "app1",
          verifier: "oauth",
          externalId: "app1",
          body: { name: "app1" },
        });
        putMember(f.sql, { kind: "set", id: "solo", body: { name: "solo" } });
        addMemberEdge(f.sql, "solo", "jo");
        await refuses(f, by, give, reason);
      });
    scenario(
      "whoever shares only with a yes asks for a longer end, because they cannot edit the share",
      async (f) => {
        const hour = 3_600_000;
        const soon = {
          targetKind: "card",
          targetId: "app",
          who: "kim",
          level: "use",
          endsAt: Date.now() + hour,
        };
        f.shareAll([
          { id: "kims", targetId: "garden", who: "kim", requirements: [approval("owner")] },
          { ...soon, id: ID, requirements: [] },
        ]);
        const longer = { who: "kim", level: "use", endsAt: Date.now() + 24 * hour, requirements: [] };
        expect(await give(f, "kim", longer)).toMatchObject({ said: "asked" });
        // Jo may share here alone, so the other end belongs to the share that is there.
        await refuses(f, "jo", longer, "already-shared");
        expect(await give(f, "jo", { ...longer, id: ID })).toEqual({ said: "made" });
      },
    );
    scenario("somebody who does not see all shares gives it to a group that they see", async (f) => {
      putMember(f.sql, person("hidden"));
      for (const id of ["family", "secret"]) {
        putMember(f.sql, { kind: "set", id, body: { name: id } });
        addMemberEdge(f.sql, id, "hidden");
      }
      f.shareAll([{ id: "familys", targetId: "garden", who: "family", requirements: [] }]);
      const requirements = [approval("family")];
      expect(await give(f, "jo", { who: "family", requirements })).toEqual({ said: "made" });
      expect(made(f, "family")).toBe(1);
      await refuses(f, "jo", { who: "secret" }, "recipient-not-visible");
      await refuses(f, "jo", { who: "jo", requirements: [approval("secret")] }, "approver-not-visible");
      if (!reads) return;
      // Nobody else in the group is named, and the reader hears that there are people whom they do not see.
      const { viewer, revision } = await f.identity<Record<string, string>>("jo", "sharing/snapshot", {});
      const wires = [filled({ who: "family", level: "use", requirements: [] })];
      const proposal = { viewer, revision, requestId: crypto.randomUUID(), wires };
      const { effects } = await f.identity<{ effects: string[] }>("jo", "sharing/review", proposal);
      expect(effects.join(" ")).toContain("You do not see who is in family. All of them get it.");
      expect(effects.join(" ")).not.toContain("hidden");
    });
    scenario("a group that they see by its name alone counts by its name alone", async (f) => {
      const groups = { kims: ["kim"], both: ["kim", "hidden"], bots: ["bot"], none: [] };
      putMember(f.sql, person("hidden"));
      for (const [id, inside] of Object.entries(groups)) {
        putMember(f.sql, { kind: "set", id, body: { name: id } });
        for (const each of inside) addMemberEdge(f.sql, id, each);
      }
      f.shareAll(
        [...Object.keys(groups), "kim"].map((who) => ({
          id: `sees-${who}`,
          targetId: "garden",
          who,
          level: "view",
          requirements: [],
        })),
      );
      const told = async (group: string) => {
        const said: unknown[] = [];
        for (const what of [
          { who: "jo", requirements: [approval(group), approval("kim")] },
          { who: group, requirements: [approval("kim")] },
          {
            who: group,
            requirements: [{ kind: "verification", methods: ["trusted-device"], maxAgeMs: null }],
          },
        ] as const) {
          const review = await WAYS[way]!.review(f, "jo", { ...what, targetId: "app" });
          const { said: answer, why } = await review.send();
          said.push([answer, why?.replaceAll(group, "it")]);
        }
        return said;
      };
      const first = await told("kims");
      for (const group of ["both", "bots", "none"]) expect(await told(group), group).toEqual(first);
    });
    scenario("a guest approves nothing, and neither does whoever only signed in", async (f) => {
      putMember(f.sql, person("eli", { body: { name: "eli", guest: true } }));
      f.shareAll([{ id: "elis", targetId: "garden", who: "eli", requirements: [] }]);
      for (const id of ["eli", KERNEL_SETS.signedIn.id])
        expect(await give(f, "owner", { requirements: [approval("owner"), approval(id)] })).toMatchObject({
          said: "refused",
          why: expect.stringMatching(/approve/),
        });
    });
  });

  describe(`a share with conditions, ${way}: between the review and the write`, () => {
    scenario("a share that the person cannot see answers as one that is not there", async (f) => {
      const hidden = { targetKind: "card", targetId: "box", who: "owner", level: "view" } as const;
      putWire(f.sql, { ...hidden, id: ID, ops: null, endsAt: null, asks: null, needsPasskey: false });
      const answers = [];
      for (const _ of ["there", "gone"]) {
        answers.push(await give(f, "jo", { id: ID, remove: true }));
        f.sql.exec("DELETE FROM wires WHERE id=?", ID);
      }
      expect(answers[0]).toEqual({ said: "refused", why: why("share-gone") });
      expect(answers[1]).toEqual(answers[0]);
      // A change of it tells no more.
      const change = async (id: string) => give(f, "jo", { id });
      putWire(f.sql, { ...hidden, id: ID, ops: null, endsAt: null, asks: null, needsPasskey: false });
      const said = await change(ID);
      f.sql.exec("DELETE FROM wires WHERE id=?", ID);
      expect(said.said).toBe("refused");
      if (!reads) expect(await change(ID)).toEqual(said);
    });
    if (reads)
      scenario("a change of what they read ends it, and nothing is written", async (f) => {
        putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } });
        addMemberEdge(f.sql, "team", "kim");
        const { send } = await review(f, "owner", { who: "team" });
        addMemberEdge(f.sql, "team", "bot");
        expect(await send()).toEqual({ said: "refused", why: why("changed") });
        expect(made(f, "team")).toBe(0);
      });
    // The review of its own names people as whoever asks sees them.
    plainScenario(
      "a change of what it does ends a request that waits, whoever approved already",
      async (f) => {
        f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
        f.shareAll([
          { id: ID, targetKind: "card", targetId: "app", level: "view", who: "kim", requirements: TWO },
        ]);
        const { send } = await review(f, "kim", { id: ID, level: "use" });
        const { askId } = await send();
        expect(await f.approve("jo", askId)).toEqual({ accepted: true });
        // The share that it changes is another one now.
        f.shareAll([
          {
            id: ID,
            targetKind: "card",
            targetId: "app",
            level: "view",
            who: "kim",
            requirements: [...TWO, approval("kim")],
          },
        ]);
        const row = (await f.view("owner", askId!))?.rows.find(({ actions }) => actions.includes("approve"));
        expect(row).toBeUndefined();
        const later = await send();
        expect(later.said).not.toBe("made");
        // The approval of the old one does not count for what a new request asks.
        expect(later.askId).not.toBe(askId);
        expect(f.sql.exec("SELECT level FROM wires WHERE id=?", ID).one()["level"]).toBe("view");
      },
    );
  });
}

describe("a share with conditions of its own, by a call", () => {
  const input = (more: object = {}) => ({
    wireId: null,
    who: "kim",
    targetKind: "card",
    targetId: "app",
    level: "use",
    ops: null,
    endsAt: null,
    requirements: parseWireRequirements(TWO),
    ...more,
  });
  /** Kim may do everything in the garden, each time that owner and jo approve. */
  const kimAsksTwo = (f: Fixture, requirements: readonly WireRequirement[] = TWO) =>
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements }]);
  const bothSay = async (f: Fixture, askId: string | undefined) => {
    for (const who of ["jo", "owner"]) expect(await f.approve(who, askId)).toEqual({ accepted: true });
    await f.settle();
  };
  const onApp = (f: Fixture) =>
    identitySnapshot(f.sql)
      .wires.filter(({ targetId }) => targetId === "app")
      .map((wire) => ({ who: wire.who, conditions: normalizeWireRequirements(wire) }));

  scenario("the last approval makes it, whether or not its caller is still there", async (f) => {
    kimAsksTwo(f);
    const { askId } = await f.own("kim", "wire.set", input());
    expect(onApp(f)).toEqual([]);
    await bothSay(f, askId);
    expect(onApp(f)).toEqual([{ who: "kim", conditions: parseWireRequirements(TWO) }]);
    // Undo takes it away, as each other share.
    const { data } = await f.op("owner", "change.undo", {
      changeId: String(f.sql.exec<{ id: number }>("SELECT max(id) AS id FROM changes").one().id),
    });
    expect(data).toBeDefined();
    expect(onApp(f)).toEqual([]);
  });

  scenario("nobody is asked for a share that nobody could have", async (f) => {
    kimAsksTwo(f);
    putMember(f.sql, person("hidden"));
    for (const more of [
      { requirements: parseWireRequirements([approval("jo"), approval("hidden")]) },
      { who: "hidden" },
    ]) {
      const answer = await f.own("kim", "wire.set", input(more));
      expect(answer).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(answer.askId).toBeUndefined();
    }
  });

  scenario("a change of a hidden share tells nothing to somebody who needs approvals", async (f) => {
    kimAsksTwo(f);
    const hidden = { targetKind: "card", targetId: "box", who: "owner", level: "view" } as const;
    putWire(f.sql, { ...hidden, id: ID, ops: null, endsAt: null, asks: null, needsPasskey: false });
    const change = () => f.own("kim", "wire.set", input({ wireId: ID }));
    const there = await change();
    f.sql.exec("DELETE FROM wires WHERE id=?", ID);
    expect(there.ok).toBe(false);
    expect(await change()).toEqual(there);
  });

  scenario("an agent asks the same people, and gives as much as they hold", async (f) => {
    const own = { who: "bot", requirements: parseWireRequirements(TWO) };
    const { askId } = await f.op("bot", "wire.set", input(own));
    await bothSay(f, askId);
    expect(onApp(f)).toEqual([{ who: "bot", conditions: own.requirements }]);
    // One of them holds less than the share gives, so nobody is asked.
    f.sql.exec("UPDATE wires SET level='view' WHERE id='jo'");
    f.changed();
    const refused = await f.op("bot", "wire.set", input({ ...own, level: "control" }));
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.askId).toBeUndefined();
  });

  /** A passkey for each action, where a login with a passkey counts for ten minutes. */
  const EACH = { kind: "verification", methods: ["access-passkey", "trusted-device"], maxAgeMs: 0 } as const;
  scenario("a login with a passkey does not stand for a passkey each time", async (f) => {
    kimAsksTwo(f, [EACH]);
    const give = (requirements: readonly WireRequirement[]) =>
      f.onPage("kim", null, "/op/wire.set", input({ requirements }), { passkey: true });
    for (const easier of [[], [VERIFY], [EACH]]) {
      expect(await give(easier)).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(onApp(f)).toEqual([]);
    }
  });

  scenario("a login with a passkey stands for a passkey of the last ten minutes", async (f) => {
    kimAsksTwo(f, [VERIFY]);
    const send = (passkey: boolean) =>
      f.onPage("kim", null, "/op/wire.set", input({ requirements: [VERIFY] }), { passkey });
    expect((await send(false)).ok).toBe(false);
    expect(onApp(f)).toEqual([]);
    expect(await send(true)).toMatchObject({ ok: true });
    expect(onApp(f)).toEqual([{ who: "kim", conditions: [VERIFY] }]);
  });

  scenario("a share that is there never gets easier than the conditions of whoever changes it", async (f) => {
    kimAsksTwo(f, [...TWO, EACH]);
    const theirs = { id: ID, targetKind: "card", targetId: "app", who: "kim", level: "view" };
    f.shareAll([{ ...theirs, requirements: [...TWO, EACH] }]);
    const before = onApp(f);
    for (const easier of [TWO, [approval("jo"), EACH], [...TWO, VERIFY], []]) {
      const answer = await f.own("kim", "wire.set", input({ wireId: ID, requirements: easier }));
      expect(answer).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining(SAID["more-than-you-hold"]!) },
      });
    }
    expect(onApp(f)).toEqual(before);
  });

  scenario("what somebody holds only with a passkey, they pass on only with one", async (f) => {
    // Two people let kim share, and another share gives kim more than view, each time with a passkey.
    f.shareAll([
      { id: "shares", targetId: "garden", who: "kim", ops: ["wire.*"], requirements: TWO },
      { id: "views", targetId: "garden", who: "kim", level: "view", requirements: TWO },
      { id: "uses", targetId: "garden", who: "kim", level: "use", requirements: [VERIFY] },
      { id: ID, targetKind: "card", targetId: "app", who: "kim", level: "view", requirements: TWO },
    ]);
    const change = (requirements: readonly WireRequirement[]) =>
      f.own("kim", "wire.set", input({ wireId: ID, requirements: parseWireRequirements(requirements) }));
    const kinds = async (askId: string | undefined) =>
      (await f.view("kim", askId!))!.rows.map(({ kind }) => kind).toSorted();
    // It asks for that passkey first, and only then the two people.
    expect(await kinds((await change(TWO)).askId)).toEqual(["verification"]);
    expect(await kinds((await change([...TWO, VERIFY])).askId)).toEqual(["approval", "approval"]);
  });

  describe("somebody who may share freely, and holds the rest under conditions", () => {
    const hold = (f: Fixture, who: string, conditions: readonly WireRequirement[]) =>
      f.shareAll([
        { id: "shares", targetId: "garden", who, ops: ["wire.*"], requirements: [] },
        { id: "holds", targetId: "garden", who, requirements: conditions },
        { id: ID, targetKind: "card", targetId: "app", who, level: "view", requirements: conditions },
      ]);
    const PLAIN = normalizeWireRequirements({ asks: null, needsPasskey: true });
    for (const [what, who, conditions, easier] of [
      ["drops no passkey", "kim", [VERIFY], []],
      ["drops no passkey with the plain fields", "kim", PLAIN, null],
      ["drops no approver", "bot", TWO, []],
      ["drops none of two approvers", "bot", TWO, [approval("jo")]],
    ] as const)
      scenario(what, async (f) => {
        hold(f, who, conditions);
        const before = onApp(f);
        const { requirements: _, ...plain } = input({ asks: null, needsPasskey: false });
        const more = { wireId: ID, who, level: "control" };
        const sent = easier === null ? { ...plain, ...more } : input({ ...more, requirements: easier });
        for (const answer of [await f.op(who, "wire.set", sent), await f.own(who, "wire.set", sent)])
          expect(answer.ok, JSON.stringify(answer)).toBe(false);
        expect(onApp(f)).toEqual(before);
      });
    scenario("keeps all of them, and asks nobody", async (f) => {
      hold(f, "bot", TWO);
      const answer = await f.op("bot", "wire.set", input({ wireId: ID, who: "bot", level: "control" }));
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      expect(onApp(f)).toEqual([{ who: "bot", conditions: parseWireRequirements(TWO) }]);
    });
    scenario("drops no passkey through a second share that asks for one", async (f) => {
      f.shareAll([
        { id: "shares", targetId: "garden", who: "kim", ops: ["wire.*"], requirements: TWO },
        { id: "too", targetId: "garden", who: "kim", ops: ["wire.*"], requirements: [...TWO, VERIFY] },
        { id: "uses", targetId: "garden", who: "kim", level: "use", requirements: [VERIFY] },
        { id: ID, targetKind: "card", targetId: "app", who: "kim", level: "view", requirements: TWO },
      ]);
      const { askId } = await f.own("kim", "wire.set", input({ wireId: ID }));
      expect((await f.view("kim", askId!))!.rows.map(({ kind }) => kind)).toEqual(["verification"]);
    });
  });

  plainScenario(
    "a request says that a share needs less, also where the same people approve it",
    async (f) => {
      const LESS = "What this share allows later needs less than the share that asks you now.";
      const says = async (requirements: readonly WireRequirement[]) => {
        const { askId } = await f.own("kim", "wire.set", input({ requirements }));
        return (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text);
      };
      kimAsksTwo(f, [...TWO, VERIFY]);
      expect(await says(TWO)).toContain(LESS);
      expect(await says([...TWO, VERIFY])).not.toContain(LESS);
      f.shareAll([
        {
          id: "kims",
          targetId: "garden",
          who: "kim",
          requirements: TWO.map((row) => ({ ...row, self: false })),
        },
      ]);
      expect(await says(TWO)).toContain(LESS);
    },
  );

  scenario("the review says who decides on a share that its sender only proposes", async (f) => {
    kimAsksTwo(f);
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    const says = async (requirements: readonly WireRequirement[]) => {
      const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
      const proposal = {
        viewer,
        revision,
        requestId: crypto.randomUUID(),
        wires: [filled({ requirements })],
      };
      return (await f.identity<{ effects: string[] }>("kim", "sharing/review", proposal)).effects[0];
    };
    expect(await says([approval("jo")])).toBe(
      "You do not hold all of this yourself, or you hold it only under more conditions. So you propose it, and jo and owner decide.",
    );
    expect(await says(TWO)).not.toContain("propose");
  });

  scenario("the review does not say who the owners are", async (f) => {
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: [approval("jo")] }]);
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    f.sql.exec("UPDATE wires SET ops='[\"wire.*\"]' WHERE who='jo'");
    f.changed();
    const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
    const { effects } = await f.identity<{ effects: string[] }>("kim", "sharing/review", {
      viewer,
      revision,
      requestId: crypto.randomUUID(),
      wires: [filled({ level: "control", requirements: [] })],
    });
    expect(effects[0]).toMatch(/So you propose it, and an owner decides\.$/);
    expect(effects.join(" ")).toContain("Required approval · an owner");
  });

  scenario("a group that grew after the person read the review ends the call", async (f) => {
    putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } });
    addMemberEdge(f.sql, "team", "kim");
    const { viewer, revision } = await f.identity<Record<string, string>>("owner", "sharing/snapshot", {});
    const wire = filled({ who: "team" });
    const proposal = { viewer, revision, requestId: crypto.randomUUID(), wires: [wire] };
    const read = await f.identity<{ proposal: object; reviewKey: string }>(
      "owner",
      "sharing/review",
      proposal,
    );
    const { id: _, ...share } = wire;
    const review = { reviewKey: read.reviewKey };
    const send = () =>
      f.own("owner", "wire.set", {
        input: { ...share, wireId: null },
        reviewedWire: { viewerId: "owner", expectedWire: null, review },
      });
    addMemberEdge(f.sql, "team", "bot");
    expect(await send()).toMatchObject({ ok: false, error: { message: CHANGED_SINCE_READ } });
    expect(made(f, "team")).toBe(0);
    // Something else on the map is no reason to read it again.
    f.sql.exec("DELETE FROM member_edges WHERE set_id='team' AND member_id='bot'");
    f.sql.exec("UPDATE cards SET notes='other' WHERE id='box'");
    expect(await send()).toMatchObject({ ok: true });
    expect(made(f, "team")).toBe(1);
  });

  scenario("asks and needsPasskey stand beside no requirements", async (f) => {
    for (const both of [{ asks: null }, { needsPasskey: false }, { asks: "jo", needsPasskey: true }])
      expect(await f.own("owner", "wire.set", input(both))).toMatchObject({ error: { code: "invalid" } });
    expect(onApp(f)).toEqual([]);
  });

  scenario("a change with asks alone drops no other condition unseen", async (f) => {
    f.shareAll([
      { id: ID, targetKind: "card", targetId: "app", who: "kim", level: "view", requirements: TWO },
    ]);
    const { requirements: _, ...plain } = input({ wireId: ID, asks: "jo", needsPasskey: false });
    const { error } = await f.own("owner", "wire.set", plain);
    expect(error?.message).toContain("Send all of them in requirements");
    expect(onApp(f)).toEqual([{ who: "kim", conditions: parseWireRequirements(TWO) }]);
  });

  plainScenario("an easier share asks everybody, and says plainly whom the new one asks", async (f) => {
    kimAsksTwo(f);
    const requirements = [approval("jo"), VERIFY];
    const { askId } = await f.own("kim", "wire.set", input({ requirements }));
    for (const who of ["jo", "owner"]) {
      const { decision, rows } = (await f.view(who, askId!))!;
      expect(rows.filter(({ kind }) => kind === "approval")).toHaveLength(2);
      expect(decision!.headline).toBe("kim gets use on app, without an end.");
      expect(decision!.lines[1]!.text).toMatch(/^kim needs a yes of jo.* and a passkey .* for it\.$/);
      const says = decision!.lines.filter(({ kind }) => kind === "decides").map(({ text }) => text);
      expect(says).toContain(
        "Not everybody who approves this now approves what this share allows later. It is easier than the one that asks you.",
      );
    }
  });
});

for (const limited of [
  { name: "only for some operations", share: () => ({ ops: ["wire.*"] }) },
  { name: "for a while", share: () => ({ endsAt: Date.now() + 3_600_000 }) },
])
  scenario(`an owner is asked beside a share ${limited.name}`, async (f) => {
    f.shareAll([
      { id: "mine", targetId: "garden", who: "kim", requirements: [VERIFY], ...limited.share() },
      // Beside it, an owner decides.
      {
        id: "asks",
        targetId: KITSHN_ROOM_ID,
        who: "kim",
        ops: ["wire.set"],
        requirements: [approval("owner")],
      },
    ]);
    const { id: _, ...share } = filled({ level: "control", requirements: [] });
    const { askId } = await f.own("kim", "wire.set", { ...share, wireId: null });
    const rows = (await f.view("kim", askId!))!.rows.map(({ kind, label }) => [kind, label]);
    expect(rows).toEqual([["approval", "owner"]]);
    expect(made(f)).toBe(0);
    expect(await f.approve("owner", askId)).toEqual({ accepted: true });
    await f.settle();
    expect(made(f)).toBe(1);
  });

describe("the review says whom the call then asks", () => {
  const free: readonly WireRequirement[] = [];
  const asksOf = async (f: Fixture, give: Give) => {
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    f.changed();
    const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
    const wire = filled(give);
    const proposal = { viewer, revision, requestId: crypto.randomUUID(), wires: [wire] };
    const read = await f.identity<{ effects?: string[]; error?: object }>("kim", "sharing/review", proposal);
    const { id: _, ...input } = wire;
    const answer = await f.own("kim", "wire.set", { ...input, wireId: null });
    const asked = answer.askId && (await f.view("kim", answer.askId))!.rows;
    return {
      review: read.effects
        ? read.effects.flatMap((each) => (each.startsWith("Required ") ? [each.slice(9)] : []))
        : "refused",
      call: asked ? asked.map(({ kind, label }) => `${kind} · ${label}`) : "refused",
      askId: answer.askId,
    };
  };
  scenario("nobody, where no share of theirs leads to an approval", async (f) => {
    const nobody = [approval("jo"), approval("bot")];
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: nobody }]);
    f.sql.exec("DELETE FROM wires WHERE who IN ('jo','bot')");
    expect(await asksOf(f, { level: "control", requirements: free })).toMatchObject({
      review: "refused",
      call: "refused",
    });
  });
  scenario("one owner, where another share would also need a passkey", async (f) => {
    f.shareAll([
      { id: "a", targetId: "garden", who: "kim", requirements: [approval("jo"), VERIFY] },
      { id: "b", targetId: "garden", who: "kim", requirements: [approval("owner")] },
    ]);
    const { review: said, call } = await asksOf(f, { requirements: [approval("jo"), VERIFY] });
    expect(call).toEqual(["approval · owner"]);
    expect(said).toEqual(call);
  });
  scenario("an owner in the place of an approver reads that the share is easier", async (f) => {
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: [approval("jo")] }]);
    f.sql.exec("UPDATE wires SET ops='[\"wire.*\"]' WHERE who='jo'");
    const { review: said, call, askId } = await asksOf(f, { level: "control", requirements: free });
    expect([said, call]).toEqual([["approval · an owner"], ["approval · an owner"]]);
    const lines = (await f.view("owner", askId!))!.decision!.lines;
    expect(lines.map(({ kind, text }) => [kind, text])).toContainEqual([
      "decides",
      "What this share allows later needs less than the share of whoever asks for it.",
    ]);
  });
});
scenario(
  "the review and the call ask the owner also beside a free share that holds too little",
  async (f) => {
    f.shareAll([
      { id: "asks", targetId: "garden", who: "kim", requirements: [approval("owner")] },
      { id: "free", targetId: "garden", who: "kim", ops: ["wire.set"], requirements: [] },
    ]);
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    f.changed();
    const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
    const wire = filled({ level: "control", requirements: [approval("jo")] });
    const proposal = { viewer, revision, requestId: crypto.randomUUID(), wires: [wire] };
    const review = await f.identity<{ effects: string[] }>("kim", "sharing/review", proposal);
    expect(review.effects.join("\n")).toContain("owner decides");
    const { id: _, ...input } = wire;
    const asked = await f.own("kim", "wire.set", { ...input, wireId: null });
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    expect((await f.view("owner", asked.askId!))?.state).toBe("pending");
  },
);

describe("a change of a share under an approval and a passkey", () => {
  const JO_AND_PASSKEY = [approval("jo"), VERIFY];
  /** Kim holds the garden with both conditions, and so is the share on the app. */
  const ready = (f: Fixture) => {
    const old = { ...filled({ id: ID, requirements: JO_AND_PASSKEY }), level: "use" };
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: JO_AND_PASSKEY }, old]);
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    f.changed();
  };
  const input = (more: object) => {
    const { id, ...share } = { ...filled({ id: ID, requirements: [approval("jo")] }), ...more };
    return { ...share, wireId: id };
  };
  const reviewOf = async (f: Fixture, more: object) => {
    const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
    const { wireId: id, ...share } = input(more);
    const proposal = { viewer, revision, requestId: crypto.randomUUID(), wires: [{ ...share, id }] };
    return f.identity<{ effects?: string[]; error?: { message: string } }>("kim", "sharing/review", proposal);
  };
  const sends = async (f: Fixture, path: string, more: object) => {
    const page = await f.browser("kim");
    const token = await accessToken("step", { email: "kim@example.com" });
    const headers = {
      "content-type": "application/json",
      ...(path.includes("passkey") && { "cf-access-jwt-assertion": token }),
    };
    const response = await page(path, { method: "POST", body: JSON.stringify(input(more)), headers });
    return response.json<{ ok: boolean; askId?: string; error?: { code: string; message: string } }>();
  };
  scenario("asks for the passkey, then for the approval, and is there", async (f) => {
    ready(f);
    const { effects } = await reviewOf(f, {});
    expect(effects!.filter((each) => each.startsWith("Required ")).sort()).toEqual([
      "Required approval · jo",
      "Required verification · Passkey login at Cloudflare · 10 minutes",
    ]);
    expect(await sends(f, "/op/wire.set", {})).toMatchObject({ ok: false, error: { code: "passkey" } });
    const { askId } = await sends(f, "/op/passkey/wire.set", {});
    expect(askId).toBeDefined();
    await f.approve("jo", askId);
    await kimVerifies(f, askId!);
    await f.settle();
    expect(f.sql.exec("SELECT level, asks, needs_passkey FROM wires WHERE id=?", ID).one()).toEqual({
      level: "view",
      asks: "jo",
      needs_passkey: 0,
    });
  });
  scenario("names one passkey where the share takes an older one too", async (f) => {
    const older = { ...VERIFY, maxAgeMs: 24 * 3_600_000 };
    const both = parseWireRequirements([approval("jo"), older]);
    const old = { ...filled({ id: ID, requirements: both }), level: "use" };
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: both }, old]);
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    f.changed();
    const { effects } = await reviewOf(f, {});
    expect(effects!.filter((each) => each.startsWith("Required ")).sort()).toEqual([
      "Required approval · jo",
      "Required verification · Passkey login at Cloudflare · 10 minutes",
    ]);
  });
  scenario("is refused before the passkey where they hold too little with it too", async (f) => {
    ready(f);
    // Kim passes on no more than view, whatever they prove.
    f.sql.exec("DELETE FROM wires WHERE id='kims'");
    f.shareAll([
      { id: "gives", targetId: "garden", who: "kim", ops: ["wire.set"], requirements: JO_AND_PASSKEY },
    ]);
    f.changed();
    const refusal = SAID["more-than-you-hold"]!;
    expect((await reviewOf(f, { level: "control" })).error?.message).toContain(refusal);
    expect(await sends(f, "/op/wire.set", { level: "control" })).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining(refusal) },
    });
  });
});

describe("while kitshn is paused", () => {
  const review = async (f: Fixture, change: (snapshot: Record<string, string>) => object) => {
    const read = await f.identity<Record<string, string>>("owner", "sharing/snapshot", {});
    const { viewer, revision } = read;
    const proposal = { viewer, revision, requestId: crypto.randomUUID(), ...change(read) };
    return f.identity<Refusal & { effects?: string[] }>("owner", "sharing/review", proposal);
  };
  for (const mode of ["pause", "lockdown"])
    scenario(`somebody reads a removal and takes the share away, in a ${mode}`, async (f) => {
      f.shareAll([{ id: ID, who: "kim", targetKind: "card", targetId: "app", requirements: [] }]);
      putMeta(f.sql, "pause_mode", mode);
      f.changed();
      const list = await f.own("owner", "state.access", { _passive: true, cardId: "app" });
      expect(list).toMatchObject({ data: { canInvite: false, canRemove: true } });
      const read = await review(f, () => ({ wires: [{ id: ID, delete: true }] }));
      expect(read.effects![0]).toContain("loses this share");
      expect(await f.confirm("owner", read)).toMatchObject({ state: "committed" });
      expect(f.sql.exec("SELECT id FROM wires WHERE id=?", ID).toArray()).toEqual([]);
    });
  scenario("nobody gives or changes a share, or the settings for verification", async (f) => {
    f.shareAll([{ id: ID, who: "kim", targetKind: "card", targetId: "app", requirements: [] }]);
    f.pause(true);
    f.changed();
    const paused = { error: { reason: "paused" } };
    expect(await review(f, () => ({ wires: [filled({ who: "jo" })] }))).toMatchObject(paused);
    expect(await review(f, () => ({ wires: [filled({ id: ID, level: "use" })] }))).toMatchObject(paused);
    const trust = { defaultAgeMs: 60_000, providers: [] };
    expect(await review(f, () => ({ trust }))).toMatchObject(paused);
  });
});
