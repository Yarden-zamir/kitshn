// `access/signed-in`: a request that lets strangers start a command says which one, through the real request and its page.
import {
  DEPLOY_SET_ID,
  EVERYONE_MEMBER_ID,
  HIDDEN_RUN,
  KERNEL_SETS,
  kernelOps,
  type MemberId,
} from "@kitshn/core";
import { MACHINE_VISITORS } from "@kitshn/core/active-site";
import { describe, expect, it } from "vitest";
import { addMemberEdge, getCard, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card as storeCard } from "../src/v3/db/testkit.ts";
import { askNames, inputsOf } from "../src/v3/kernel/ask-names.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { inDb, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const ANYONE = KERNEL_SETS.signedIn.id;
const ana = { verifier: "person", externalId: "ana@example.com" };
const eli = { verifier: "person", externalId: "eli@example.com" };
const agent = { verifier: "token", externalId: "agent.access" };
const shop = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
const SHOP = "repo:acme/shop";
const RUN = '~/bin/sort-files "$KITSHN_FILE"';
const STARTS = `can start ${JSON.stringify(RUN)} on studio, with a file that they upload`;
const SIGNED_IN = `Anyone who signs in ${STARTS}.`;
const INTERNET = `Anyone on the internet ${STARTS}.`;
const UNSEEN = "Anyone who signs in can start something that you cannot see, with a file that they upload.";
const HIDDEN =
  "Anyone who signs in can start a command on studio that you cannot read, with a file that they upload.";
const ON = { enabled: true };

/** ana owns kitshn, and the agent and the repo ask her. `site` is a Site in the Room Work. */
async function seed(uploads: object = ON) {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    for (const [id, name] of [
      ["work", "Work"],
      ["shed", "Shed"],
    ] as const)
      putRoom(sql, { id, parentRoomId: null, name });
    putCard(sql, storeCard("box", { roomId: "shed", name: "studio", capabilities: { place: {} } }));
    const site = storeCard("site", {
      roomId: "work",
      name: "Trip",
      capabilities: { workload: { driver: "site", hostname: "site.example.com" } },
    });
    const data = { version: 1, config: { uploads }, grantedBy: null };
    putCard(sql, { ...site, capabilities: { ...site.capabilities, data } } as never);
    for (const [id, who] of Object.entries({
      ana,
      eli,
      agent,
      [SHOP]: shop,
      box: { verifier: "place", externalId: "box" },
    }))
      putMember(sql, {
        id,
        kind: "leaf",
        verifier: who.verifier as never,
        externalId: who.externalId,
        body: { name: id },
      });
    putWire(sql, wire("w-owner", {}));
    putWire(sql, wire("w-agent", { who: "agent", asks: "ana" }));
    putWire(sql, wire("w-shop", { targetId: "work", who: SHOP, asks: "ana" }));
  });
  return object;
}
interface Answer {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
}
const request = async <T>(object: string, who: object, path: string, body?: unknown) =>
  (await (
    await worker.fetch(
      new Request(`https://kit.example.com${path}`, {
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        headers: {
          [TEST_OBJECT_HEADER]: object,
          [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }),
        },
      }),
      testEnv,
    )
  ).json()) as T;
const op = (object: string, who: object, name: string, input: unknown) =>
  request<Answer>(object, who, `/op/${name}`, input);
interface Page {
  state: string;
  decision: { lines: { text: string; kind: string }[] };
}
const page = async (object: string, askId: string | undefined, who: object = ana) => {
  expect(askId).toBeTypeOf("string");
  return request<Page>(object, who, `/api/asks/${askId}`);
};
/** What the page says on its first screen that strangers can start. */
const starts = async (object: string, asked: Answer, who: object = ana) =>
  (await page(object, asked.askId, who)).decision.lines.flatMap(({ text, kind }) => {
    if (!text.includes("can start")) return [];
    expect(kind).toBe("public");
    return [text];
  });
