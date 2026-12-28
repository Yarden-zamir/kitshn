import { describe, expect, it } from "vitest";
import { said } from "./ask-inputs.ts";
import { KERNEL_SETS } from "./auto-sets.ts";
import { EVERYONE_MEMBER_ID, buildGraph, type Graph, type GraphInput, type Level } from "./client.ts";
import {
  HIDDEN_RUN,
  limitsSaid,
  machineNames,
  opensDoors,
  openUploads,
  recipeStartSaid,
  startSaid,
  strangersStart,
  unlimitedSaid,
  type MachineName,
  type StartChange,
  type UploadHandler,
} from "./stranger-starts.ts";

const NOW = 1_000;
const SIGNED_IN = KERNEL_SETS.signedIn.id;
type Wires = readonly (readonly [who: string, level: Level, more?: object])[];
/** The Site `trip` in the Folder `files` of the Room `work`, and a Site on a machine. */
function map(uploads: object | undefined, wires: Wires = []): Graph {
  const site = (id: string, placeId: string | null) => ({
    id,
    name: id,
    roomId: "files",
    placeId,
    links: [],
    capabilities: {
      workload: { version: 1, config: { driver: "site" }, grantedBy: null },
      data: { version: 1, config: { uploads }, grantedBy: null },
    },
  });
  const box = { ...site("box", null), capabilities: { place: { version: 1, config: {}, grantedBy: null } } };
  return buildGraph({
    rooms: [
      { id: "work", parentRoomId: null, name: "Work" },
      { id: "files", parentRoomId: "work", name: "Files" },
    ],
    cards: [box, site("trip", null), site("local", "box")],
    members: [
      { id: EVERYONE_MEMBER_ID, name: "Everyone", kind: "leaf", verifier: "everyone", externalId: "" },
      { id: SIGNED_IN, name: "Anyone who signs in", kind: "set", memberIds: [] },
      { id: "dana", name: "Dana", kind: "leaf", verifier: "person", externalId: "dana@example.com" },
      { id: "all", name: "All", kind: "set", memberIds: [EVERYONE_MEMBER_ID, "dana"] },
    ],
    wires: wires.map(([who, level, more], at) => ({
      id: `w${at}`,
      targetKind: "card",
      targetId: "trip",
      who,
      level,
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
      ...more,
    })),
  } as unknown as GraphInput);
}
const ON = { enabled: true };
const reach = (graph: Graph, change?: StartChange) => Object.fromEntries(openUploads(graph, NOW, change));
const grant = (who: string, level: Level = "use", on: object = {}): StartChange => ({
  grant: { targetKind: "card", targetId: "trip", who: [who], level, ...on },
});

describe("who of the strangers can upload to a Site", () => {
  it.each([
    ["a Wire to Anyone who signs in", ON, [[SIGNED_IN, "use"]], { trip: "signed-in" }],
    ["a Wire to Everyone", ON, [[EVERYONE_MEMBER_ID, "use"]], { trip: "everyone" }],
    ["a group with Everyone", ON, [["all", "use"]], { trip: "everyone" }],
    [
      "both",
      ON,
      [
        [SIGNED_IN, "use"],
        [EVERYONE_MEMBER_ID, "use"],
      ],
      { trip: "everyone" },
    ],
    [
      "a Room",
      ON,
      [[EVERYONE_MEMBER_ID, "use", { targetKind: "room", targetId: "work" }]],
      { trip: "everyone", local: "everyone" },
    ],
    [
      "view",
      ON,
      [
        [SIGNED_IN, "view"],
        [EVERYONE_MEMBER_ID, "view"],
      ],
      {},
    ],
    ["single operations", ON, [[EVERYONE_MEMBER_ID, "use", { ops: ["site.uploaded"] }]], {}],
    ["an approver", ON, [[EVERYONE_MEMBER_ID, "use", { asks: "dana" }]], {}],
    ["an end that passed", ON, [[SIGNED_IN, "use", { endsAt: NOW }]], {}],
    ["a Member", ON, [["dana", "control"]], {}],
    ["uploads for control", { enabled: true, create: "control" }, [[SIGNED_IN, "use"]], {}],
    ["no uploads", { enabled: false }, [[SIGNED_IN, "use"]], {}],
    ["no word of uploads", undefined, [[SIGNED_IN, "use"]], {}],
  ] as const)("with %s", (_, uploads, wires, sites) => {
    expect(reach(map(uploads, wires as Wires)) as object).toEqual(sites);
  });
});

