import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { connectText, newMachineKey, openJoin, signText } from "@kitshn/core/machine";
import { describe, expect, it } from "vitest";
import {
  deleteCard,
  deleteWire,
  getCard,
  getCfObject,
  getMeta,
  getPluginKv,
  putCard,
  putMember,
  putMeta,
  putPluginKv,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { DAEMON_EXPOSURES_KIND, KEY_CHANGED, placeOfClient } from "../src/v3/kernel/connect.ts";
import { exposureScopeKey } from "../src/v3/kernel/hosts.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { cleanJoins, JOIN_KIND, JOIN_ORPHAN_KIND, RETIRED_KIND } from "../src/v3/kernel/join.ts";
import { markMissing, placements } from "../src/v3/kernel/workload-placement.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import worker, { type FakeAccount, TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

/** "Connect again": another computer takes over the card of a machine (`machine.join` with `placeId`). */

const people = {
  ana: { verifier: "person", externalId: "ana@example.com" },
  bob: { verifier: "person", externalId: "bob@example.com" },
  agent: { verifier: "token", externalId: "agent.access" },
  joiner: { verifier: "person", externalId: "joiner@example.com" },
} as const;
type Who = keyof typeof people;
interface Answer {
  readonly ok: boolean;
  readonly askId?: string;
  readonly data?: Record<string, unknown>;
  readonly error?: string | { readonly code: string; readonly message: string };
}

const send = async (object: string, who: Who | null, path: string, body: unknown, passkeyApp = false) => {
  const response = await worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      method: "POST",
      headers: {
        [TEST_OBJECT_HEADER]: object,
        ...(who === null ? {} : { [TEST_IDENTITY_HEADER]: JSON.stringify({ ...people[who], passkeyApp }) }),
      },
      body: JSON.stringify(body),
    }),
    testEnv,
  );
  return { status: response.status, body: (await response.json()) as Answer };
};
const op = (object: string, who: Who, name: string, input: unknown) =>
  send(object, who, `/op/${name}`, input);
const codeOf = ({ body }: { body: Answer }) => (typeof body.error === "string" ? null : body.error?.code);
const account = <R>(object: string, body: (fake: FakeAccount) => R) =>
  runInDurableObject(stub(object), (instance) => body(instance.account));
const effects = (object: string) =>
  account(object, (fake) => fake.calls.filter((call) => !call.startsWith("GET")));

/** Trades a code with a new key, as `kitshn join` does. */
async function trade(object: string, code: unknown) {
  const { x: publicKey } = await newMachineKey();
  const { status, body } = await send(object, null, "/join/exchange", { code, publicKey });
  const secrets = status === 200 ? await openJoin(String(code), body as never) : null;
  return { status, error: typeof body.error === "string" ? body.error : "", publicKey, secrets };
}

const machineOf = (object: string) =>
  inDb(object, (sql) => {
    const machine = getCard(sql, "mac")?.capabilities.place?.config["machine"];
    if (machine === undefined) throw new Error("the card mac has no machine");
    return machine as Record<string, unknown>;
  });
const acts = (object: string, clientId: string) =>
  inDb(object, (sql) => placeOfClient(loadGraph(sql), clientId)?.placeId ?? null);
const queue = (object: string) =>
  inDb(object, (sql) =>
    Object.fromEntries(
      [
        ...sql.exec<{ scope_key: string; blob: ArrayBuffer }>(
          "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind IN (?, ?)",
          JOIN_ORPHAN_KIND,
          RETIRED_KIND,
        ),
      ].map((row) => [
        row.scope_key,
        (JSON.parse(new TextDecoder().decode(row.blob)) as { kind?: string }).kind ?? "unused",
      ]),
    ),
  );
const codes = (object: string) =>
  inDb(
    object,
    (sql) =>
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM plugin_kv WHERE plugin_kind = ?", JOIN_KIND).one().n,
  );
/** Ends the queue as an alarm at `now` does. */
const clean = (object: string, now = Date.now()) =>
  runInDurableObject(stub(object), (instance, state) =>
    cleanJoins(state.storage.sql, { accountId: "acct", call: instance.account.call }, now),
  );

const old = { clientId: "old.access", serviceTokenId: "st-old", tunnelId: "tun-old" };
const oldKey = { kind: "public", publicKey: "old-key", fingerprint: "SHA256:old", since: 1 };

/**
 * ana owns kitshn; bob has full control of `team`, behind his passkey; the agent controls `team` after ana answers;
 * the joiner may only add machines to `team`. The machine `mac` in `team` runs `app`, and holds a Wire.
 */