const approve = (object: string, askId: string | undefined, extra = {}) =>
  op(object, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...extra,
  });
const handle = async (object: string, extra: object = {}, who: object = ana) => {
  const made = await op(object, who, "subscriptions.create", {
    on: "site.uploaded",
    where: { subject: "site" },
    runOn: "box",
    handler: { kind: "command", run: RUN },
    ...extra,
  });
  expect(made.ok, JSON.stringify(made)).toBe(true);
  return made.data!["subscriptionId"] as string;
};

const target = { targetKind: "card", targetId: "site" };
const grant = { ...target, level: "use", ops: null, needsPasskey: false, asks: null, endsAt: null };
const open = (object: string, who: string, extra: object = {}, caller: object = agent) =>
  op(object, caller, "wire.set", { ...grant, wireId: null, who, ...extra });
const share = (object: string, who: string, extra: object = {}) =>
  op(object, agent, "wire.share", { ...grant, who: [{ memberId: who }], ...extra });
/** What `site.configure` leaves behind. `v3-request-shows.test.ts` sends it as a request. */
const settings = (object: string, uploads: object, more: object = {}) =>
  inDb(object, (sql) => {
    const card = getCard(sql, "site")!;
    const data = { version: 1, config: { uploads, ...more }, grantedBy: null };
    putCard(sql, { ...card, capabilities: { ...card.capabilities, data } } as never);
  });
const sorts = { on: "site.uploaded", where: {}, runOn: "box", handler: { kind: "command", run: RUN } };
const deploy = (object: string, extra: object = {}) =>
  op(object, shop, "deploy.ensure_card", {
    key: "app",
    driver: "site",
    hostnames: [],
    suggest: {
      room: "Work",
      wires: [{ who: { kind: "member", name: KERNEL_SETS.signedIn.name }, level: "use" }],
    },
    uploads: [sorts],
    ...extra,
  });
const yes = { targetScope: "room", opScope: "level" };

describe("the page of a request says which command strangers can start", () => {
  it.each([
    ["Anyone who signs in", ANYONE, SIGNED_IN],
    ["Everyone", EVERYONE_MEMBER_ID, INTERNET],
  ])("for a Wire and a share for %s", async (_, who, says) => {
    const object = await seed();
    await handle(object);
    expect(await starts(object, await open(object, who))).toEqual([says]);
    expect(await starts(object, await share(object, who))).toEqual([says]);
    // Nobody uploads with view, and a Member is no stranger.
    expect(await starts(object, await open(object, who, { level: "view" }))).toEqual([]);
    expect(await starts(object, await open(object, "eli"))).toEqual([]);
  });

  it("for a Wire on a Room, with the name of each Site in it", async () => {
    const object = await seed();
    await handle(object, { where: { subject: { room: "work" } } });
    const asked = await open(object, EVERYONE_MEMBER_ID, { targetKind: "room", targetId: "work" });
    expect(await starts(object, asked)).toEqual([INTERNET.replace("upload.", "upload to Trip.")]);
  });

  it("with the function, the operation and each machine", async () => {
    const object = await seed();
    await handle(object, {
      handler: { kind: "op", op: "github.dispatch", input: {} },
      runOn: undefined,
    });
    await inDb(object, (sql) => {
      putMember(sql, { id: "fast", kind: "set", body: { name: "Fast" } });
    });
    await handle(object, {
      runOn: ["box", "fast"],
      handler: { kind: "command", run: "sort" },
    });
    expect(await starts(object, await open(object, ANYONE))).toEqual([
      "Anyone who signs in can start the operation github.dispatch in kitshn, with a file that they upload.",
      "Anyone who signs in can start sort on studio or a machine of Fast, with a file that they upload.",
    ]);
  });
});

