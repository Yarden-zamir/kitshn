// An open Inbox follows only the requests of its person.
import type { RoomId } from "@kitshn/core";
import { describe, expect } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { identityTag, inboxShows } from "../src/v3/identity/transport.ts";
import {
  approval,
  disown,
  input,
  owner,
  scenario,
  second,
  type Fixture,
  type Login,
} from "./identity-login.ts";

/** Sam asks, Jo and the owner decide. Kim holds the whole map, and nobody asks them. */
async function start(f: Fixture) {
  putWire(f.sql, { ...owner, id: "second", who: "jo", targetId: "garden", ops: ["room.rename"] });
  await f.grant([second, approval]);
  putMember(f.sql, { kind: "leaf", id: "kim", verifier: "person", externalId: "kim@example.com", body: {} });
  putWire(f.sql, { ...owner, id: "kims", who: "kim" });
  const [sam, jo, kim] = [
    await f.login("sam", true, 9),
    await f.login("jo", true),
    await f.login("kim", true),
  ];
  let count = 0;
  const ask = async (from: Login = sam) => {
    const name = "Name" + ++count;
    return (
      await (await from.op("room.rename", { ...input, name }, undefined, name)).json<{ askId: string }>()
    ).askId;
  };
  const answer = async (who: Login, id: string, action: "approve" | "deny") =>
    expect((await who.post("respond", { response: await who.action(id, action) })).status).toBe(200);
  const heard: Record<string, string[]> = {};
  const follow = async (name: string, who: Login) => {
    const list: string[] = (heard[name] = []);
    (await who.listen()).addEventListener("message", ({ data }) => list.push(String(data)));
  };
  /** Does it, and waits until these Inboxes heard. */
  const tells = async (names: readonly string[], work: () => Promise<unknown>) => {
    for (const list of Object.values(heard)) list.length = 0;
    await work();
    for (const name of names)
      await expect.poll(() => heard[name]).toContainEqual(expect.stringContaining('"type":"changed"'));
  };
  return { sam, jo, kim, ask, answer, heard, follow, tells };
}