async function seed({ reconciler = false } = {}) {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putMeta(sql, "pages_known", "1");
    putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
    for (const [id, who] of Object.entries(people))
      putMember(sql, { id, kind: "leaf", ...who, body: { name: id } });
    putMember(sql, {
      id: "mac-leaf",
      kind: "leaf",
      verifier: "place",
      externalId: "mac",
      body: { name: "Mac" },
    });
    putCard(
      sql,
      card("mac", {
        roomId: "team",
        name: "Mac",
        capabilities: {
          place: { machine: { joinedBy: "joiner", joinedPasskey: false, ...old, key: oldKey } },
        },
      }),
    );
    putCard(
      sql,
      card("app", {
        roomId: "team",
        placeId: "mac",
        capabilities: { workload: { driver: "compose", hostname: "app.example.com" } },
      }),
    );
    putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID }));
    putWire(sql, wire("w-bob", { who: "bob", targetId: "team", needsPasskey: true }));
    putWire(sql, wire("w-agent", { who: "agent", targetId: "team", asks: "ana" }));
    putWire(sql, wire("w-joiner", { who: "joiner", targetId: "team", ops: ["machine.join"] }));
    putWire(sql, wire("w-mac", { who: "mac-leaf", targetKind: "card", targetId: "app", level: "use" }));
  });
  await account(object, (fake) => {
    fake.tunnels.set("tun-old", "kitshn mac");
    fake.connected.add("tun-old");
  });
  // Most tests run the queue themselves, so no alarm runs it between two steps.
  if (!reconciler)
    await runInDurableObject(stub(object), (instance) => {
      (instance as unknown as { scheduleAlarm: () => Promise<void> }).scheduleAlarm = async () => {};
    });
  return object;
}

const again = async (object: string, input: Record<string, unknown> = {}, who: Who = "ana") => {
  const made = await op(object, who, "machine.join", { placeId: "mac", ...input });
  expect(made.body).toMatchObject({ ok: true, data: { placeId: "mac", roomId: "team" } });
  return String(made.body.data?.["token"]);
};