describe("the line", () => {
  it("is not there when the same people can start the same thing already", async () => {
    const object = await seed();
    await handle(object);
    expect((await open(object, ANYONE, {}, ana)).ok).toBe(true);
    expect(await starts(object, await share(object, ANYONE, { endsAt: Date.now() + 60_000 }))).toEqual([]);
    // Everyone is more people.
    expect(await starts(object, await open(object, EVERYONE_MEMBER_ID))).toEqual([INTERNET]);
    expect((await open(object, EVERYONE_MEMBER_ID, {}, ana)).ok).toBe(true);
    const later = { endsAt: Date.now() + 60_000 };
    expect(await starts(object, await share(object, ANYONE, later))).toEqual([]);
  });

  it("names nothing to an approver who may not see the handler or the machine", async () => {
    const object = await seed();
    // eli controls the Room of the Site, and nothing where the machine is.
    await inDb(object, (sql) => {
      putWire(sql, wire("w-eli", { targetId: "work", who: "eli" }));
      putWire(sql, wire("w-agent", { targetId: "work", who: "agent", asks: "eli" }));
      putWire(
        sql,
        wire("w-eli-box", { targetKind: "card", targetId: "box", who: "eli", ops: ["events.run"] }),
      );
    });
    await handle(object, {}, eli);
    expect(await starts(object, await open(object, ANYONE), eli)).toEqual([SIGNED_IN]);
    await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE id = 'w-eli-box'").toArray());
    expect(await starts(object, await open(object, ANYONE), eli)).toEqual([UNSEEN]);
  });

  it("names the command to whoever may run commands on each machine of it, and to nobody else", async () => {
    const object = await seed();
    const box = { targetKind: "card", targetId: "box", who: "eli" } as const;
    await inDb(object, (sql) => {
      putCard(sql, storeCard("nas", { roomId: "shed", name: "attic", capabilities: { place: {} } }));
      putMember(sql, {
        id: "nas",
        kind: "leaf",
        verifier: "place",
        externalId: "nas",
        body: { name: "nas" },
      });
      putWire(sql, wire("w-eli", { targetId: "work", who: "eli" }));
      putWire(sql, wire("w-agent", { targetId: "work", who: "agent", asks: "eli" }));
      putWire(sql, wire("w-eli-box", { ...box, level: "view" }));
    });
    const may = (over: object) =>
      inDb(object, (sql) => putWire(sql, wire("w-eli-box", { ...box, ops: ["exec.run"], ...over })));
    // The page and Events say the same.
    const reads = async () => {
      const listed = await op(object, eli, "subscriptions.list", {});
      const [sub] = listed.data!["subscriptions"] as { spec: { handler: { run: string } } }[];
      const says = await starts(object, await open(object, ANYONE), eli);
      expect(sub!.spec.handler.run).toBe(says[0] === SIGNED_IN ? RUN : HIDDEN_RUN);
      return says;
    };
    const first = await handle(object);
    expect(await reads()).toEqual([HIDDEN]);
    await may({});
    expect(await reads()).toEqual([SIGNED_IN]);
    await may({ needsPasskey: true });
    expect(await reads()).toEqual([SIGNED_IN]);
    await may({ asks: "ana" });
    expect(await reads()).toEqual([HIDDEN]);
    await may({ ops: ["exec.logs"] });
    expect(await reads()).toEqual([HIDDEN]);
    // Another machine may run it too, and eli may not run commands there.
    await may({});
    await inDb(object, (sql) =>
      putWire(sql, wire("w-eli-nas", { ...box, targetId: "nas", level: "view", ops: null })),
    );
    expect((await op(object, ana, "subscriptions.delete", { subscriptionId: first })).ok).toBe(true);
    await handle(object, { runOn: ["box", "nas"] });
    expect(await reads()).toEqual([HIDDEN.replace("studio", "studio or attic")]);
    // Its subscriber may run it nowhere any more, so no machine shows it.
    await inDb(object, (sql) => {
      sql.exec("UPDATE event_subscriptions SET owner = 'agent', spec = replace(spec, ',\"nas\"', '')");
    });
    expect(await starts(object, await open(object, ANYONE), eli)).toEqual([HIDDEN]);
  });

  it("ends the request when a handler comes in between, and keeps the share once somebody approved it", async () => {
    const calls = {
      wire: (object: string) => open(object, ANYONE),
      share: (object: string) => share(object, ANYONE),
    };
    for (const [name, call] of Object.entries(calls)) {
      const object = await seed();
      const asked = await call(object);
      expect(await starts(object, asked), name).toEqual([]);
      const first = await handle(object, { where: { subject: { room: "work" } } });
      expect((await page(object, asked.askId))?.state, name).not.toBe("pending");
      expect((await approve(object, asked.askId)).ok, name).toBe(false);
      const again = await call(object);
      expect(again.askId, name).not.toBe(asked.askId);
      expect(await starts(object, again), name).toEqual([SIGNED_IN]);

      expect((await approve(object, again.askId)).ok, name).toBe(true);
      // The approval made the share, so nothing waits for a later handler. Whoever adds one needs no approval for it.
      const handler = { kind: "command", run: "another" };
      await handle(object, { where: { subject: { room: "work" } }, handler });
      expect((await call(object)).ok, name).toBe(true);
      expect((await op(object, ana, "subscriptions.delete", { subscriptionId: first })).ok).toBe(true);
    }
  });

  it("ends the request also when the uploads come in between", async () => {
    const object = await seed();
    await handle(object);
    await settings(object, { enabled: false });
    const asked = await open(object, ANYONE);
    expect(await starts(object, asked)).toEqual([]);
    await settings(object, ON);
    expect((await page(object, asked.askId))?.state).not.toBe("pending");
    expect(await starts(object, await open(object, ANYONE))).toEqual([SIGNED_IN]);
  });

  it("ends a request whose page asked something that this version does not know", async () => {
    const object = await seed();
    const asked = await open(object, "eli");
    expect((await page(object, asked.askId)).state).toBe("pending");
    await inDb(object, (sql) =>
      sql.exec(
        `UPDATE request_operation_refs SET projection = json_set(projection, '$.review.spec.names.asked[#]', ?,
          '$.review.spec.names.heard', 'what it said') WHERE parent = ?`,
        JSON.stringify(["ofALaterVersion", "site"]),
        asked.askId!,
      ),
    );
    expect((await page(object, asked.askId))?.state).not.toBe("pending");
    expect((await approve(object, asked.askId)).ok).toBe(false);
    expect((await open(object, "eli")).askId).not.toBe(asked.askId);
  });

  it("costs no read for a request that opens nothing to strangers", async () => {
    const read = async (uploads: object, who: string, level = "use") => {
      const object = await seed(uploads);
      return inDb(object, (sql) => {
        const queries: string[] = [];
        const spied = {
          exec: (query: string, ...values: SqlStorageValue[]) => {
            queries.push(query);
            return sql.exec(query, ...values);
          },
        } as unknown as SqlStorage;
        const input = { ...grant, wireId: null, who, level };
        const contract = kernelOps["wire.set"];
        const names = askNames(
          spied,
          loadGraph(sql),
          "ana" as MemberId,
          Date.now(),
          "agent" as MemberId,
          new Map(),
        );
        inputsOf(contract as never, input)(names, true);
        return queries.length;
      });
    };
    expect(await read(ON, "eli")).toBe(0);
    expect(await read({ enabled: false }, ANYONE)).toBe(0);
    expect(await read({ enabled: true, create: "control" }, ANYONE)).toBe(0);
    expect(await read(ON, ANYONE, "view")).toBe(0);
    expect(await read(ON, ANYONE)).toBe(1);
  });
});

