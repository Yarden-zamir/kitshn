// `access/signed-in`: a request that lets strangers start a command says which one, through the real request and its page.
import { EVERYONE_MEMBER_ID, KERNEL_SETS, kernelOps, type MemberId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { getCard, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import { inputsOf } from "../src/v3/kernel/ask-names.ts";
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
const STARTS = `can start ${JSON.stringify(RUN)} on studio, with each file that they upload`;
const SIGNED_IN = `Anyone who signs in ${STARTS}.`;
const INTERNET = `Anyone on the internet ${STARTS}.`;
const UNSEEN =
  "Anyone who signs in can start something that you cannot see, with each file that they upload.";
const HIDDEN =
  "Anyone who signs in can start a command on studio that only its subscriber can read, with each file that they upload.";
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
    putCard(
      sql,
      legacyCard({ id: "box", kind: "place", placeId: null, roomId: "shed", body: { name: "studio" } }),
    );
    const site = legacyCard({
      id: "site",
      kind: "site",
      placeId: null,
      roomId: "work",
      body: { hostname: "site.example.com", name: "Trip" },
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
const settings = (object: string, uploads: object) =>
  inDb(object, (sql) => {
    const card = getCard(sql, "site")!;
    const data = { version: 1, config: { uploads }, grantedBy: null };
    putCard(sql, { ...card, capabilities: { ...card.capabilities, data } } as never);
  });
const deploy = (object: string, extra: object = {}, uploads: object | null = {}) =>
  op(object, shop, "deploy.ensure_card", {
    key: "app",
    driver: "site",
    hostnames: [],
    suggest: {
      room: "Work",
      wires: [{ who: { kind: "member", name: KERNEL_SETS.signedIn.name }, level: "use" }],
    },
    ...(uploads && {
      uploads: {
        create: "use",
        handlers: [{ on: "site.uploaded", where: {}, runOn: "box", handler: { kind: "command", run: RUN } }],
        ...uploads,
      },
    }),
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

  it("for the first deploy of a recipe that brings both", async () => {
    const object = await seed();
    expect(await starts(object, await deploy(object))).toEqual([SIGNED_IN]);
    const suggest = { room: "Work", wires: [{ who: { kind: "everyone" }, level: "use" }] };
    expect(await starts(object, await deploy(object, { suggest, key: "two" }))).toEqual([INTERNET]);
    // A handler of the Room starts for the new Site too.
    await handle(object, {
      where: { subject: { room: "work" } },
      handler: { kind: "op", op: "github.dispatch", input: {} },
      runOn: undefined,
    });
    const both = await deploy(object, { key: "three" });
    expect(await starts(object, both)).toEqual([
      "Anyone who signs in can start the operation github.dispatch in kitshn, with each file that they upload.",
      SIGNED_IN,
    ]);
    for (const quiet of [
      { suggest: { room: "Work", wires: [] } },
      { uploads: { create: "control", handlers: [] } },
    ])
      expect(await starts(object, await deploy(object, { key: "four", ...quiet }))).toEqual([]);
  });

  it("with the function, the operation, each machine and what runs while they are offline", async () => {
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
      fallback: { when: "all-offline", op: "github.dispatch", input: {} },
    });
    expect(await starts(object, await open(object, ANYONE))).toEqual([
      "Anyone who signs in can start the operation github.dispatch in kitshn, with each file that they upload.",
      "Anyone who signs in can start sort on studio or a machine of Fast, or the operation github.dispatch in kitshn while no machine is online, with each file that they upload.",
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
      putWire(sql, wire("w-eli-box", { targetKind: "card", targetId: "box", who: "eli", ops: ["exec.run"] }));
    });
    // Only the subscriber reads a command. eli controls the Site, so they read that there is one, and where.
    const other = await handle(object);
    expect(await starts(object, await open(object, ANYONE), eli)).toEqual([HIDDEN]);
    expect((await op(object, ana, "subscriptions.delete", { subscriptionId: other })).ok).toBe(true);
    await handle(object, {}, eli);
    expect(await starts(object, await open(object, ANYONE), eli)).toEqual([SIGNED_IN]);
    await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE id = 'w-eli-box'").toArray());
    expect(await starts(object, await open(object, ANYONE), eli)).toEqual([UNSEEN]);
  });

  it("ends the request when a handler comes in between, and also an approval that nobody used", async () => {
    const calls = {
      wire: (object: string) => open(object, ANYONE),
      share: (object: string) => share(object, ANYONE),
      deploy: (object: string) => deploy(object, {}, { handlers: [] }),
    };
    for (const [name, call] of Object.entries(calls)) {
      const object = await seed();
      const answer = name === "deploy" ? yes : {};
      const asked = await call(object);
      expect(await starts(object, asked), name).toEqual([]);
      const first = await handle(object, { where: { subject: { room: "work" } } });
      expect((await page(object, asked.askId)).state, name).toBe("expired");
      expect((await approve(object, asked.askId, answer)).ok, name).toBe(false);
      const again = await call(object);
      expect(again.askId, name).not.toBe(asked.askId);
      expect(await starts(object, again), name).toEqual([SIGNED_IN]);

      expect((await approve(object, again.askId, answer)).ok, name).toBe(true);
      const handler = { kind: "command", run: "another" };
      await handle(object, { where: { subject: { room: "work" } }, handler });
      const third = await call(object);
      expect(third.ok, name).toBe(false);
      expect(await starts(object, third), name).toHaveLength(2);
      // The page that its approver reads now is the one that counts.
      expect((await approve(object, third.askId, answer)).ok, name).toBe(true);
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
    expect((await page(object, asked.askId)).state).toBe("expired");
    expect(await starts(object, await open(object, ANYONE))).toEqual([SIGNED_IN]);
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
        inputsOf(
          spied,
          loadGraph(sql),
          Date.now(),
          contract as never,
          input,
          "agent" as MemberId,
        )("ana" as MemberId, true, new Map());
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

describe("what a recipe says of its uploads", () => {
  it("is bound by the approval, so another handler asks again", async () => {
    const object = await seed();
    const asked = await deploy(object);
    expect((await approve(object, asked.askId, yes)).ok).toBe(true);
    const other = {
      handlers: [
        { on: "site.uploaded", where: {}, runOn: "box", handler: { kind: "command", run: "rm -rf ~/in" } },
      ],
    };
    const second = await deploy(object, {}, other);
    expect(second.askId).toBeTypeOf("string");
    expect(await starts(object, second)).toEqual([SIGNED_IN.replace(JSON.stringify(RUN), '"rm -rf ~/in"')]);
    expect((await deploy(object)).ok).toBe(true);
  });

  it("is no need: an older CLI sends none, and a server takes a deploy with an input that it does not know", async () => {
    const object = await seed();
    const old = await deploy(object, {}, null);
    expect(await starts(object, old)).toEqual([]);
    const next = await deploy(object, { ofALaterVersion: { any: "thing" } }, null);
    expect(next.askId).toBe(old.askId);
  });
});
