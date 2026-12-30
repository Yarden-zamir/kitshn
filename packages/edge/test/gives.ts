// The judge and the calls of the random tests about who gives what (`v3-gives-*.test.ts`). It reads the stored shares
// itself and calls no rule of kitshn.
import {
  atLeast,
  EVERYONE_MEMBER_ID,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  LEVELS,
  type Level,
  normalizeWireRequirements,
  opPatternCovers,
  PRIVATE_ROOM_ID,
  type WireRequirement,
} from "@kitshn/core";
import type { random } from "../../core/src/testkit.ts";
import * as store from "../src/v3/db/store.ts";

export const NOW = Date.now();
export const HOUR = 3_600_000;
/** What a random share lists. Some of them reach the changes below, so that a small share can be used for more. */
export const OPS = [
  "card.move",
  "card.*",
  "room.move",
  "room.*",
  "member.set",
  "member.*",
  "change.undo",
  "device.invite",
  "wire.set",
  "wire.*",
  "organize.*",
  "secrets.read",
  "*",
];

type Row = store.RecordedWire;
export interface State {
  readonly wires: readonly Row[];
  /** Everyone, and the groups that hold Everyone. */
  readonly everyone: ReadonlySet<string>;
  /** Each login by what it proves, so another address is another login. Its groups and its account, and Everyone. */
  readonly logins: ReadonlyMap<
    string,
    { readonly in: ReadonlySet<string>; readonly person: boolean; readonly view?: true }
  >;
  /** The Sites that `Anyone who signs in` can open. A share of that group does nothing anywhere else. */
  readonly sites: ReadonlySet<string>;
  /** The machine that runs a card. Whoever may run commands there reaches the card. */
  readonly machines: ReadonlyMap<string, string>;
  /** A card or Room, and all that it takes shares from. */
  readonly places: ReadonlyMap<string, readonly string[]>;
}

const ANYONE = "anyone who signs in";
export const isSite = (card: Pick<store.Card, "placeId" | "capabilities">) =>
  card.placeId === "place-edge" && card.capabilities["workload"]?.config["driver"] === "site";
/** What is stored now, read without the code that decides. */
export function read(sql: SqlStorage): State {
  const { rooms, cards, members, edges, recorded } = store.graphRows(store.graphRowsAt(sql, null));
  const parents = new Map(rooms.map((room) => [room.id, room.parentRoomId]));
  const above = (roomId: string): string[] => {
    const parent = parents.get(roomId) ?? (roomId === KITSHN_ROOM_ID ? null : KITSHN_ROOM_ID);
    return ["room:" + roomId, ...(parent === null ? [] : above(parent))];
  };
  const holders = (id: string): string[] => [
    id,
    ...[...edges].flatMap(([set, list]) => (list.some((edge) => edge.member_id === id) ? holders(set) : [])),
  ];
  const signedIn = KERNEL_SETS.signedIn.id as string;
  return {
    wires: recorded,
    sites: new Set(cards.filter(isSite).map(({ id }) => "card:" + id)),
    everyone: new Set(holders(EVERYONE_MEMBER_ID)),
    machines: new Map(
      cards.flatMap(({ id, placeId }) =>
        placeId === null || placeId === "place-edge" || placeId === id
          ? []
          : [["card:" + id, "card:" + placeId] as const],
      ),
    ),
    logins: new Map([
      // Somebody with a login and no Member.
      [ANYONE, { in: new Set([signedIn]), person: false }] as const,
      ...members.flatMap((row) =>
        row.kind === "leaf" && row.verifier !== "proxy_token"
          ? ([
              [
                `${row.verifier}:${row.externalId}`,
                {
                  in: new Set(holders(row.id)),
                  person: row.verifier === "person",
                  ...(row.verifier === "view" && { view: true as const }),
                },
              ],
            ] as const)
          : [],
      ),
    ]),
    places: new Map<string, readonly string[]>([
      ...rooms.map((room) => ["room:" + room.id, above(room.id)] as const),
      ...cards.map((card) => ["card:" + card.id, ["card:" + card.id, ...above(card.roomId)]] as const),
    ]),
  };
}

/** One thing that somebody can do with a share at one moment, and what still has to be there for it. */
interface Point {
  readonly level: Level;
  /** null: the whole level, and not only some operations. */
  readonly op: string | null;
  readonly at: number;
}
const needsOf = (wire: Row): readonly WireRequirement[] =>
  normalizeWireRequirements(
    wire.requirements
      ? { requirements: wire.requirements }
      : {
          asks: wire.asks as never,
          needsPasskey: wire.needsPasskey,
          ...(wire.self === false && { self: false }),
        },
  );