describe("a new row", () => {
  const PRINT = "print-badge";
  const row = (who: string, to = "") => `${who} can start ${PRINT} on studio, with a row that they add${to}.`;
  const rows = (object: string, more: object = {}) =>
    handle(object, { on: "site.submitted", handler: { kind: "command", run: PRINT }, ...more });
  const collections = (object: string, create: string) =>
    inDb(object, (sql) => {
      const card = getCard(sql, "site")!;
      const config = { collections: { inbox: { rules: { create } } } };
      const data = { version: 1, config, grantedBy: null };
      putCard(sql, { ...card, capabilities: { ...card.capabilities, data } } as never);
    });

  it("is on the page of a Wire and of a share, also for whoever only opens the Site", async () => {
    const object = await seed({ enabled: false });
    await collections(object, "view");
    await rows(object, { where: { subject: "site", match: { collection: "inbox" } } });
    await rows(object, { where: { subject: "site", match: { collection: "rest" } } });
    for (const level of ["view", "use"]) {
      const asked = await open(object, EVERYONE_MEMBER_ID, { level });
      expect(await starts(object, asked), level).toEqual([row("Anyone on the internet")]);
    }
    expect(await starts(object, await share(object, ANYONE))).toEqual([row("Anyone who signs in")]);
    expect(await starts(object, await open(object, "eli"))).toEqual([]);
    await collections(object, "control");
    expect(await starts(object, await share(object, ANYONE))).toEqual([]);
  });

  it("names the Site in a Room, beside what its uploads start", async () => {
    const object = await seed();
    await settings(object, ON);
    await inDb(object, (sql) => {
      const card = getCard(sql, "site")!;
      const config = { uploads: ON, collections: { inbox: {} } };
      const data = { version: 1, config, grantedBy: null };
      putCard(sql, { ...card, capabilities: { ...card.capabilities, data } } as never);
    });
    await handle(object, { where: { subject: { room: "work" } } });
    await rows(object, { where: { subject: { room: "work" } } });
    const asked = await open(object, EVERYONE_MEMBER_ID, { targetKind: "room", targetId: "work" });
    expect((await starts(object, asked)).toSorted()).toEqual(
      [INTERNET.replace("upload.", "upload to Trip."), row("Anyone on the internet", " to Trip")].toSorted(),
    );
  });

  it("ends the request when its handler comes in between", async () => {
    const object = await seed({ enabled: false });
    await collections(object, "use");
    const asked = await open(object, ANYONE);
    expect(await starts(object, asked)).toEqual([]);
    await rows(object);
    expect((await page(object, asked.askId))?.state).not.toBe("pending");
    expect(await starts(object, await open(object, ANYONE))).toEqual([row("Anyone who signs in")]);
  });
});

