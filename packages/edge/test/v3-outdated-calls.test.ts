// Which programs are older than kitshn, and when somebody last used its old address: what a call says, and what it writes.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { CLIENT_HEADER, CLIENT_VERSION, KITSHN_ROOM_ID, REQUEST_HEADER } from "@kitshn/core/client";
import { expect, it } from "vitest";
import { getMeta, putMember, putWire } from "../src/v3/db/store.ts";
import { olderProgram, OutdatedCalls } from "../src/v3/kernel/outdated-calls.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import type { InstallationRead } from "../src/v3/shared/reads.ts";
import type { TestEnv } from "./v3-kernel-worker.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 27);
const caller = (externalId: string, verifier = "person") =>
  ({ verifier, externalId, passkey: false, preview: false }) as const;
const ana = caller("ana@example.com") as never;
const bot = caller("bot.access", "token") as never;
const within = (test: (state: DurableObjectState, object: DurableObject) => Promise<void> | void) =>
  runInDurableObject(
    (env as unknown as TestEnv).KITSHN_V3.getByName(crypto.randomUUID()),
    async (object, state) => {
      const { sql } = state.storage;
      putMember(sql, {
        id: "ana",
        kind: "leaf",
        verifier: "person",
        externalId: "ana@example.com",
        body: {},
      });
      putMember(sql, { id: "bot", kind: "leaf", verifier: "token", externalId: "bot.access", body: {} });
      const all = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", ops: null } as const;
      putWire(sql, { ...all, id: "own", who: "ana", asks: null, needsPasskey: false, endsAt: null });
      await test(state, object as unknown as DurableObject);
    },
  );
/** A handle that counts the statements, as each one here writes or reads one row at most. */
function counted(sql: SqlStorage) {
  const count = { writes: 0, reads: 0 };
  const handle = new Proxy(sql, {
    get: (target, key) =>
      key !== "exec"
        ? Reflect.get(target, key, target)
        : (statement: string, ...args: SqlStorageValue[]) => {
            const cursor = target.exec(statement, ...args);
            if (/^\s*SELECT/i.test(statement)) count.reads++;
            else count.writes++;
            return cursor;
          },
  });
  return { count, handle };
}

it("knows an older program by its header, and one from before it by its silence", () => {
  expect(olderProgram(null)).toBe("cli");
  expect(olderProgram("desktop/0")).toBe("desktop");
  for (const program of ["cli", "desktop"])
    for (const version of [CLIENT_VERSION, CLIENT_VERSION + 1])
      expect(olderProgram(`${program}/${version}`)).toBeNull();
  // Nothing of a computer or a person fits in there.
  expect(olderProgram("cli/1 kim-laptop")).toBe("cli");
});

it.each([
  ["one object all day", Infinity],
  ["an object that sleeps after ten calls", 10],
])("a day with 1,000 calls of an old program writes 24 rows at most: %s", (_, calls) =>
  within(({ storage: { sql } }) => {
    const { count, handle } = counted(sql);
    let object = new OutdatedCalls(() => handle);
    for (let i = 0; i < 1000; i++) {
      if (i % calls === 0) object = new OutdatedCalls(() => handle);
      object.program(ana, "cli", NOW + (i * 24 * HOUR) / 1000);
    }
    expect(count.writes).toBeLessThanOrEqual(24);
    expect(count.writes).toBeGreaterThan(12);
    expect(count.reads).toBeLessThanOrEqual(calls === 10 ? 200 : 48);
    // The same for the old address.
    count.writes = 0;
    for (let i = 0; i < 1000; i++) {
      if (i % calls === 0) object = new OutdatedCalls(() => handle);
      object.oldAddress(NOW + (i * 24 * HOUR) / 1000);
    }
    expect(count.writes).toBeLessThanOrEqual(24);
  }),
);

it("names who calls with an old program for three days after the last call, and keeps no computer", () =>
  within(({ storage: { sql } }) => {
    const object = new OutdatedCalls(() => sql);
    object.program(ana, "cli", NOW);
    object.program(bot, "desktop", NOW + 2 * 24 * HOUR);
    object.program(caller("nobody@example.com") as never, "cli", NOW);
    object.program(caller("7", "repo") as never, "cli", NOW);
    object.program(caller("box", "place") as never, "cli", NOW);
    const at = (days: number) =>
      object.read(null, NOW + days * 24 * HOUR).oldPrograms.map((each) => each.memberId);
    expect(at(2.5)).toEqual(["ana", "bot"]);
    expect(at(3.5)).toEqual(["bot"]);
    expect(at(6)).toEqual([]);
    expect(getMeta(sql, "outdated_calls")).toBe(
      JSON.stringify({
        programs: { ana: { at: NOW, program: "cli" }, bot: { at: NOW + 2 * 24 * HOUR, program: "desktop" } },
        address: null,
      }),
    );
  }));

it("counts a call also when the database takes no more rows, and after a value that it cannot read", () =>
  within(({ storage: { sql } }) => {
    sql.exec("INSERT INTO meta(key,value) VALUES('outdated_calls','[')");
    const full = new OutdatedCalls(() => {
      throw new Error("limit");
    });
    expect(() => full.program(ana, "cli", NOW)).not.toThrow();
    const object = new OutdatedCalls(() => sql);
    object.program(ana, "cli", NOW);
    expect(object.read("old.example.com", NOW)).toEqual({
      oldPrograms: [{ memberId: "ana", program: "cli", at: NOW }],
      oldAddress: { host: "old.example.com", usedAt: null },
    });
  }));

it("hears it from real calls, and tells it to an owner", () =>
  within(async (_, object) => {
    Object.assign(object, {
      formerHost: "old.example.com",
      releases: async () => new Response("no", { status: 503 }),
    });
    const send = async (path: string, headers: Record<string, string>, host = "kit.example.com", who = ana) =>
      object.fetch!(
        new Request(`https://${host}${path}`, {
          method: path.startsWith("/op/") ? "POST" : "GET",
          headers: { [CALLER_HEADER]: JSON.stringify(who), "content-type": "application/json", ...headers },
          ...(path.startsWith("/op/") && { body: "{}" }),
        }),
      );
    const read = async () =>
      (await (
        await send("/api/installation", { "sec-fetch-site": "same-origin" })
      ).json()) as InstallationRead;
    const id = () => ({ [REQUEST_HEADER]: crypto.randomUUID() });
    // A page of kitshn, a script of somebody, and a program that is new enough.
    await send("/op/state.read", { ...id(), "sec-fetch-site": "same-origin" });
    await send("/op/state.read", {});
    await send("/op/state.read", { ...id(), [CLIENT_HEADER]: `cli/${CLIENT_VERSION}` });
    expect(await read()).toMatchObject({
      oldPrograms: [],
      oldAddress: { host: "old.example.com", usedAt: null },
    });
    await send("/op/state.read", id());
    // A visitor says nothing about the people of this kitshn.
    await send("/public/op/state.read", {}, "old.example.com", caller("everyone", "everyone") as never);
    expect(await read()).toMatchObject({
      oldPrograms: [{ memberId: "ana", program: "cli", at: expect.any(Number) }],
      oldAddress: { usedAt: null },
    });
    await send("/api/state", { "sec-fetch-site": "same-origin" }, "old.example.com");
    expect((await read()).oldAddress).toEqual({ host: "old.example.com", usedAt: expect.any(Number) });
  }));