describe("a change", () => {
  it("names only the Sites that it opens to more people", () => {
    expect(reach(map(ON), grant(SIGNED_IN))).toEqual({ trip: "signed-in" } as never);
    expect(reach(map(ON, [[SIGNED_IN, "use"]]), grant(SIGNED_IN))).toEqual({});
    expect(reach(map(ON, [[EVERYONE_MEMBER_ID, "use"]]), grant(SIGNED_IN))).toEqual({});
    expect(reach(map(ON, [[SIGNED_IN, "use"]]), grant(EVERYONE_MEMBER_ID))).toEqual({
      trip: "everyone",
    } as never);
    const room = { targetKind: "room", targetId: "work" };
    expect(reach(map(ON), grant("all", "use", room))).toEqual({
      trip: "everyone",
      local: "everyone",
    } as never);
    expect(reach(map(ON), grant("dana"))).toEqual({});
    expect(reach(map(ON), grant("gone"))).toEqual({});
    const uploads: StartChange = { uploads: { cardId: "trip", create: "use" } };
    for (const before of [undefined, { enabled: false }, { enabled: true, create: "control" }])
      expect(reach(map(before, [[SIGNED_IN, "use"]]), uploads)).toEqual({ trip: "signed-in" } as never);
    expect(reach(map(ON, [[SIGNED_IN, "use"]]), uploads)).toEqual({});
    expect(reach(map(undefined), uploads)).toEqual({});
  });

  it("starts what stands on the Site, on its Room and on the Room of its Folder, and nothing else", () => {
    const handler = (subject: unknown, on = "site.uploaded") =>
      ({ on, where: { subject }, handler: { kind: "command", run: "x" }, runOn: "box" }) as UploadHandler;
    const all = [
      handler("trip"),
      handler({ room: "files" }),
      handler({ room: "work" }),
      handler("local"),
      handler({ room: "other" }),
      handler("trip", "site.submitted"),
    ];
    const starts = (graph: Graph, change?: StartChange) =>
      strangersStart(graph, NOW, () => all, change).map((each) => all.indexOf(each.handler as UploadHandler));
    expect(starts(map(ON, [[SIGNED_IN, "use"]]))).toEqual([0, 1, 2]);
    // The files of a Site on a machine stay there, so a command for a whole Room does not get them.
    expect(starts(map(ON, [[EVERYONE_MEMBER_ID, "use", { targetId: "local" }]]))).toEqual([3]);
  });
});

describe("a Site that strangers can fill", () => {
  const says = (graph: Graph, change: StartChange, name = false) =>
    unlimitedSaid(graph, NOW, change, (id) => (name ? said`${id}` : null)).map(({ text }) => text);
  const LIMITED = { enabled: true, maxTotalBytes: 5 };
  const EDGE = "with no limit on all of them together. Cloudflare charges for storage above 10 GB.";
  const DISK = "with no limit on all of them together. They can fill the disk of its machine.";

  it("is one that a Wire opens and nothing limits", () => {
    expect(says(map(ON), grant(SIGNED_IN))).toEqual([`Anyone who signs in can upload files, ${EDGE}`]);
    expect(says(map(ON), grant(EVERYONE_MEMBER_ID))).toEqual([
      `Anyone on the internet can upload files, ${EDGE}`,
    ]);
    expect(says(map(ON), grant(EVERYONE_MEMBER_ID, "use", { targetId: "local" }))).toEqual([
      `Anyone on the internet can upload files, ${DISK}`,
    ]);
    const room = { targetKind: "room", targetId: "work" };
    expect(says(map(ON), grant(EVERYONE_MEMBER_ID, "use", room), true)).toEqual([
      `Anyone on the internet can upload files to trip, ${EDGE}`,
      `Anyone on the internet can upload files to local, ${DISK}`,
    ]);
    expect(says(map(LIMITED), grant(EVERYONE_MEMBER_ID))).toEqual([]);
    expect(says(map(ON), grant("dana"))).toEqual([]);
    expect(says(map(ON), grant(EVERYONE_MEMBER_ID, "view"))).toEqual([]);
  });

  it("is a new one with a share for strangers, or in a Room that is open to them", () => {
    const site = (who: readonly string[], onEdge = true): StartChange => ({
      newSite: { cardId: "new", roomId: "files", onEdge, who, unlimited: true },
    });
    const room = { targetKind: "room", targetId: "work" };
    expect(says(map(undefined), site([SIGNED_IN]))).toEqual([
      `Anyone who signs in can upload files, ${EDGE}`,
    ]);
    expect(says(map(undefined), site([EVERYONE_MEMBER_ID], false))).toEqual([
      `Anyone on the internet can upload files, ${DISK}`,
    ]);
    // Only a Site on Cloudflare knows somebody who signed in and is no Member.
    expect(says(map(undefined), site([SIGNED_IN], false))).toEqual([]);
    expect(says(map(undefined), site(["dana"]))).toEqual([]);
    expect(says(map(undefined, [[EVERYONE_MEMBER_ID, "use", room]]), site([]))).toHaveLength(1);
    expect(says(map(undefined, [[EVERYONE_MEMBER_ID, "view", room]]), site([]))).toEqual([]);
  });

  it("is one that loses its limit while it is open", () => {
    const uploads = (more: object = {}): StartChange => ({
      uploads: { cardId: "trip", create: "use", ...more },
    });
    const open: Wires = [[SIGNED_IN, "use"]];
    expect(says(map(LIMITED, open), uploads())).toHaveLength(1);
    expect(says(map(LIMITED, open), uploads({ maxTotalBytes: 9 }))).toEqual([]);
    expect(says(map(ON, open), uploads())).toEqual([]);
    expect(says(map(LIMITED), uploads())).toEqual([]);
  });
});