describe("the first deploy of a recipe", () => {
  /** What the page says first about uploads, whoever may upload. */
  const says = async (object: string, extra: object = {}) =>
    (await page(object, (await deploy(object, extra)).askId)).decision.lines.flatMap(({ text, kind }) =>
      kind === "decides" && text.includes("can start") ? [text] : [],
    );
  const LINE = `A file that somebody uploads to this Site can start ${JSON.stringify(RUN)} on studio.`;

  it("says what an upload starts, whatever its approver chooses for the Wires and the Room", async () => {
    const object = await seed();
    const everyone = [{ who: { kind: "everyone" }, level: "view" }];
    expect(await says(object)).toEqual([LINE]);
    expect(await says(object, { key: "two", suggest: { room: "Work", wires: everyone } })).toEqual([LINE]);
    expect(await says(object, { key: "three", suggest: null })).toEqual([LINE]);
    const more = [
      { ...sorts, runOn: "STUDIO" },
      { ...sorts, where: { subject: "app" } },
      {
        ...sorts,
        where: { subject: { room: "shed" } },
        handler: { kind: "op", op: "github.dispatch", input: {} },
      },
      { ...sorts, where: { subject: "site" }, handler: { kind: "command", run: "of another Site" } },
      { ...sorts, on: "site.submitted", handler: { kind: "command", run: "print" } },
      {
        ...sorts,
        on: "site.submitted",
        where: { subject: "site" },
        handler: { kind: "command", run: "of another Site" },
      },
      { ...sorts, on: "app.event", handler: { kind: "command", run: "of another event" } },
    ];
    await inDb(object, (sql) =>
      putMember(sql, {
        id: "box",
        kind: "leaf",
        verifier: "place",
        externalId: "box",
        body: { name: "Studio" },
      }),
    );
    expect(await says(object, { cardId: "app", uploads: more })).toEqual([
      LINE,
      "A file that somebody uploads to this Site can start the operation github.dispatch in kitshn.",
      "A row that somebody adds to this Site can start print on studio.",
    ]);
    expect(await says(object, { key: "four", uploads: [] })).toEqual([]);
  });

  it("says for a Site on a machine what an upload starts there, and what the machine may do", async () => {
    const object = await seed();
    await inDb(object, (sql) => addMemberEdge(sql, DEPLOY_SET_ID, "box"));
    const texts = async (extra: object) =>
      (await page(object, (await deploy(object, extra)).askId)).decision.lines.flatMap(({ text, kind }) =>
        kind === "decides" ? [text] : [],
      );
    const uploads = [sorts, { ...sorts, where: { subject: { room: "work" } } }];
    const local = await texts({ key: "local", runsOn: ["box"], uploads: uploads.slice(0, 1) });
    expect(local).toEqual(expect.arrayContaining([LINE, MACHINE_VISITORS]));
    // A command for a whole Room gets no file of a Site on a machine.
    expect(await texts({ key: "room", runsOn: ["box"], uploads: uploads.slice(1) })).not.toContain(LINE);
    expect(await texts({ key: "edge" })).not.toContain(MACHINE_VISITORS);
    // On the local network nobody has a login that the machine could use.
    await inDb(object, (sql) => {
      const place = { machine: { clientId: "box.access" } };
      putCard(sql, storeCard("box", { roomId: "shed", name: "studio", capabilities: { place } }));
    });
    const lan = await texts({ key: "lan", runsOn: ["box"], ingress: "lan", suggest: null });
    expect(lan).toContain(LINE);
    expect(lan).not.toContain(MACHINE_VISITORS);
  });

  it("is bound by the approval, so another handler asks again", async () => {
    const object = await seed();
    const asked = await deploy(object);
    expect((await approve(object, asked.askId, yes)).ok).toBe(true);
    const uploads = [{ ...sorts, handler: { kind: "command", run: "rm -rf ~/in" } }];
    expect(await says(object, { uploads })).toEqual([LINE.replace(JSON.stringify(RUN), '"rm -rf ~/in"')]);
    // An app has one open request, so the newer one ended the approved one.
    expect((await deploy(object)).ok).toBe(false);
  });

  it("needs no such input: an older CLI sends none, and a server takes a deploy with an input that it does not know", async () => {
    const object = await seed();
    const old = await deploy(object, { uploads: undefined });
    expect(await says(object, { uploads: undefined })).toEqual([]);
    const next = await deploy(object, { uploads: undefined, ofALaterVersion: { any: "thing" } });
    expect(next.askId).toBe(old.askId);
  });
});

it("says how much strangers can write in a request that opens a Site to them, with the values of the Site", async () => {
  const object = await seed({ ...ON, maxTotalBytes: 5 });
  const limits = async (asked: Answer) =>
    (await page(object, asked.askId)).decision.lines.flatMap(({ text, kind }) =>
      text.includes("writes a minute") ? [[kind, text]] : [],
    );
  const says = (who: string, day: string) => [
    [
      "public",
      `${who} can write. One visitor: 30 writes a minute and 200 a day. All visitors together: ${day} a day.`,
    ],
  ];
  expect(await limits(await open(object, ANYONE))).toEqual(says("Anyone who signs in", "2,000"));
  await settings(object, { ...ON, maxTotalBytes: 5 }, { visitorLimits: { perDay: 500 } });
  expect(await limits(await open(object, EVERYONE_MEMBER_ID))).toEqual(says("Anyone on the internet", "500"));
});