const covers = (wire: Row, { level, op, at }: Point) =>
  atLeast(wire.level, level) &&
  (wire.endsAt === null || at < wire.endsAt) &&
  (wire.ops === null || (op !== null && wire.ops.some((pattern) => opPatternCovers(pattern, op))));

function sharesOf(state: State, login: string, place: string): Row[] {
  const who = state.logins.get(login);
  const chain = state.places.get(place);
  if (!who || !chain) return [];
  const machine = state.places.get(state.machines.get(place) ?? "") ?? [];
  const commands = ({ level, ops }: Row) =>
    level === "control" &&
    (ops === null || ops.some((op) => /^(\*|exec\.(\*|run|ssh.*|forward)|events\.run|app\.run.*)$/.test(op)));
  // Whoever runs code on the machine reaches all of the card, and not only the operation of their share.
  const all = state.wires.flatMap((wire) => {
    const on = `${wire.targetKind}:${wire.targetId}`;
    if (wire.ops === null || chain.includes(on) || !machine.includes(on) || !commands(wire)) return [wire];
    return [{ ...wire, ops: ["*"] }];
  });
  return all.filter((wire) => {
    const on = `${wire.targetKind}:${wire.targetId}`;
    if (!chain.includes(on) && !(machine.includes(on) && commands(wire))) return false;
    if (wire.who === KERNEL_SETS.signedIn.id && !state.sites.has(place)) return false;
    // Only a person verifies, and Everyone is no person.
    const verifies = needsOf(wire).some((row) => row.kind === "verification");
    return (
      (who.in.has(wire.who) && (who.person || who.view || !verifies)) ||
      (!who.view && state.everyone.has(wire.who) && !verifies)
    );
  });
}
/** Whether what `mine` still waits for is no more than what `theirs` waits for. */
const noStricter = (
  mine: readonly WireRequirement[],
  theirs: readonly WireRequirement[],
  proved: boolean,
): boolean =>
  mine.every((row) =>
    row.kind === "verification"
      ? proved || theirs.some((each) => each.kind === "verification")
      : row.kind === "page"
        ? theirs.some((each) => each.kind === "page")
        : row.kind === "approval" &&
          theirs.some(
            (each) => each.kind === "approval" && each.memberId === row.memberId && (row.self || !each.self),
          ),
  );

/** What a login can do after a change that it could not do before, and that none of `givers` could do. */
export function given(
  before: State,
  after: State,
  givers: readonly { login: string; proved: boolean }[],
  back: boolean,
) {
  const found: string[] = [];
  const moments = [
    ...new Set([
      NOW,
      ...[...before.wires, ...after.wires].flatMap((wire) => (wire.endsAt ? [wire.endsAt - 1] : [])),
      Infinity,
    ]),
  ].filter((at) => at >= NOW);
  for (const [place, chain] of after.places) {
    // What is new was nobody's. What comes back was somebody's: then the Room counts in which it lands.
    const from = before.places.has(place)
      ? place
      : back
        ? chain.find((each) => before.places.has(each))
        : undefined;
    if (from === undefined) continue;
    for (const login of after.logins.keys())
      for (const wire of sharesOf(after, login, place)) {
        const rows = needsOf(wire);
        const had = sharesOf(before, login, from);
        if (had.some((each) => each.id === wire.id && JSON.stringify(each) === JSON.stringify(wire)))
          continue;
        for (const op of wire.ops ?? [null])
          for (const at of moments) {
            const point = { level: wire.level, op, at };
            if (!covers(wire, point)) continue;
            const could = (shares: readonly Row[], proved: boolean) =>
              shares.some((each) => covers(each, point) && noStricter(needsOf(each), rows, proved));
            if (could(had, false)) continue;
            if (givers.some((giver) => could(sharesOf(before, giver.login, from), giver.proved))) continue;
            found.push(
              `${login} on ${place}: ${wire.level} ${op ?? "all"} ${at === Infinity ? "for good" : at === NOW ? "now" : "later"} through ${wire.who}`,
            );
          }
      }
  }
  return found;
}

export type Rng = ReturnType<typeof random>;
export interface Turn {
  readonly rng: Rng;
  readonly sql: SqlStorage;
  readonly changes: readonly string[];
}
export const ids = (sql: SqlStorage, table: "rooms" | "cards" | "members", where = "1") =>
  sql
    .exec<{ id: string }>(`SELECT id FROM ${table} WHERE ${where} ORDER BY id`)
    .toArray()
    .map(({ id }) => id);
const topLevel = (sql: SqlStorage) =>
  ids(sql, "rooms", `parent_room_id IS NULL AND id NOT IN ('${KITSHN_ROOM_ID}','${PRIVATE_ROOM_ID}')`);
const someone = ({ rng, sql }: Turn) =>
  rng.pick(
    ids(
      sql,
      "members",
      "id NOT LIKE 'place:%' AND id<>'all:signed-in' AND ifnull(verifier,'')<>'proxy_token'",
    ),
  );