describe("Connect again", () => {
  it("swaps all three credentials in one change and keeps everything else of the card", async () => {
    const object = await seed();
    const before = await inDb(object, (sql) => loadGraph(sql));
    const code = await again(object);
    // The code alone changes nothing: the present computer works until another one uses the code.
    expect(await machineOf(object)).toMatchObject({ ...old, key: oldKey });
    expect(await acts(object, old.clientId)).toBe("mac");

    const joined = await trade(object, code);
    expect(joined.secrets).toMatchObject({
      machineId: "mac",
      clientId: "client-1.access",
      tunnelToken: "tunnel-token",
    });
    expect(await machineOf(object)).toMatchObject({
      clientId: "client-1.access",
      serviceTokenId: "st-1",
      tunnelId: "tun-2",
      key: { kind: "public", publicKey: joined.publicKey },
      // Who joined the machine first decides its hostnames, so a new computer claims no more.
      joinedBy: "joiner",
      joinedPasskey: false,
    });
    const after = await inDb(object, (sql) => loadGraph(sql));
    const rest = (graph: typeof after) => {
      const { place: _place, ...capabilities } = graph.cards.get("mac" as never)!.capabilities;
      return {
        card: { ...graph.cards.get("mac" as never), capabilities },
        app: graph.cards.get("app" as never),
        wires: [...graph.wires.values()],
        members: [...graph.members.values()],
      };
    };
    expect(rest(after)).toEqual(rest(before));
    // The old computer is no one from this change on, also when it was away and comes back later.
    expect(await acts(object, old.clientId)).toBeNull();
    expect(await acts(object, "client-1.access")).toBe("mac");
    expect(await queue(object)).toEqual({ "st-old": "token", "tun-old": "tunnel" });
    // The code works once.
    expect((await trade(object, code)).status).toBe(404);
  });

  it("ends the old service token and tunnel in Cloudflare, and never gives up on them", async () => {
    const object = await seed();
    await trade(object, await again(object));
    const start = (await effects(object)).length;
    await account(object, (fake) => (fake.fail = "old"));
    const now = Date.now();
    for (let tries = 0, at = now; tries < 20; tries += 1, at += 25 * 60 * 60_000) await clean(object, at);
    expect(await queue(object)).toEqual({ "st-old": "token", "tun-old": "tunnel" });

    await account(object, (fake) => {
      fake.fail = null;
      fake.calls.length = start;
    });
    await clean(object, now + 1000 * 24 * 60 * 60_000);
    // The old computer still had its tunnel open, so its token ends first, then its connections, then the tunnel.
    expect((await effects(object)).slice(start).sort()).toEqual(
      [
        "DELETE /accounts/acct/access/service_tokens/st-old",
        "PATCH /accounts/acct/cfd_tunnel/tun-old",
        "DELETE /accounts/acct/cfd_tunnel/tun-old/connections",
        "DELETE /accounts/acct/cfd_tunnel/tun-old",
      ].sort(),
    );
    expect(await queue(object)).toEqual({});
    expect(await account(object, (fake) => [...fake.tunnels.values()])).toEqual([
      expect.stringMatching(/^kitshn mac [0-9a-f]{8}$/),
    ]);
  });

  it("counts a token or a tunnel that is gone already as ended", async () => {
    const object = await seed();
    await trade(object, await again(object));
    await account(object, (fake) => {
      fake.fail = "old";
      fake.failStatus = 404;
    });
    await clean(object);
    expect(await queue(object)).toEqual({});
  });

  it.each(["/access/service_tokens", "POST /accounts/acct/cfd_tunnel", "/token"])(
    "keeps the old computer working when Cloudflare fails at %s, and the code works again",
    async (path) => {
      const object = await seed();
      const code = await again(object);
      if (path === "/access/service_tokens")
        // No token made ahead, so the trade makes it.
        await inDb(object, (sql) => {
          const [row] = sql
            .exec<{ scope_key: string; blob: ArrayBuffer }>(
              "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind='join'",
            )
            .toArray();
          const { token: _token, ...record } = JSON.parse(new TextDecoder().decode(row!.blob)) as Record<
            string,
            unknown
          >;
          putPluginKv(
            sql,
            "join",
            row!.scope_key,
            new TextEncoder().encode(JSON.stringify(record)).buffer as ArrayBuffer,
          );
        });
      await account(object, (fake) => (fake.fail = path));
      expect((await trade(object, code)).status).toBe(502);
      expect(await machineOf(object)).toMatchObject({ ...old, key: oldKey });
      expect(await acts(object, old.clientId)).toBe("mac");
      await account(object, (fake) => (fake.fail = null));
      await clean(object);
      expect(await queue(object)).toEqual({});
      // A failed trade leaves no second tunnel.
      expect(await account(object, (fake) => [...fake.tunnels.keys()])).toEqual(["tun-old"]);
      expect((await trade(object, code)).status).toBe(200);
    },
  );

  it("works again with the same code while Cloudflare still refuses to delete what a failed trade made", async () => {
    const object = await seed();
    const code = await again(object);
    await account(object, (fake) => (fake.fail = "tun-2"));
    expect((await trade(object, code)).status).toBe(502);
    await clean(object);
    expect(await queue(object)).toEqual({ "tun-2": "tunnel" });
    // Each trade gives its tunnel a name of its own, so the one that is still there is in nobody's way.
    expect((await trade(object, code)).status).toBe(200);
    expect(await machineOf(object)).toMatchObject({ tunnelId: "tun-3" });
    await account(object, (fake) => (fake.fail = null));
    await clean(object, Date.now() + 120_000);
    expect(await account(object, (fake) => [...fake.tunnels.keys()])).toEqual(["tun-3"]);
  });

  it("keeps the code in the database during its trade, so a restart in the middle leaves one that works", async () => {
    const object = await seed();
    const code = await again(object);
    let during: number | null = null;
    await account(object, (fake) => {
      fake.during = async (call) => {
        if (call.endsWith("/token")) during = await codes(object);
      };
    });
    expect((await trade(object, code)).status).toBe(200);
    expect(during).toBe(1);
    expect(await codes(object)).toBe(0);
  });

  it("refuses a second computer that sends the same code during the trade", async () => {
    const object = await seed();
    const code = await again(object);
    let second = 0;
    await account(object, (fake) => {
      fake.during = async (call) => {
        if (!call.endsWith("/token")) return;
        fake.during = null;
        second = (await trade(object, code)).status;
      };
    });
    const first = await trade(object, code);
    expect([first.status, second]).toEqual([200, 409]);
    expect(await machineOf(object)).toMatchObject({ key: { publicKey: first.publicKey } });
    expect(await account(object, (fake) => fake.tunnels.size)).toBe(2);
  });

  it("lets the newer code win when the trades of both codes run at the same time", async () => {
    const object = await seed();
    const first = await again(object);
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let later: ReturnType<typeof trade> | null = null;
    await account(object, (fake) => {
      fake.during = async (call) => {
        if (!call.endsWith("/token")) return;
        const second = await again(object);
        fake.during = async (each) => {
          if (!each.endsWith("/token")) return;
          started.resolve();
          await held.promise;
        };
        later = trade(object, second);
        await started.promise;
      };
    });
    const older = await trade(object, first);
    held.resolve();
    const newer = await later!;
    expect([older.status, newer.status]).toEqual([403, 200]);
    expect(await machineOf(object)).toMatchObject({ key: { publicKey: newer.publicKey } });
  });

  it("needs full control of the card: a Wire that only adds machines does not take one over", async () => {
    const object = await seed();
    expect((await op(object, "joiner", "machine.join", { roomId: "team" })).body.ok).toBe(true);
    expect(codeOf(await op(object, "joiner", "machine.join", { placeId: "mac" }))).toBe("refused");
    expect(codeOf(await op(object, "joiner", "machine.join", { placeId: "mac", cutOff: true }))).toBe(
      "refused",
    );
    expect(codeOf(await op(object, "bob", "machine.join", { placeId: "mac" }))).toBe("passkey");
    const passkey = await send(object, "bob", "/op/passkey/machines/join-token", { placeId: "mac" }, true);
    expect(passkey.status).toBe(201);
    expect(await machineOf(object)).toMatchObject(old);
  });

  it("refuses a card that is no machine, and a name or a Room for one that has them", async () => {
    const object = await seed();
    expect(codeOf(await op(object, "ana", "machine.join", { placeId: "app" }))).toBe("not-found");
    for (const input of [
      { placeId: "mac", name: "New" },
      { placeId: "mac", roomId: "team" },
      { cutOff: true },
    ])
      expect(codeOf(await op(object, "ana", "machine.join", input)), JSON.stringify(input)).toBe("invalid");
  });

  it("asks in words that another computer takes the place, and one approval lets one in", async () => {
    const object = await seed();
    const asked = await op(object, "agent", "machine.join", { placeId: "mac" });
    expect(asked.status).toBe(202);
    const askId = asked.body.askId;
    const read = await op(object, "ana", "ask.read", { askId });
    expect(JSON.stringify(read.body)).toContain("let another computer take the place of the machine");
    expect(JSON.stringify(read.body)).toContain("The present computer loses its access when");
    const approve = { askId, answer: "approve", targetScope: "card", opScope: "op" };
    expect((await op(object, "ana", "ask.answer", { ...approve, duration: "1h" })).body.ok).toBe(false);
    expect((await op(object, "ana", "ask.answer", { ...approve, duration: "once" })).body.ok).toBe(true);
    // The approval of a code is no approval of a cut off.
    expect((await op(object, "agent", "machine.join", { placeId: "mac", cutOff: true })).status).toBe(202);
    expect((await trade(object, await again(object, {}, "agent"))).status).toBe(200);
    expect((await op(object, "agent", "machine.join", { placeId: "mac" })).status).toBe(202);
  });

  it.each(["control", "card"] as const)("ends a code when its maker loses the %s", async (lost) => {
    const object = await seed();
    const made = await send(object, "bob", "/op/passkey/machines/join-token", { placeId: "mac" }, true);
    await inDb(object, (sql) => {
      if (lost === "control") deleteWire(sql, "w-bob");
      else {
        deleteCard(sql, "app");
        deleteCard(sql, "mac");
      }
    });
    const refused = await trade(object, made.body.data?.["token"]);
    expect(refused.status).toBe(403);
    expect(refused.error).toContain(lost === "control" ? "no longer controls its machine" : "is gone");
    expect(await account(object, (fake) => [...fake.tunnels.keys()])).toEqual(["tun-old"]);
    expect(await inDb(object, (sql) => getCard(sql, "mac") === null)).toBe(lost === "card");
  });

  it("ends a code when its maker has less than full control at the trade, and asks Cloudflare for nothing", async () => {
    for (const less of [{ level: "view" }, { ops: ["machine.join"] }] as const) {
      const object = await seed();
      const made = await send(object, "bob", "/op/passkey/machines/join-token", { placeId: "mac" }, true);
      await inDb(object, (sql) => {
        deleteWire(sql, "w-bob");
        putWire(sql, wire("w-bob-less", { who: "bob", targetId: "team", ...less }));
      });
      const before = await effects(object);
      expect((await trade(object, made.body.data?.["token"])).status).toBe(403);
      expect(await effects(object)).toEqual(before);
      expect(await machineOf(object)).toMatchObject(old);
    }
  });

  it("ends a code when its maker loses control while Cloudflare makes the credentials", async () => {
    const object = await seed();
    const made = await send(object, "bob", "/op/passkey/machines/join-token", { placeId: "mac" }, true);
    await account(object, (fake) => {
      fake.during = async (call) => {
        if (call.endsWith("/token")) await inDb(object, (sql) => deleteWire(sql, "w-bob"));
      };
    });
    expect((await trade(object, made.body.data?.["token"])).status).toBe(403);
    expect(await machineOf(object)).toMatchObject(old);
    await clean(object);
    expect(await account(object, (fake) => [...fake.tunnels.keys()])).toEqual(["tun-old"]);
  });

  it("ends a code when the timed access of its maker ends while Cloudflare makes the credentials", async () => {
    const object = await seed();
    const made = await send(object, "bob", "/op/passkey/machines/join-token", { placeId: "mac" }, true);
    await account(object, (fake) => {
      fake.during = async (call) => {
        if (!call.endsWith("/token")) return;
        // The request came before this end, and the commit comes after it.
        await inDb(object, (sql) =>
          putWire(
            sql,
            wire("w-bob", { who: "bob", targetId: "team", needsPasskey: true, endsAt: Date.now() + 1 }),
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
      };
    });
    expect((await trade(object, made.body.data?.["token"])).status).toBe(403);
    expect(await machineOf(object)).toMatchObject(old);
  });

  it.each([{ placeId: "mac" }, { roomId: "team" }])(
    "ends a code of %j that no approval made when its maker needs one at the trade",
    async (input) => {
      const object = await seed();
      const made = await send(object, "bob", "/op/passkey/machines/join-token", input, true);
      await inDb(object, (sql) => putWire(sql, wire("w-bob", { who: "bob", targetId: "team", asks: "ana" })));
      const refused = await trade(object, made.body.data?.["token"]);
      expect(refused.status).toBe(403);
      expect(refused.error).toContain("needs an approval now");
      expect(await machineOf(object)).toMatchObject(old);
    },
  );

  it("keeps one code for each machine: a newer one ends the older one, also in the middle of its trade", async () => {
    const object = await seed();
    const first = await again(object);
    const second = await again(object);
    expect((await trade(object, first)).status).toBe(404);

    let third = "";
    await account(object, (fake) => {
      fake.during = async (call) => {
        if (!call.startsWith("POST") || !call.endsWith("/cfd_tunnel")) return;
        fake.during = null;
        third = await again(object);
      };
    });
    const late = await trade(object, second);
    expect(late.status).toBe(403);
    expect(late.error).toContain("newer code");
    expect(await machineOf(object)).toMatchObject(old);
    expect((await trade(object, third)).status).toBe(200);
  });

  it("refuses a code from before another computer joined", async () => {
    const object = await seed();
    const code = await again(object);
    await inDb(object, (sql) =>
      sql.exec(
        "UPDATE card_capabilities SET config=json_set(config,'$.machine.clientId','newer.access') WHERE card_id='mac'",
      ),
    );
    expect((await trade(object, code)).status).toBe(403);
    expect(await acts(object, "newer.access")).toBe("mac");
  });

  it("waits for Resume and keeps the code", async () => {
    const object = await seed();
    const code = await again(object);
    await op(object, "ana", "pause.set", { paused: true });
    const before = await effects(object);
    expect((await trade(object, code)).status).toBe(423);
    expect(await effects(object)).toEqual(before);
    expect(codeOf(await op(object, "ana", "machine.join", { placeId: "mac" }))).toBe("paused");
    await op(object, "ana", "pause.set", { paused: false });
    expect((await trade(object, code)).status).toBe(200);
  });

  it("cuts a computer off during a Pause, and the next one waits for Resume", async () => {
    const object = await seed();
    await op(object, "ana", "pause.set", { paused: true });
    const code = await again(object, { cutOff: true });
    expect(await acts(object, old.clientId)).toBeNull();
    await expect.poll(() => queue(object)).toEqual({});
    expect((await trade(object, code)).status).toBe(423);
    // A caller who needs an approval still waits: a Pause takes no new Asks.
    expect(codeOf(await op(object, "agent", "machine.join", { placeId: "mac", cutOff: true }))).toBe(
      "paused",
    );
    await op(object, "ana", "pause.set", { paused: false });
    expect((await trade(object, code)).status).toBe(200);
  });

  it("cuts a lost computer off at once, and keeps its tunnel for the addresses of the apps", async () => {
    const object = await seed();
    const code = await again(object, { cutOff: true });
    expect(await acts(object, old.clientId)).toBeNull();
    const machine = await machineOf(object);
    expect(machine).toMatchObject({ tunnelId: "tun-old", key: { kind: "waiting" }, joinedBy: "joiner" });
    expect(machine).not.toHaveProperty("clientId");
    expect(machine).not.toHaveProperty("serviceTokenId");
    // The call itself ends them in Cloudflare, before any alarm.
    await expect.poll(() => queue(object)).toEqual({});
    expect(await account(object, (fake) => [[...fake.connected], [...fake.tunnels.keys()]])).toEqual([
      [],
      ["tun-old"],
    ]);
    expect(await effects(object)).toEqual(
      expect.arrayContaining([
        "DELETE /accounts/acct/access/service_tokens/st-old",
        "PATCH /accounts/acct/cfd_tunnel/tun-old",
        "DELETE /accounts/acct/cfd_tunnel/tun-old/connections",
      ]),
    );
    // A second press makes a new code and has nothing left to cut off.
    const next = await again(object, { cutOff: true });
    expect((await trade(object, code)).status).toBe(404);
    expect((await trade(object, next)).status).toBe(200);
    expect(await queue(object)).toMatchObject({ "tun-old": "tunnel" });
  });

  it("takes the cut off computer out of Access and leaves the other visitors of its apps in", async () => {
    const object = await seed({ reconciler: true });
    const policies = () =>
      runInDurableObject(stub(object), (instance) => {
        const calls = instance.cf.calls.filter((call) => call.op === "put" && call.kind === "access_policy");
        return JSON.stringify(calls);
      });
    await inDb(object, (sql) =>
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        exposureScopeKey("mac" as never, "compose"),
        new TextEncoder().encode(
          JSON.stringify([
            { cardId: "app", hostname: "app.example.com", service: { kind: "port", port: 8080 } },
          ]),
        ).buffer as ArrayBuffer,
      ),
    );
    await op(object, "ana", "card.set_data", { cardId: "app", notes: "first" });
    await expect.poll(policies).toContain("st-old");
    await runInDurableObject(stub(object), (instance) => void (instance.cf.calls.length = 0));
    await again(object, { cutOff: true });
    // The policy changes: a frozen one would let the old service token in for as long as Cloudflare keeps it.
    await expect
      .poll(() =>
        inDb(object, (sql) =>
          JSON.stringify(getCfObject(sql, "access_policy", "app:tokens")?.applied ?? null),
        ),
      )
      .not.toContain("st-old");
    expect(
      await inDb(object, (sql) => JSON.stringify(getCfObject(sql, "access_policy", "app:people")?.applied)),
    ).toContain("ana@example.com");
  });

  it("deletes a tunnel that was only locked when the next computer joins during the lock", async () => {
    const object = await seed();
    await account(object, (fake) => (fake.fail = "tun-old"));
    const code = await again(object, { cutOff: true });
    await expect.poll(() => queue(object)).toEqual({ "tun-old": "lock" });
    await account(object, (fake) => {
      fake.fail = null;
      fake.during = async (call) => {
        if (!call.startsWith("PATCH")) return;
        fake.during = null;
        await trade(object, code);
      };
    });
    await clean(object, Date.now() + 120_000);
    expect(await queue(object)).toEqual({ "tun-old": "tunnel" });
  });

  it("lets a machine that waits for a new key from before the update connect again", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      sql.exec(
        `UPDATE card_capabilities SET config=json_set(config,'$.machine.key',json('{"kind":"waiting"}')) WHERE card_id='mac'`,
      ),
    );
    expect((await trade(object, await again(object))).status).toBe(200);
    expect(await acts(object, old.clientId)).toBeNull();
    expect(await machineOf(object)).toMatchObject({ key: { kind: "public" } });
  });

  it("keeps the credentials of a computer apart from unused codes, which an older kitshn forgets after a 404", async () => {
    const object = await seed();
    await trade(object, await again(object));
    const kinds = await inDb(object, (sql) =>
      sql
        .exec<{ plugin_kind: string }>(
          "SELECT plugin_kind FROM plugin_kv WHERE scope_key IN ('st-old', 'tun-old')",
        )
        .toArray()
        .map((row) => row.plugin_kind),
    );
    expect(kinds).toHaveLength(2);
    expect(kinds).not.toContain(JOIN_ORPHAN_KIND);
  });

  it("counts what ran on the old computer as gone, also after the card moved to another machine", async () => {
    const object = await seed();
    const placed = () => inDb(object, (sql) => placements(sql, [getCard(sql, "app")!]).get("app") ?? null);
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("box", {
          roomId: "team",
          name: "Box",
          capabilities: { place: { machine: { clientId: "box.access" } } },
        }),
      );
      putPluginKv(sql, "deploy-place", "app", new TextEncoder().encode("mac").buffer as ArrayBuffer);
      expect(markMissing(sql, "mac" as never, Date.now())).toBe(true);
    });
    expect(await placed()).toMatchObject({ deployed: false, missing: true });
    expect((await op(object, "ana", "card.set_place", { cardId: "app", placeId: "box" })).body.ok).toBe(true);
    // Nothing ran on the other machine yet, so nothing is missing there.
    expect(await placed()).toBeNull();
    expect((await op(object, "ana", "card.set_place", { cardId: "app", placeId: "mac" })).body.ok).toBe(true);
    expect(await placed()).toMatchObject({ deployed: false, missing: true });
  });

  for (const cutOff of [false, true])
    it(`ends the old key at once${cutOff ? " with cut off" : ""}, also for a copy of it that is connected`, async () => {
      const object = await seed();
      // This one takes daemons.
      await runInDurableObject(stub(object), (instance) => {
        instance.offlineZones = true;
        (instance as unknown as { connectOnce: undefined }).connectOnce = undefined;
      });
      const key = await newMachineKey();
      await inDb(object, (sql) => {
        const machine = { ...old, key: { kind: "public", publicKey: key.x, fingerprint: "SHA256:old" } };
        putCard(sql, {
          ...getCard(sql, "mac")!,
          capabilities: { place: { version: 1, grantedBy: null, config: { machine } } },
        } as never);
      });
      const headers = {
        upgrade: "websocket",
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({
          verifier: "token",
          externalId: old.clientId,
          passkeyApp: false,
        }),
      };
      const connect = () =>
        worker.fetch(new Request("https://kit.example.com/connect", { headers }), testEnv);
      /** A computer with the key: Studio itself, or whoever copied it. */
      const computer = async () => {
        const socket = (await connect()).webSocket!;
        const ended = new Promise<number>((done) =>
          socket.addEventListener("close", ({ code }) => done(code)),
        );
        socket.accept();
        const accepted = new Promise<void>((done) =>
          socket.addEventListener("message", async ({ data }) => {
            const message = JSON.parse(String(data)) as { type: string; challenge?: string };
            if (message.type === "accepted") done();
            if (message.type !== "challenge") return;
            const signature = await signText(key, connectText("kit.example.com", "mac", message.challenge!));
            socket.send(JSON.stringify({ type: "answer", signature }));
          }),
        );
        return { accepted, ended };
      };
      const own = await computer();
      await own.accepted;
      // One connection for each machine: the copy takes the place of Studio itself, until somebody connects it again.
      const copy = await computer();
      await copy.accepted;
      expect(await own.ended).toBe(4001);
      const code = await again(object, cutOff ? { cutOff } : {});
      if (!cutOff) expect((await trade(object, code)).status).toBe(200);
      expect(await copy.ended).toBe(KEY_CHANGED);
      // Neither the connection nor a call works with it again.
      expect((await connect()).status).toBe(403);
      const call = await worker.fetch(
        new Request("https://kit.example.com/op/state.read", {
          method: "POST",
          headers: { ...headers, upgrade: "" },
          body: "{}",
        }),
        testEnv,
      );
      expect(call.status).toBe(403);
    });

  it("cannot be undone, so no old computer comes back", async () => {
    const object = await seed();
    await trade(object, await again(object));
    const changeId = await inDb(object, (sql) =>
      String(sql.exec<{ id: number }>("SELECT max(id) AS id FROM changes").one().id),
    );
    expect(codeOf(await op(object, "ana", "change.undo", { changeId }))).toBe("refused");
    expect(await acts(object, old.clientId)).toBeNull();
  });

  it("forgets the update that the old computer got, so the new one gets its own", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putMeta(sql, "daemon-update:mac", JSON.stringify({ release: "3.0.0", id: 1 })),
    );
    await trade(object, await again(object));
    expect(await inDb(object, (sql) => getMeta(sql, "daemon-update:mac"))).toBeNull();
  });

  it("moves the addresses to the new tunnel, also of an app that the new computer does not report, and then new ports", async () => {
    const object = await seed({ reconciler: true });
    // Only a host of the zone counts as an address that a placed card names.
    await runInDurableObject(stub(object), (instance) => {
      const kernel = instance as unknown as { cloudflare(): object | null; cloudflareOnce: object };
      kernel.cloudflareOnce = { ...kernel.cloudflare(), zone: "example.com" };
    });
    const report = (rows: unknown[]) =>
      inDb(object, (sql) =>
        putPluginKv(
          sql,
          DAEMON_EXPOSURES_KIND,
          exposureScopeKey("mac" as never, "compose"),
          new TextEncoder().encode(JSON.stringify(rows)).buffer as ArrayBuffer,
        ),
      );
    const row = (cardId: string, port = 8080) => ({
      cardId,
      hostname: `${cardId}.example.com`,
      service: { kind: "port", port },
    });
    // Nothing ever reports `never`.
    await inDb(object, (sql) => {
      for (const id of ["late", "never"])
        putCard(
          sql,
          card(id, {
            roomId: "team",
            placeId: "mac",
            capabilities: { workload: { driver: "compose", hostname: `${id}.example.com` } },
          }),
        );
    });
    await report([row("app"), row("late")]);
    const reconciled = async (tunnel: string) => {
      await op(object, "ana", "card.set_data", { cardId: "app", notes: crypto.randomUUID() });
      await expect
        .poll(() => inDb(object, (sql) => getCfObject(sql, "tunnel_ingress", tunnel)?.applied ?? null))
        .not.toBeNull();
    };
    await reconciled("tun-old");
    // The plugin of `late` reports nothing now, so only the old tunnel knows how to reach it.
    await report([row("app")]);
    await trade(object, await again(object));
    const { tunnelId } = await machineOf(object);
    await reconciled(String(tunnelId));
    const served = () =>
      inDb(object, (sql) => {
        const applied = getCfObject(sql, "tunnel_ingress", String(tunnelId))?.applied as {
          body: { ingress: { hostname: string; service: string }[] };
        };
        return applied.body.ingress.map((rule) => [rule.hostname, rule.service]);
      });
    const late = ["late.example.com", "http://localhost:8080"];
    expect(await served()).toEqual([["app.example.com", "http://localhost:8080"], late]);
    const recordOf = (host: string) =>
      inDb(object, (sql) => JSON.stringify(getCfObject(sql, "dns", `${host}.example.com`)?.applied ?? null));
    for (const host of ["app", "late"])
      await expect.poll(() => recordOf(host)).toContain(`${String(tunnelId)}.cfargotunnel.com`);
    await expect.poll(() => queue(object)).toEqual({});
    expect(await account(object, (fake) => fake.tunnels.has("tun-old"))).toBe(false);
    // With no address on the old tunnel, kitshn forgets it.
    await expect
      .poll(() => inDb(object, (sql) => getPluginKv(sql, "carried-ingress", String(tunnelId))))
      .toBeNull();

    // The daemon of the new computer gives the app another port (#783).
    await report([row("app", 9090)]);
    await reconciled(String(tunnelId));
    await expect.poll(served).toEqual([["app.example.com", "http://localhost:9090"], late]);
  });
});

