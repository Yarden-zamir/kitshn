// kitshn after it came back from a copy, in the demo: `/?demo=1&returned=<state>` with one of `RETURN_STATES`.
import {
  KITSHN_ROOM_ID,
  buildGraph,
  effectiveAudience,
  hasFullControl,
  roomTarget,
  type CardId,
  type GraphInput,
  type Member,
  type MemberId,
  type ReturnedCopy,
  type ReturnedMember,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { DEMO_VIEWER } from "../ask/demo.ts";
import { leftToDo, type ReturnedSource } from "../panels/returned.ts";
import type { RoomsSnapshot } from "./source.ts";

const HOUR = 60 * 60_000;

/** `left` is `everything` after Resume. */
export const RETURN_STATES = ["nothing", "everything", "unchecked", "many", "left"] as const;
export type ReturnState = (typeof RETURN_STATES)[number];

const stateOf = (): ReturnState | null => {
  const asked = new URLSearchParams(window.location.search).get("returned");
  return RETURN_STATES.find((state) => state === asked) ?? null;
};

const leaf = (id: string, name: string, verifier: "person" | "token"): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name,
  verifier,
  externalId: verifier === "person" ? `${id}@example.com` : id,
});
const wire = (who: string, on: string, level: Wire["level"], asks: string | null = null): Wire => ({
  id: `w-back-${who}` as WireId,
  who: who as MemberId,
  targetKind: "room",
  targetId: on as Extract<Wire, { targetKind: "room" }>["targetId"],
  level,
  ops: null,
  needsPasskey: false,
  asks: asks as MemberId | null,
  endsAt: null,
});

const GUESTS =
  "Ada Ben Carla Deniz Emil Fatima Goran Hana Ivan Jules Kofi Lena Mira Noor Oskar Priya Quinn Rosa Stefan".split(
    " ",
  );

/** Who comes back with the copy, beside those of the demo map. */
function withMembers(graph: GraphInput, state: ReturnState): GraphInput {
  if (state === "nothing" || state === "left") return graph;
  const members = [leaf("alex", "Alex", "person"), leaf("build-agent", "build agent", "token")];
  const wires = [wire("alex", KITSHN_ROOM_ID, "control")];
  if (state === "many") {
    members.push(...GUESTS.map((name) => leaf(name.toLowerCase(), name, "person")));
    wires.push(
      wire("build-agent", KITSHN_ROOM_ID, "control"),
      ...GUESTS.map((name) => wire(name.toLowerCase(), "home-lab", "use")),
    );
  } else {
    members.push(
      leaf("night-agent", "night agent", "token"),
      leaf("release-agent", "release agent", "token"),
      {
        kind: "set",
        id: "helpers" as MemberId,
        name: "helpers",
        // A machine cannot go as a whole, so its removal ends the control of the group.
        memberIds: [
          "build-agent",
          "night-agent",
          ...(state === "unchecked" ? ["t3-studio"] : []),
        ] as MemberId[],
      },
    );
    wires.push(
      wire("helpers", KITSHN_ROOM_ID, "control"),
      wire("release-agent", KITSHN_ROOM_ID, "control", DEMO_VIEWER),
    );
  }
  return { ...graph, members: [...graph.members, ...members], wires: [...graph.wires, ...wires] };
}

const KINDS = { person: "person", repo: "repository", place: "machine", token: "agent" } as const;

function membersOf(graph: GraphInput, now: number): ReturnedMember[] {
  const { grants } = effectiveAudience(buildGraph(graph), roomTarget(KITSHN_ROOM_ID), now);
  const order = { yes: 0, asks: 1, no: 2 } as const;
  return graph.members
    .flatMap((member): ReturnedMember[] => {
      if (member.kind !== "leaf" || !(member.verifier in KINDS)) return [];
      const control = grants.filter((grant) => grant.leafId === member.id && hasFullControl(grant));
      return [
        {
          memberId: member.id,
          name: member.name,
          kind: member.id === "dana-phone" ? "token" : KINDS[member.verifier as keyof typeof KINDS],
          email: member.verifier === "person" ? member.externalId : null,
          machineId: member.verifier === "place" ? (member.externalId as CardId) : null,
          fullControl:
            control.length === 0 ? "no" : control.some((grant) => grant.asks === null) ? "yes" : "asks",
        },
      ];
    })
    .toSorted((a, b) => order[a.fullControl] - order[b.fullControl]);
}