const target = ({ rng, sql }: Turn) =>
  rng.chance(0.5)
    ? { targetKind: "card", targetId: rng.pick(ids(sql, "cards")) }
    : { targetKind: "room", targetId: rng.pick(ids(sql, "rooms", `id<>'${PRIVATE_ROOM_ID}'`)) };
const access = (turn: Turn) => ({
  level: turn.rng.pick(LEVELS),
  ops: turn.rng.chance(0.5) ? null : [turn.rng.pick(OPS)],
  needsPasskey: turn.rng.chance(0.2),
  asks: turn.rng.chance(0.2) ? someone(turn) : null,
  endsAt: turn.rng.chance(0.5) ? null : NOW + HOUR * turn.rng.int(1, 5),
});
/** A Site opens to anyone who signs in. That group takes no other kind of share. */
export const opensSite = ({ rng, sql }: Pick<Turn, "rng" | "sql">) => {
  const sites = ids(sql, "cards").filter((id) => isSite(store.getCard(sql, id)!));
  return {
    targetKind: "card",
    targetId: rng.pick(sites),
    level: rng.pick(["view", "use"] as const),
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: rng.chance(0.5) ? null : NOW + HOUR * rng.int(1, 5),
  } as const;
};
const edited = (turn: Turn) =>
  turn.rng.pick(ids(turn.sql, "members", "id NOT LIKE '%:%' AND id<>'everyone' AND kind<>'identity'"));

/** Logins of one person, who then act as one: new, or with one login more or less. */
function accountOf({ rng, sql }: Turn) {
  const accounts = ids(sql, "members", "kind='identity'");
  const memberId = accounts.length > 0 && rng.chance(0.7) ? rng.pick(accounts) : null;
  const had = memberId === null ? [] : store.membersOf(sql, memberId);
  const free = ids(
    sql,
    "members",
    "kind='leaf' AND verifier IN ('person','token') AND id NOT IN (SELECT member_id FROM member_edges e JOIN members m ON m.id=e.set_id WHERE m.kind='identity')",
  );
  return {
    memberId,
    name: "Account",
    kind: "identity",
    leafIds: [...had.filter(() => rng.chance(0.8)), ...(free.length > 0 ? [rng.pick(free)] : [])],
  };
}