describe("a new row", () => {
  const handler = (match?: object, subject: unknown = "trip", on = "site.submitted") =>
    ({
      on,
      where: { subject, ...(match && { match }) },
      handler: { kind: "command", run: "x" },
      runOn: "box",
    }) as UploadHandler;
  const all = [
    handler(),
    handler({ collection: "inbox" }),
    handler({ collection: "other" }),
    handler(undefined, { room: "work" }),
    handler({ collection: "inbox", rowId: "one" }),
    handler(undefined, "trip", "site.uploaded"),
  ];
  /** The Site `trip`, and a Site on a machine, whose rows are events too. */
  const site = (create: Record<string, string | undefined>, wires: Wires = [], uploads?: object) => {
    const graph = map(uploads, wires);
    const rules = (rule: string | undefined) => (rule === undefined ? {} : { rules: { create: rule } });
    const collections = Object.fromEntries(Object.entries(create).map(([name, rule]) => [name, rules(rule)]));
    const cards = [...graph.cards].map(([id, card]) => {
      const config = { uploads, collections };
      const data = { version: 1, config, grantedBy: null };
      return [id, id === "box" ? card : { ...card, capabilities: { ...card.capabilities, data } }] as const;
    });
    return { ...graph, cards: new Map(cards) } as Graph;
  };
  const starts = (graph: Graph, change?: StartChange) =>
    strangersStart(graph, NOW, () => all, change).map(
      ({ cardId, who, handler }) => `${cardId} ${who} ${all.indexOf(handler)}`,
    );
  const rows = (create: object): StartChange => ({ rows: { cardId: "trip", create: create as never } });
  const OPEN: Wires = [[EVERYONE_MEMBER_ID, "view"]];

  it.each([
    [
      "use by default",
      { inbox: undefined },
      [[SIGNED_IN, "use"]],
      ["signed-in 0", "signed-in 1", "signed-in 3", "signed-in 4"],
    ],
    ["view", { inbox: "view" }, OPEN, ["everyone 0", "everyone 1", "everyone 3", "everyone 4"]],
    ["use, for whoever only opens it", { inbox: "use" }, OPEN, []],
    ["control", { inbox: "control" }, [[SIGNED_IN, "use"]], []],
    ["none", { inbox: "none" }, [[EVERYONE_MEMBER_ID, "use"]], []],
    ["no collection", {}, [[EVERYONE_MEMBER_ID, "use"]], []],
    ["only another collection", { inbox: "control", rest: "view" }, OPEN, ["everyone 0", "everyone 3"]],
  ] as const)("starts what listens to its collection, with %s", (_, create, wires, found) => {
    expect(starts(site(create, wires as Wires))).toEqual(found.map((each) => "trip " + each));
  });

  it("says each handler once, with the widest group", () => {
    const wires: Wires = [
      [EVERYONE_MEMBER_ID, "view"],
      [SIGNED_IN, "use"],
    ];
    expect(starts(site({ inbox: "use", rest: "view" }, wires))).toEqual([
      "trip everyone 0",
      "trip everyone 3",
      "trip signed-in 1",
      "trip signed-in 4",
    ]);
  });

  it("names only what a change opens", () => {
    const opened = ["trip everyone 0", "trip everyone 1", "trip everyone 3", "trip everyone 4"];
    expect(starts(site({}, OPEN), rows({ inbox: "view" }))).toEqual(opened);
    expect(starts(site({ inbox: "control" }, OPEN), rows({ inbox: "view" }))).toEqual(opened);
    expect(starts(site({ inbox: "view" }), grant(EVERYONE_MEMBER_ID, "view"))).toEqual(opened);
    // What starts already is no news, also when another collection opens or the uploads change.
    expect(starts(site({ inbox: "view" }, OPEN), rows({ inbox: "view", rest: "view" }))).toEqual([]);
    expect(starts(site({ inbox: "view" }, OPEN), rows({ inbox: "view", other: "view" }))).toEqual([
      "trip everyone 2",
    ]);
    const uploads: StartChange = { uploads: { cardId: "trip", create: "view" } };
    expect(starts(site({ inbox: "view" }, OPEN), uploads)).toEqual(["trip everyone 5"]);
    expect(starts(site({}, OPEN, { enabled: true, create: "view" }), rows({ inbox: "view" }))).toEqual(
      opened,
    );
    expect(starts(site({}, OPEN), rows({ inbox: "control" }))).toEqual([]);
    expect(starts(site({}, OPEN), { rows: { cardId: "gone", create: { inbox: "view" } } })).toEqual([]);
  });

  it("counts on a Site on a machine too, also for a command of its Room", () => {
    const wires: Wires = [[EVERYONE_MEMBER_ID, "view", { targetId: "local" }]];
    expect(starts(site({ inbox: "view" }, wires))).toEqual(["local everyone 3"]);
  });

  it("opens a door only where more people can add something", () => {
    const doors = (graph: Graph, change: StartChange) => [...opensDoors(graph, NOW, change)];
    expect(doors(site({}, OPEN), rows({ inbox: "view" }))).toEqual(["trip"]);
    expect(doors(site({ inbox: "view" }, OPEN), rows({ inbox: "view" }))).toEqual([]);
    expect(doors(site({ inbox: "view" }), grant(SIGNED_IN))).toEqual(["trip"]);
    expect(doors(site({ inbox: "control" }), grant(SIGNED_IN))).toEqual([]);
    expect(doors(map(ON), grant(SIGNED_IN))).toEqual(["trip"]);
  });

  it("has words of its own", () => {
    const name: MachineName = () => ({ name: said`studio`, group: false });
    const [row] = all as [UploadHandler];
    expect(startSaid({ who: "signed-in", handler: row }, name).text).toBe(
      "Anyone who signs in can start x on studio, with a row that they add.",
    );
    expect(startSaid({ who: "everyone", handler: row }, name, said`trip`).text).toBe(
      "Anyone on the internet can start x on studio, with a row that they add to trip.",
    );
    expect(recipeStartSaid(row, name).text).toBe(
      "A row that somebody adds to this Site can start x on studio.",
    );
  });
});

