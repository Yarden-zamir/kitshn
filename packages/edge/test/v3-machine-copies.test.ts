import { runInDurableObject } from "cloudflare:test";
import { NO_COPIES_HEADER, type CopiesForMachine } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../src/v3/db/store.ts";
import { COPIES_PREFIX } from "../src/v3/kernel/copies.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { cutOffComputer } from "../src/v3/kernel/join.ts";
import { installationId } from "../src/v3/kernel/machine-copies.ts";
import type { InstallationRead } from "../src/v3/shared/reads.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { dev, kernel, type OpBody, person, setPause, v3Env, wire } from "./worker.ts";

/** The one machine that also keeps the copies of kitshn (kernel/machine-copies.ts), through the production Worker. */

const DAY = 24 * 60 * 60_000;
const PATH = "/connect/copies";

beforeEach(async () => {
  stubAccessCerts();
  // The alarm makes its own copy at any moment.
  await runInDurableObject(kernel(), (instance) => {
    vi.spyOn(instance["copies"], "daily").mockResolvedValue();
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await setPause("off");
  await inSql((sql) => {
    store.deleteMeta(sql, "copies_machine");
    store.deleteMeta(sql, "copies_machine_seen");
  });
});

const inSql = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));
/** An op of the owner right after a passkey. */
const owner = async (name: string, input: object = {}) => {
  const response = await dev(`/op/passkey/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await response.json()) as OpBody;
};
const keepOn = async (cardId: string | null) => {
  const answer = await owner("copies.keep_on", { cardId });
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, data: { cardId } });
};
const settings = async () =>
  ((await (await dev("/api/installation")).json()) as InstallationRead).copies.machine;
const summaries = () =>
  inSql((sql) =>
    sql
      .exec<{ summary: string }>("SELECT summary FROM changes ORDER BY rowid DESC LIMIT 5")
      .toArray()
      .map(({ summary }) => summary),
  );
/** kitshn makes another copy only after a change. */
async function newCopy() {
  const room = await owner("room.create", { name: crypto.randomUUID(), parentRoomId: null });
  expect(room).toMatchObject({ ok: true });
  return owner("copies.make");
}
/** The next `copies.ready` of a daemon after `did`. */
type Daemon = Awaited<ReturnType<Awaited<ReturnType<typeof machine>>["daemon"]>>;
const wakes = ({ messages }: Daemon) => messages.filter(({ type }) => type === "copies.ready").length;
const offered = async (box: Awaited<ReturnType<typeof machine>>) => {
  const response = await box.send(PATH);
  return response.status === 200 ? ((await response.json()) as CopiesForMachine) : response.status;
};

/** A connected machine. `computer` is the ID that its daemon gave itself. */
async function connected(id: string, { protocol = "4.11.0", computer = `computer-of-${id}` } = {}) {
  const box = await machine(id);
  const connect = async (named = computer) => {
    const daemon = await box.daemon(protocol);
    const generation = crypto.randomUUID();
    const bootId = crypto.randomUUID();
    daemon.socket.send(
      JSON.stringify({
        type: "status",
        version: "dev",
        os: "linux x64",
        plugins: [],
        generation,
        bootId,
        installation: named,
      }),
    );
    await vi.waitFor(async () => {
      const heard = await runInDurableObject(kernel(), (_, state) =>
        state
          .getWebSockets(`kitshn:place:${id}`)
          .some(
            (socket) => (socket.deserializeAttachment() as { generation?: string }).generation === generation,
          ),
      );
      expect(heard).toBe(true);
    });
    const says = async (copies: object) => {
      const observedAt = Date.now();
      daemon.socket.send(
        JSON.stringify({ type: "session-health", sample: { state: "ready", observedAt }, copies }),
      );
      await vi.waitFor(async () => {
        const said = await runInDurableObject(kernel(), (_, state) =>
          state
            .getWebSockets(`kitshn:place:${id}`)
            .map((socket) => (socket.deserializeAttachment() as { copies?: object }).copies),
        );
        expect(said).toContainEqual(copies);
      });
    };
    return { ...daemon, says };
  };
  return { ...box, connect, daemonNow: await connect() };
}

const digest = async (bytes: ArrayBuffer) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

describe("a machine that keeps the copies of kitshn", () => {
  it("gets with its own login each byte that an owner downloads, once an owner chose it", async () => {
    const box = await connected("keeps-a");
    expect(await offered(box)).toBe(403);
    expect(wakes(box.daemonNow)).toBe(0);
    await keepOn("keeps-a");
    // The choice makes a copy, which holds the choice.
    await vi.waitFor(async () => expect((await offered(box)) as CopiesForMachine).toHaveProperty("copies.0"));
    await vi.waitFor(() => expect(wakes(box.daemonNow)).toBeGreaterThan(0));
    const { data: made } = await owner("copies.make");
    const { copies, installation } = (await offered(box)) as CopiesForMachine;
    expect(installation).toMatch(/^[0-9a-f-]{36}$/);
    expect(copies[0]).toMatchObject({ name: made!["name"], bytes: made!["bytes"] });

    const file = await box.send(`${PATH}/${copies[0]!.name}`);
    expect(file.headers.get("cache-control")).toBe("no-store");
    const bytes = await file.arrayBuffer();
    const download = await dev("/op/passkey/copies.read", {
      method: "POST",
      body: JSON.stringify({ name: made!["name"] }),
    });
    expect(new Uint8Array(bytes)).toEqual(new Uint8Array(await download.arrayBuffer()));
    expect(await digest(bytes)).toBe(copies[0]!.sha256);
    expect(new TextDecoder().decode(bytes)).toContain("copies_machine");

    for (const [path, init, status] of [
      [`${PATH}/2020-01-01T00-00-00-000Z-daily.json`, {}, 404],
      [`${PATH}/..%2Fsecret`, {}, 404],
      [PATH, { method: "POST" }, 405],
    ] as const)
      expect((await box.send(path, init)).status, path).toBe(status);
  });

  it("wakes only the chosen machine: when it connects and when there is a new copy", async () => {
    const box = await connected("wakes-a");
    const other = await connected("wakes-b");
    await keepOn("wakes-a");
    await vi.waitFor(() => expect(wakes(box.daemonNow)).toBeGreaterThan(1));
    const before = wakes(box.daemonNow);
    await newCopy();
    await vi.waitFor(() => expect(wakes(box.daemonNow)).toBe(before + 1));
    const again = await box.connect();
    await vi.waitFor(() => expect(wakes(again)).toBe(1));
    await other.connect();
    expect(wakes(other.daemonNow)).toBe(0);
  });

  it("is woken again by Resume, because no copy leaves during a Pause", async () => {
    const box = await connected("resume-a");
    await keepOn("resume-a");
    await vi.waitFor(() => expect(wakes(box.daemonNow)).toBe(2));
    expect(await owner("pause.set", { paused: true, lockdown: false })).toMatchObject({ ok: true });
    expect(await owner("copies.make")).toMatchObject({ ok: true });
    expect(wakes(box.daemonNow)).toBe(2);
    expect(await owner("pause.set", { paused: false })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(wakes(box.daemonNow)).toBe(3));
  });

  it("gets no message that an older program cannot read, and the owner sees why no copy comes", async () => {
    const box = await connected("older-a", { protocol: "4.11.0" });
    await keepOn("older-a");
    const daemon = await box.daemon("4.10.0");
    daemon.socket.send(
      JSON.stringify({ type: "status", version: "dev", os: "linux x64", plugins: [], bootId: "b" }),
    );
    await owner("copies.make");
    expect(await settings()).toMatchObject({ online: true, problem: "old-program" });
    expect(wakes(daemon)).toBe(0);
  });

  it("hears only of the newest 14 of this kitshn, and of none that it cannot check", async () => {
    const box = await connected("list-a");
    await keepOn("list-a");
    await vi.waitFor(() => expect(wakes(box.daemonNow)).toBe(2));
    const bucket = v3Env.BUCKET!;
    const name = (day: number) => `2030-01-${String(day).padStart(2, "0")}T03-00-00-000Z-daily.json`;
    const sums = { sha256: "a".repeat(64), installation: await inSql(installationId) };
    for (let day = 1; day <= 17; day++)
      // The last ones: a copy from before kitshn kept the sums, and one of a kitshn that was here before a return.
      await bucket.put(
        COPIES_PREFIX + name(day),
        "x",
        day === 16
          ? {}
          : { customMetadata: day === 17 ? { ...sums, installation: crypto.randomUUID() } : sums },
      );
    const { copies } = (await offered(box)) as CopiesForMachine;
    expect(copies.map((copy) => copy.name)).toEqual(Array.from({ length: 14 }, (_, i) => name(15 - i)));
    for (let day = 1; day <= 17; day++) await bucket.delete(COPIES_PREFIX + name(day));
  });

  it("is the only one that learns a name or gets a file, and only while it is chosen", async () => {
    const [box, other] = [await connected("only-a"), await connected("only-b")];
    await keepOn("only-a");
    const { data: made } = await owner("copies.make");
    const refused = async (who: typeof box) => {
      for (const path of [
        PATH,
        `${PATH}/${String(made!["name"])}`,
        `${PATH}/2020-01-01T00-00-00-000Z-daily.json`,
      ]) {
        const answer = await who.send(path);
        expect(answer.status, path).toBe(403);
        expect(await answer.text()).toBe("kitshn has no copies for this login.");
        expect(answer.headers.has(NO_COPIES_HEADER)).toBe(true);
      }
    };
    expect(await offered(box)).toHaveProperty("copies.0.name", made!["name"]);
    // Nobody else makes kitshn look into the bucket either.
    const lists = await runInDurableObject(kernel(), (instance) =>
      vi.spyOn(instance["copies"] as never, "stored"),
    );
    const gets = vi.spyOn(v3Env.BUCKET!, "get");
    await refused(other);
    expect(lists).not.toHaveBeenCalled();
    expect(gets).not.toHaveBeenCalled();
    for (const headers of [
      { "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "owner@example.com" }) },
      { "cf-access-jwt-assertion": await accessToken("agent-aud", { common_name: "somebody.access" }) },
    ]) {
      const answer = await worker.fetch(new Request(`https://kit.example.com${PATH}`, { headers }), v3Env);
      expect([401, 403]).toContain(answer.status);
    }

    // Another machine, during a Pause, and none.
    await setPause("pause");
    await refused(box);
    await setPause("off");
    await keepOn("only-b");
    await refused(box);
    expect(await offered(other)).toHaveProperty("copies.0");
    await keepOn(null);
    await refused(other);
    expect(await settings()).toBeNull();
    // Stop takes nothing away.
    const left = await v3Env.BUCKET!.head(`${COPIES_PREFIX}${String(made!["name"])}`);
    expect(left).not.toBeNull();
  });

  it("gets nothing more in the middle of a request when an owner stops it", async () => {
    const box = await connected("stops-a");
    await keepOn("stops-a");
    const { data: made } = await owner("copies.make");
    const bucket = v3Env.BUCKET!;
    const get = bucket.get.bind(bucket);
    const env = {
      ...v3Env,
      BUCKET: {
        get: async (key: string) => {
          const object = await get(key);
          await keepOn(null);
          return object;
        },
      } as unknown as R2Bucket,
    };
    const headers = {
      "cf-access-jwt-assertion": await accessToken("connect-aud", { common_name: `${box.id}.access` }),
    };
    const answer = await worker.fetch(
      new Request(`https://kit.example.com${PATH}/${String(made!["name"])}`, { headers }),
      env,
    );
    expect(answer.status).toBe(403);
  });

  it("gets nothing after a cut off or as another computer, and goes on as the same one after Connect again", async () => {
    const box = await connected("again-a");
    await keepOn("again-a");
    expect(await offered(box)).toHaveProperty("copies");
    const served = (clientId: string) =>
      runInDurableObject(kernel(), (instance) => instance["copies"].servesMachine(clientId));
    /** What "Connect again" leaves: the same card with another login. Then `computer` connects. */
    const joined = async (
      clientId: string,
      computer: string,
      key: Record<string, string | number> = { kind: "public", publicKey: "k", fingerprint: "f" },
    ) => {
      await inSql((sql) => {
        const card = store.getCard(sql, "again-a")!;
        const place = card.capabilities.place!;
        const config = place.config as { machine: object };
        store.putCard(sql, {
          ...card,
          capabilities: {
            ...card.capabilities,
            place: {
              ...place,
              config: {
                ...config,
                machine: {
                  ...config.machine,
                  clientId,
                  key,
                },
              },
            },
          },
        });
      });
      expect(await served(clientId)).toBe(false);
      await runInDurableObject(kernel(), (instance) =>
        instance["copies"].machineConnected("again-a" as never, computer),
      );
      return served(clientId);
    };
    expect(await joined("second.access", "computer-of-again-a")).toBe(true);
    expect(await served("again-a.access")).toBe(false);
    expect(await joined("third.access", "another-computer")).toBe(false);
    expect(await settings()).toMatchObject({ name: "again-a", problem: "other-computer" });
    expect(await joined("fourth.access", "computer-of-again-a")).toBe(true);
    // A token without a key is no machine.
    expect(await joined("fifth.access", "computer-of-again-a", { kind: "waiting", since: 1 })).toBe(false);
    expect(await joined("fourth.access", "computer-of-again-a")).toBe(true);
    await inSql((sql) =>
      cutOffComputer(sql, loadGraph(sql), "again-a" as never, "again-a" as never, Date.now()),
    );
    expect(await served("fourth.access")).toBe(false);
    expect(await settings()).toMatchObject({ problem: "cut-off" });
  });

  it("names everybody who can run commands there, also behind a group, a passkey or an approval", async () => {
    await connected("read-a");
    await connected("read-old", { protocol: "4.10.0" });
    await machine("read-off");
    const [ana, sam, viewer, asks] = [
      await person("ana@example.com"),
      await person("sam@example.com"),
      await person("viewer@example.com"),
      await person("asks@example.com"),
    ];
    await wire("read-a", ana, "control", ["exec.*"]);
    await wire("read-a", viewer, "use");
    // A share of one other operation runs no command.
    await wire("read-a", viewer, "control", ["jobs.list"]);
    await inSql((sql) => {
      store.putMember(sql, { id: "crew", kind: "set", body: { name: "Crew" } });
      store.addMemberEdge(sql, "crew", sam);
      const grant = { targetKind: "card", targetId: "read-a", level: "control", endsAt: null } as const;
      store.putWire(sql, {
        ...grant,
        id: "read-crew",
        who: "crew",
        ops: ["exec.run"],
        needsPasskey: true,
        asks: null,
      });
      store.putWire(sql, { ...grant, id: "read-asks", who: asks, ops: null, needsPasskey: false, asks: sam });
      store.putWire(sql, {
        ...grant,
        id: "read-over",
        who: viewer,
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: Date.now() - 1,
      });
    });
    const answer = await dev("/op/copies.machines", { method: "POST", body: "{}" });
    const { machines } = ((await answer.json()) as OpBody).data as {
      machines: { cardId: string; cannot: string | null; readers: { name: string }[] }[];
    };
    const found = (id: string) => machines.find(({ cardId }) => cardId === id)!;
    expect(found("read-a").readers).toEqual(
      expect.arrayContaining([
        { name: "ana", kind: "member", asks: false },
        { name: "asks", kind: "member", asks: true },
        { name: "Crew", kind: "group", asks: false },
        { name: "Owner", kind: "member", asks: false },
      ]),
    );
    expect(found("read-a").readers.map(({ name }) => name)).not.toContain("viewer");
    expect(found("read-a").cannot).toBeNull();
    expect(found("read-old").cannot).toBe("old-program");
    expect(found("read-off").cannot).toBe("offline");
    expect(await owner("copies.keep_on", { cardId: "read-old" })).toMatchObject({
      ok: false,
      error: { message: "kitshn on read-old is too old for this. Update it first." },
    });
    expect(await owner("copies.keep_on", { cardId: "read-off" })).toMatchObject({
      ok: false,
      error: { code: "offline" },
    });
    expect(await owner("copies.keep_on", { cardId: "groceries" })).toMatchObject({
      ok: false,
      error: { code: "not-found" },
    });
    expect(await settings()).toBeNull();
  });

  it("stands in History, and says what lies there and what is missing without a row for each report", async () => {
    const box = await connected("says-a");
    const told = await runInDurableObject(kernel(), (instance) =>
      vi.spyOn(instance["copies"]["source"], "tellOwners"),
    );
    await keepOn("says-a");
    expect(told.mock.lastCall?.[1]).toBe("keeps the copies of this kitshn on says-a");
    expect((await summaries()).some((text) => text === "Keeps the copies of this kitshn on says-a")).toBe(
      true,
    );
    expect(await settings()).toMatchObject({ cardId: "says-a", online: true, looked: false, newest: null });
    // The copy that the choice makes is there before this one.
    await vi.waitFor(() => expect(wakes(box.daemonNow)).toBe(2));
    await owner("copies.make");
    const { copies } = (await offered(box)) as CopiesForMachine;
    const folder = "~/.local/share/kitshn-copies/x";
    await box.daemonNow.says({ newest: copies[0]!.name, folder, problem: null });
    await vi.waitFor(async () =>
      expect(await settings()).toMatchObject({ looked: true, folder, lacksSince: null, problem: null }),
    );
    // The same row with other spaces: a report that writes it again takes them away.
    const seen = () => inSql((sql) => store.getMeta(sql, "copies_machine_seen"));
    const spaced = JSON.stringify(JSON.parse((await seen())!), null, 1);
    await inSql((sql) => store.putMeta(sql, "copies_machine_seen", spaced));
    for (let i = 0; i < 3; i++) await box.daemonNow.says({ newest: copies[0]!.name, folder, problem: null });
    // Also when it looked again and found the same.
    await runInDurableObject(kernel(), (instance) => {
      instance["copies"].wakeMachine();
    });
    await box.daemonNow.says({ newest: copies[0]!.name, folder, problem: null });
    expect(await seen()).toBe(spaced);

    // The next copies do not arrive. The first of them counts.
    const first = Number((await newCopy()).data!["at"]);
    await newCopy();
    await box.daemonNow.says({ newest: copies[0]!.name, folder, problem: "disk-full" });
    await vi.waitFor(async () =>
      expect(await settings()).toMatchObject({ problem: "disk-full", lacksSince: first }),
    );
    await setPause("pause");
    expect(await settings()).toMatchObject({ lacksSince: null });
    await setPause("off");
    // It cannot read its folder now, which says nothing about the files.
    await box.daemonNow.says({ problem: "folder" });
    expect(await settings()).toMatchObject({ problem: "folder", folder, lacksSince: first });
    expect(Date.now() - first).toBeLessThan(DAY);
    await keepOn(null);
    expect(told.mock.lastCall?.[1]).toBe("stopped keeping the copies of this kitshn on says-a");
    expect(
      (await summaries()).some((text) => text === "Stopped keeping the copies of this kitshn on says-a"),
    ).toBe(true);
  });
});