describe("an open Inbox", () => {
  scenario("hears of a request from its start to its end, only if it is for its person", async (f) => {
    const { sam, jo, kim, ask, answer, heard, follow, tells } = await start(f);
    for (const [name, who] of Object.entries({ sam, jo, owner: f.admin, kim })) await follow(name, who);
    const all = ["sam", "jo", "owner"];
    let id = "";
    await tells(all, async () => (id = await ask()));
    await tells(all, () => answer(jo, id, "approve"));
    await tells(all, () => answer(f.admin, id, "deny"));
    await tells(all, async () => (id = await ask()));
    await tells(all, () => sam.op("ask.cancel", { askId: id }, undefined, "back"));
    expect(heard["kim"]).toEqual([]);
    // What is for everybody still reaches everybody.
    await tells([...all, "kim"], () => kim.op("room.rename", { roomId: "garden", name: "Meadow" }));
  });

  scenario("hears of a request that it shows and that stops being for its person", async (f) => {
    const { jo, kim, ask, heard, follow, tells } = await start(f);
    const id = await ask();
    await follow("jo", jo);
    await follow("kim", kim);
    expect((await jo.inbox()).map((each) => each.id)).toEqual([id]);
    await kim.inbox();
    f.sql.exec("DELETE FROM wires WHERE who='jo'");
    f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
    // This read finds that it ended. Reads tell nobody, so the next call does.
    await f.admin.inbox();
    expect(f.sql.exec("SELECT closed FROM request_parents").toArray()).toEqual([{ closed: "stale" }]);
    await tells(["jo"], () => f.admin.op("ask.read", { askId: id }));
    expect(heard["kim"]).toEqual([]);
    expect(await jo.inbox()).toEqual([]);
  });

  /** What an open page of these requests shows at its next read. */
  const shows = async (who: Login, ...opened: string[]) => {
    const reply = await who.post("inbox", { opened });
    const { requests } = await reply.json<{ requests: { id: string; state: string }[] }>();
    return opened.map((id) => requests.find((each) => each.id === id)?.state ?? "gone");
  };

  scenario("hears of a change of the map that ends a request, and the others stay open", async (f) => {
    const { sam, jo, ask, heard, follow, tells } = await start(f);
    // Only the owner decides on this one, so it does not rest on the share of Jo.
    putMember(f.sql, {
      kind: "leaf",
      id: "lee",
      verifier: "person",
      externalId: "lee@example.com",
      body: {},
    });
    await f.grant([approval], "lee");
    const lee = await f.login("lee", true, 9);
    const [ends, stays] = [await ask(), await ask(lee)];
    for (const [name, who] of Object.entries({ sam, lee, owner: f.admin })) await follow(name, who);
    expect(await shows(f.admin, ends, stays)).toEqual(["pending", "pending"]);
    await tells(["sam", "lee", "owner"], () => f.admin.op("wire.delete", { wireId: "second" }));
    // The page may join it with others, because it is about no request by itself.
    expect(heard["owner"]).toEqual(['{"type":"changed","map":true}']);
    // One look finds the end of the first, and the second still holds.
    expect(await shows(f.admin, ends, stays)).toEqual(["gone", "pending"]);
    expect(await shows(sam, ends)).toEqual(["stale"]);
    expect(await shows(lee, stays)).toEqual(["pending"]);
    expect(await shows(jo, ends)).toEqual(["gone"]);
    // What is about a request itself does not say that.
    await tells(["owner"], () => lee.op("ask.cancel", { askId: stays }, undefined, "back"));
    expect(heard["owner"]).toContain('{"type":"changed"}');
  });

  scenario("ends with its login once somebody changes the settings for verification", async (f) => {
    const { sam, ask } = await start(f);
    const id = await ask();
    const closed: unknown[] = [];
    for (const who of [sam, f.admin])
      (await who.listen()).addEventListener("close", ({ code }) => closed.push(code));
    expect((await f.admin.op("verification.set", { defaultAgeMs: 3_600_000 })).status).toBe(200);
    await expect.poll(() => closed).toEqual([4001, 4001]);
    expect((await sam.post("inbox", { opened: [id] })).status).toBe(403);
  });

  scenario("reads few rows, also with 30 open requests", async (f) => {
    const { ask } = await start(f);
    const rows = async (work: () => Promise<Response>) => {
      const plain = Object.getOwnPropertyDescriptor(f.state.storage, "sql");
      const { sql: value, cost } = trackSql(f.sql);
      Object.defineProperty(f.state.storage, "sql", { value, configurable: true });
      try {
        const reply = await work();
        expect(reply.status).toBe(200);
        await reply.text();
        return cost().rowsRead;
      } finally {
        if (plain) Object.defineProperty(f.state.storage, "sql", plain);
        else Reflect.deleteProperty(f.state.storage, "sql");
      }
    };
    const change = (name: string) =>
      rows(() => f.admin.op("room.rename", { roomId: "shed", name }, undefined, name));
    const look = () => rows(() => f.admin.post("inbox", {}));
    putRoom(f.sql, { id: "shed" as RoomId, name: "Shed", parentRoomId: null });
    const before = await change("Barn");
    expect(await look()).toBeLessThanOrEqual(120);
    for (const id of ["ada", "ben"]) {
      putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
      await f.grant([approval], id);
      const who = await f.login(id, true, 9);
      for (let n = 0; n < 15; n++) await ask(who);
    }
    expect(await f.admin.inbox()).toHaveLength(30);
    // The map and the settings once, and the rest for each request.
    expect(await look()).toBeLessThanOrEqual(120 + 30 * 18);
    // A change looks at no request.
    expect(await change("Shed")).toBeLessThanOrEqual(before + 5);
  });

  scenario("hears of the other logins of its person", async (f) => {
    const { sam, kim, ask, heard, follow, tells } = await start(f);
    const other = await f.login("sam", false, 9, Date.now() - 60_000);
    const third = await f.login("sam", true, 9, Date.now() - 120_000);
    const id = await ask(other);
    for (const [name, who] of Object.entries({ sam, third, kim })) await follow(name, who);
    await tells(["sam", "third"], () => disown(sam, id));
    expect(heard["kim"]!.length).toBeLessThanOrEqual(1);
  });

  scenario("hears of a request that ends by its time, from the alarm", async (f) => {
    const { jo, kim, ask, heard, follow, tells } = await start(f);
    const id = await ask();
    await follow("jo", jo);
    await follow("kim", kim);
    expect(await jo.inbox()).toHaveLength(1);
    const over = Date.now() - 1;
    f.sql.exec(
      "UPDATE request_parents SET expires_at=?1, frozen=json_set(frozen,'$.expiresAt',?1) WHERE id=?2",
      over,
      id,
    );
    await tells(["jo"], () => f.map.alarm());
    expect(f.sql.exec("SELECT closed FROM request_parents").toArray()).toEqual([{ closed: "expired" }]);
    expect(heard["kim"]).toEqual([]);
  });

  scenario("shows 200 requests, and hears when one of them is taken back", async (f) => {
    const { kim, heard, follow, tells } = await start(f);
    const people = await Promise.all(
      Array.from({ length: 8 }, async (_, n) => {
        const id = "asker" + n;
        const externalId = id + "@example.com";
        putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId, body: {} });
        return id;
      }),
    );
    const last: { who?: Login; id?: string } = {};
    for (const id of people) {
      await f.grant([approval], id);
      const who = await f.login(id, true, 9);
      for (let n = 0; n < 25; n++) {
        const body = { ...input, name: `${id} ${n}` };
        const reply = await who.op("room.rename", body, undefined, `${id}-${n}`);
        last.id = (await reply.json<{ askId: string }>()).askId;
      }
      last.who = who;
    }
    await follow("owner", f.admin);
    await follow("kim", kim);
    expect(await f.admin.inbox()).toHaveLength(200);
    const kept = f.state
      .getWebSockets(identityTag)
      .map((socket) => (socket.deserializeAttachment() as { shown: string[] }).shown.length);
    expect(kept.toSorted((a, b) => a - b)).toEqual([0, 200]);
    await tells(["owner"], () => last.who!.op("ask.cancel", { askId: last.id! }, undefined, "back"));
    expect(heard["kim"]).toEqual([]);
  });

  scenario("hears of every request when it shows too many to keep, or cannot keep them", async (f) => {
    const { jo, kim, ask, follow, tells } = await start(f);
    await follow("jo", jo);
    await follow("kim", kim);
    const sockets = f.state.getWebSockets(identityTag);
    const read = (socket: WebSocket) => socket.deserializeAttachment() as { session: string; shown: unknown };
    const many = Array.from({ length: 301 }, () => crypto.randomUUID());
    const { session } = read(sockets[1]!);
    inboxShows(f.state, session, many);
    expect(sockets.map((socket) => read(socket).shown)).toEqual([[], "all"]);
    await tells(["jo", "kim"], () => ask());
    // A socket that keeps nothing at all never breaks the reading.
    const broken = {
      deserializeAttachment: () => ({ session, shown: [] }),
      serializeAttachment: () => {
        throw new Error("too large");
      },
    };
    const state = { getWebSockets: () => [broken] } as unknown as DurableObjectState;
    expect(() => inboxShows(state, session, many)).not.toThrow();
  });

  scenario("goes on after an update, when its socket is from an older kitshn", async (f) => {
    const { jo, ask, follow, tells } = await start(f);
    await follow("jo", jo);
    const [socket] = f.state.getWebSockets(identityTag);
    const { session } = socket!.deserializeAttachment() as { session: string };
    socket!.serializeAttachment(session);
    await tells(["jo"], () => ask());
  });
});