it("reads no handler while strangers upload nowhere", () => {
  const read = () => {
    throw new Error("read");
  };
  expect(strangersStart(map(ON), NOW, read)).toEqual([]);
  expect(strangersStart(map(ON), NOW, read, grant("dana"))).toEqual([]);
  expect(() => strangersStart(map(ON), NOW, read, grant(SIGNED_IN))).toThrow("read");
});

describe("the name of a machine", () => {
  const input = {
    rooms: [{ id: "work", parentRoomId: null, name: "Work" }],
    cards: [
      {
        id: "p-1",
        name: "Studio",
        roomId: "work",
        placeId: null,
        links: [],
        capabilities: { place: { version: 1, config: {}, grantedBy: null } },
      },
    ],
    members: [
      { id: "m-1", name: "studio-leaf", kind: "leaf", verifier: "place", externalId: "p-1" },
      { id: "fast", name: "Fast", kind: "set", memberIds: ["m-1"] },
      { id: "two", name: "twin", kind: "set", memberIds: [] },
      { id: "three", name: "Twin", kind: "set", memberIds: [] },
    ],
    wires: [],
  };
  const nameIn = (members: readonly object[], hidden = "") => {
    const graph = buildGraph({ ...input, members } as unknown as GraphInput);
    const of = (all: ReadonlyMap<string, { readonly name: string }>) => (id: string) =>
      id === hidden ? null : said`${all.get(id)!.name}`;
    const machine = machineNames(graph, of(graph.cards), of(graph.members));
    return (ref: string) => {
      const found = machine(ref);
      return found && [found.name.text, found.group];
    };
  };
  it.each([
    ["m-1", ["Studio", false]],
    ["p-1", ["Studio", false]],
    [" STUDIO-Leaf", ["Studio", false]],
    ["fast ", ["Fast", true]],
    ["twin", null],
    ["gone", null],
  ])("of %j is the one that a run finds", (ref, name) => {
    expect(nameIn(input.members)(ref)).toEqual(name);
  });
  it("is there for a map that holds the machine without its Member, and not for a hidden machine", () => {
    expect(nameIn([])("p-1")).toEqual(["Studio", false]);
    expect(nameIn(input.members, "p-1")("studio-leaf")).toBeNull();
    expect(nameIn(input.members, "fast")("fast")).toBeNull();
  });
});