describe("a code that one person approved", () => {
  const approved = async (object: string, input: object = { placeId: "mac" }) => {
    const { askId } = (await op(object, "agent", "machine.join", input)).body;
    const answer = { askId, answer: "approve", targetScope: "card", opScope: "op", duration: "once" };
    expect((await op(object, "ana", "ask.answer", answer)).body.ok).toBe(true);
    const made = await op(object, "agent", "machine.join", input);
    expect(made.body.ok).toBe(true);
    return { askId, token: made.body.data?.["token"] };
  };
  const share = (object: string, asks: string) =>
    inDb(object, (sql) => putWire(sql, wire("w-agent", { who: "agent", targetId: "team", asks })));
  const ends: Record<string, (object: string, askId: string | undefined) => unknown> = {
    "the approver of the share changes": (object) => share(object, "bob"),
    "a Pause": async (object) => {
      await op(object, "ana", "pause.set", { paused: true });
      await op(object, "ana", "pause.set", { paused: false });
    },
    "a later request for the same machine": (object) =>
      op(object, "agent", "machine.join", { placeId: "mac" }),
    "the one who asked takes it back": async (object, askId) =>
      expect((await op(object, "agent", "ask.cancel", { askId })).body.ok).toBe(true),
    "the share goes and comes back": async (object) => {
      await op(object, "ana", "wire.delete", { wireId: "w-agent" });
      await share(object, "ana");
    },
  };
  for (const [why, end] of Object.entries(ends))
    it(`ends with: ${why}`, async () => {
      const object = await seed();
      const { token, askId } = await approved(object);
      await end(object, askId);
      expect((await trade(object, token)).status).not.toBe(200);
    });
  it("says whether a computer used it", async () => {
    const object = await seed();
    const { token, askId } = await approved(object);
    const next = async () => (await op(object, "ana", "ask.read", { askId })).body.data?.["next"];
    expect(await next()).toContain("No computer has used the code yet");
    expect((await trade(object, token)).status).toBe(200);
    expect(await next()).toContain("a computer used it");
    expect((await op(object, "agent", "ask.cancel", { askId })).body.ok).toBe(false);
  });
  it("ends with Sign out everywhere, and so does the code of an owner, which waits through a Pause", async () => {
    const object = await seed();
    const { token } = await approved(object);
    const own = async () =>
      (await op(object, "ana", "machine.join", { name: "new", roomId: "team" })).body.data?.["token"];
    const waits = await own();
    await op(object, "ana", "pause.set", { paused: true });
    await op(object, "ana", "pause.set", { paused: false });
    expect((await trade(object, waits)).status).toBe(200);
    const late = await own();
    expect((await send(object, "ana", "/api/sessions/sign-out-all", {})).status).toBe(200);
    expect([(await trade(object, token)).status, (await trade(object, late)).status]).toEqual([404, 404]);
    const entries = await inDb(object, (sql) =>
      sql.exec<{ member: string }>("SELECT member FROM changes WHERE summary='login.sign_out_all'").toArray(),
    );
    expect(entries).toEqual([{ member: "ana" }]);
  });
});