export interface DemoReturn {
  /** What the return changes in the map of the demo. */
  readonly snapshot: Partial<RoomsSnapshot>;
  readonly source: ReturnedSource;
  /** What `/api/state` says after Resume. */
  readonly afterResume: () => RoomsSnapshot["returned"];
}

/** null: this demo did not come back from a copy. */
export function demoReturn(
  graph: GraphInput,
  wait: () => Promise<unknown>,
  snapshot: () => RoomsSnapshot,
  /** The list changed after Resume. */
  onChange: (returned: RoomsSnapshot["returned"]) => void,
  state: ReturnState | null = stateOf(),
): DemoReturn | null {
  if (state === null) return null;
  const now = Date.now();
  const full = state === "everything" || state === "left";
  const other = full || state === "unchecked";
  const id = (value: string) => value as CardId;
  const madeAt = new Date(now - 72 * HOUR).setHours(3, 0, 0, 0);
  let work: ReturnedCopy = {
    madeAt,
    returnedAt: now - 20 * 60_000,
    from: other
      ? { address: "old.example.com", sameAccount: false }
      : { address: window.location.host, sameAccount: true },
    checked: state !== "unchecked",
    before:
      state === "unchecked"
        ? null
        : `${new Date(now - HOUR).toISOString().replace(/[:.]/g, "-")}-return.json`,
    owners: [{ memberId: DEMO_VIEWER, email: "you@example.com", added: other }],
    members: [],
    machines: [
      { cardId: id("studio"), name: "studio", state: "connected", sshAgain: full },
      {
        cardId: id("pi"),
        name: "pi",
        state: state === "nothing" ? "connected" : "connect-again",
        sshAgain: false,
      },
      { cardId: id("attic"), name: "attic", state: full ? "connect-again" : "connected", sshAgain: full },
    ],
    webhooks: full
      ? [
          { cardId: id("riffle"), name: "riffle", action: "reindex", title: "Reindex" },
          { cardId: id("studio"), name: "studio", action: "sync", title: "Sync the photos" },
        ]
      : [],
    keySeen: state === "nothing",
    combinedApprovals: full ? "on" : "off",
    secrets: full ? [{ cardId: id("secrets"), name: "secrets", keys: ["MAIL_PASSWORD", "BACKUP_KEY"] }] : [],
    sites:
      state === "nothing"
        ? []
        : [
            { cardId: id("trek-site"), name: "trek-site" },
            { cardId: id("notes-page"), name: "notes.html" },
          ],
    addresses: {
      state: "closed",
      unknown: full ? ["shop.example.com", "beta.example.com"] : [],
    },
  };
  const returned = () => (leftToDo(work) > 0 ? "left" : undefined);
  return {
    snapshot: {
      graph: withMembers(graph, state),
      returned: state === "left" ? "left" : "waits",
      pauseMode: state === "left" ? "off" : "pause",
    },
    afterResume: returned,
    source: {
      prepare() {},
      async read() {
        await wait();
        const before = snapshot().returned === "waits";
        if (!before && leftToDo(work) === 0) return null;
        return {
          ...work,
          members: before ? membersOf(snapshot().graph, Date.now()) : [],
          addresses: { ...work.addresses, unknown: before ? work.addresses.unknown : [] },
        };
      },
      async webhookToken(cardId, action) {
        await wait();
        work = {
          ...work,
          webhooks: work.webhooks.filter((each) => each.cardId !== cardId || each.action !== action),
        };
        onChange(returned());
        return {
          url: `${window.location.origin}/join/hooks/actions/${cardId}/${action}`,
          token: "demo-only-not-a-real-token-0123456789abcdef",
        };
      },
    },
  };
}