describe("the sentence", () => {
  const says = (handler: object, runOn?: unknown, more: object = {}) =>
    startSaid(
      {
        who: "signed-in",
        handler: { on: "site.uploaded", where: {}, handler, runOn, ...more } as UploadHandler,
      },
      (ref) => (ref === "secret" ? null : { name: said`${ref}`, group: ref.startsWith("group") }),
    ).text;
  const command = { kind: "command", run: "sort" };
  const UNSEEN = "Anyone who signs in can start something that you cannot see, with a file that they upload.";
  it.each([
    [command, "studio", "sort on studio"],
    [{ kind: "command", run: 'a "b"\n; rm -rf ~' }, "studio", '"a \\"b\\"\\n; rm -rf ~" on studio'],
    [
      { kind: "recipe", export: "onFile" },
      ["studio", "group-a"],
      "the recipe function onFile on studio or a machine of group-a",
    ],
    [command, { allOf: ["group-a", "group-b"] }, "sort on a machine of group-a and group-b"],
    [{ kind: "op", op: "github.dispatch" }, undefined, "the operation github.dispatch in kitshn"],
  ])("names %j", (handler, runOn, what) => {
    expect(says(handler, runOn)).toBe(`Anyone who signs in can start ${what}, with a file that they upload.`);
  });
  it("is whole for a long command", () => {
    const run = "x".repeat(4_000);
    expect(says({ kind: "command", run }, "studio")).toContain(run);
  });
  it("names the machine of a command that the reader may not read", () => {
    expect(says({ kind: "command", run: HIDDEN_RUN }, "studio")).toBe(
      "Anyone who signs in can start a command on studio that you cannot read, with a file that they upload.",
    );
  });
  it("says it of a recipe whoever may upload", () => {
    const run = { handler: { kind: "command", run: "sort" }, runOn: "studio" } as const;
    const of = (name: MachineName) => recipeStartSaid(run, name).text;
    expect(of(() => ({ name: said`studio`, group: false }))).toBe(
      "A file that somebody uploads to this Site can start sort on studio.",
    );
    expect(of(() => null)).toBe(
      "A file that somebody uploads to this Site can start something that you cannot see.",
    );
  });
  it("names neither the handler nor the machine when the reader may not see one of them", () => {
    expect(says({ kind: "command", run: HIDDEN_RUN })).toBe(UNSEEN);
    expect(says(command, "secret")).toBe(UNSEEN);
    expect(says(command, ["studio", "secret"])).toBe(UNSEEN);
  });
});

describe("how much strangers can write", () => {
  const says = (graph: Graph, change: StartChange) =>
    limitsSaid(graph, NOW, change, () => null).map(({ text }) => text);
  const usual = "One visitor: 30 writes a minute and 200 a day. All visitors together: 2,000 a day.";

  it("stands at the change that first lets them", () => {
    expect(says(map(ON), grant(EVERYONE_MEMBER_ID))).toEqual([`Anyone on the internet can write. ${usual}`]);
    expect(says(map(ON), grant(SIGNED_IN))).toEqual([`Anyone who signs in can write. ${usual}`]);
    expect(says(map(ON, [[EVERYONE_MEMBER_ID, "use"]]), grant(SIGNED_IN))).toEqual([]);
    for (const nothing of [grant(EVERYONE_MEMBER_ID, "view"), grant("dana")])
      expect(says(map(ON), nothing)).toEqual([]);
    // A plain Site takes no writes.
    expect(says(map(undefined), grant(EVERYONE_MEMBER_ID))).toEqual([]);
  });

  it("names the values of a new Site, and what no limit for a day means", () => {
    const limits = { perMinute: 60, perDay: false, perVisitorPerDay: 5 } as const;
    const site = (onEdge: boolean): StartChange => ({
      newSite: {
        cardId: "new",
        roomId: "files",
        onEdge,
        who: [EVERYONE_MEMBER_ID],
        unlimited: false,
        limits,
      },
    });
    const text =
      "Anyone on the internet can write. One visitor: 60 writes a minute and 5 a day. All visitors together: unlimited a day.";
    expect(says(map(ON), site(true))).toEqual([
      `${text} Visitors can use up the writes that Cloudflare gives all of your kitshn for a day.`,
    ]);
    expect(says(map(ON), site(false))).toEqual([text]);
  });
});