/** The input of each change of the map. A test asks for one for every operation that changes it. */
export const CALLS: Partial<Record<string, (turn: Turn) => object | null>> = {
  "card.move": ({ rng, sql }) => ({
    cardId: rng.pick(ids(sql, "cards")),
    toRoomId: rng.pick([...topLevel(sql), ...ids(sql, "rooms", "parent_room_id IS NOT NULL")]),
  }),
  "room.move": ({ rng, sql }) => ({
    roomId: rng.pick(ids(sql, "rooms", `id<>'${KITSHN_ROOM_ID}'`)),
    toParentRoomId: rng.pick(topLevel(sql)),
  }),
  "room.turn_into_room": ({ rng, sql }) => {
    const folders = ids(sql, "rooms", "parent_room_id IS NOT NULL");
    return folders.length === 0 ? null : { roomId: rng.pick(folders) };
  },
  "room.create": ({ rng, sql }) => ({
    name: "New",
    parentRoomId: rng.chance(0.5) ? null : rng.pick(topLevel(sql)),
  }),
  "room.delete": ({ rng, sql }) => ({ roomId: rng.pick(ids(sql, "rooms", `id<>'${KITSHN_ROOM_ID}'`)) }),
  "card.create": ({ rng, sql }) => ({
    name: "New",
    roomId: rng.pick(topLevel(sql)),
    placeId: null,
    capabilities: {},
  }),
  "card.set_place": ({ rng, sql }) => {
    const all = ids(sql, "cards").map((id) => store.getCard(sql, id)!);
    const isPlace = (card: store.Card) => card.capabilities["place"] !== undefined;
    return {
      cardId: rng.pick(all.filter((card) => !isPlace(card) && card.capabilities["workload"])).id,
      placeId: rng.pick(all.filter((card) => isPlace(card) && (card.id !== "place-edge" || rng.chance(0.3))))
        .id,
    };
  },
  "card.delete": ({ rng, sql }) => ({ cardId: rng.pick(ids(sql, "cards", "id<>'place-edge'")) }),
  "wire.set": (turn) => {
    if (turn.rng.chance(0.1)) return { wireId: null, who: KERNEL_SETS.signedIn.id, ...opensSite(turn) };
    const wires = turn.sql.exec<{ id: string }>("SELECT id FROM wires ORDER BY id").toArray();
    const old = turn.rng.chance(0.5) ? turn.rng.pick(wires).id : null;
    const wire = old && store.getWire(turn.sql, old);
    const { targetKind, targetId, who } =
      wire && turn.rng.chance(0.8) ? wire : { ...target(turn), who: someone(turn) };
    return { wireId: old, targetKind, targetId, who, ...access(turn) };
  },
  "wire.share": (turn) => ({
    ...target(turn),
    ...access(turn),
    who: [
      turn.rng.chance(0.7)
        ? { memberId: someone(turn) }
        : { create: { verifier: "person", externalId: `guest${turn.rng.int(1, 9)}@example.com` } },
    ],
  }),
  "wire.delete": ({ rng, sql }) => ({
    wireId: rng.pick(sql.exec<{ id: string }>("SELECT id FROM wires ORDER BY id").toArray()).id,
  }),
  "member.set": (turn) => {
    const { rng, sql } = turn;
    if (rng.chance(0.25))
      return {
        memberId: null,
        name: "New",
        kind: "leaf",
        verifier: "person",
        externalId: `new${rng.int(1, 99)}@example.com`,
      };
    if (rng.chance(0.2)) return accountOf(turn);
    const memberId = rng.chance(0.8) ? edited(turn) : null;
    const row = memberId === null ? null : store.getMember(sql, memberId)!;
    if (row?.kind === "leaf")
      return {
        memberId,
        name: "Renamed",
        kind: "leaf",
        verifier: row.verifier,
        ...(rng.chance(0.5) ? {} : { externalId: `moved${rng.int(1, 99)}@example.com` }),
      };
    const had =
      memberId === null
        ? []
        : sql
            .exec<{ id: string }>("SELECT member_id AS id FROM member_edges WHERE set_id=?", memberId)
            .toArray()
            .map(({ id }) => id);
    return {
      memberId,
      name: "Group",
      kind: "set",
      memberIds: [...new Set([...had.filter(() => rng.chance(0.8)), someone(turn)])],
    };
  },
  "member.delete": (turn) => ({ memberId: edited(turn) }),
  // The one who tries it trades the code at once.
  "device.invite": ({ rng, sql }) => {
    const homes = (kind: string) => ids(sql, "members", `kind='${kind}' AND id NOT LIKE '%:%'`);
    const [set, account] = [homes("set"), homes("identity")].map((all) =>
      all.length > 0 && rng.chance(0.7) ? rng.pick(all) : null,
    );
    return set || account
      ? { name: "Phone", ...(set && { memberSetId: set }), ...(account && { identityId: account }) }
      : null;
  },
  "organize.createRoomAndMove": (turn) => {
    const { rng, sql } = turn;
    const cardId = rng.pick(ids(sql, "cards"));
    return {
      requestId: crypto.randomUUID(),
      name: "Sorted",
      parentRoomId: rng.chance(0.5) ? null : rng.pick(topLevel(sql)),
      cards: rng.chance(0.8) ? [{ cardId, fromRoomId: store.getCard(sql, cardId)!.roomId }] : [],
      wires: rng.chance(0.5) ? [{ who: someone(turn), ...access(turn) }] : [],
      promoteWireIds: [],
    };
  },
  "change.undo": ({ rng, changes }) =>
    changes.length === 0 ? null : { changeId: rng.pick(changes.slice(-4)) },
};
/** These change the map, and never who may do what. */
export const NO_ACCESS: ReadonlySet<string> = new Set([
  "room.rename",
  "card.look",
  "card.look_end",
  "card.set_tags",
  "card.set_data",
  "card.stage_icon",
  "card.set_capability",
  "card.remove_capability",
  "place.set_ingress",
  "place.set_mesh",
  "place.set_local_network",
  "place.set_build_cache",
  "pause.set",
]);

export const loginRow = (sql: SqlStorage, id: string) => {
  const row = store.getMember(sql, id);
  return row?.kind === "leaf" ? row : null;
};

/** null: this map has nothing for it. */
export function inputOf(name: string, turn: Turn): object | null {
  try {
    return CALLS[name]!(turn);
  } catch (error) {
    if (String(error).includes("pick from an empty list")) return null;
    throw error;
  }
}

/** The steps of one map, so that a finding says how to get there. */
export class Steps {
  readonly #done: string[] = [];
  constructor(private readonly again: string) {}
  add(by: string, op: string, input: object, end: string) {
    this.#done.push(`${this.#done.length + 1}. ${by}: ${op} ${JSON.stringify(input)} → ${end}`);
  }
  finding(what: string, sql: SqlStorage) {
    const shares = sql
      .exec("SELECT * FROM wires ORDER BY id")
      .toArray()
      .map((row) => JSON.stringify(row));
    return [what, `Again: ${this.again}`, "Steps:", ...this.#done, "Shares now:", ...shares].join("\n  ");
  }
}
