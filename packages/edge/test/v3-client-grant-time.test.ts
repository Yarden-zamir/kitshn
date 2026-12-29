// A connection of an app (`client.grant`) while time passes: between its request and the yes, and in the waits of the call.
import { describe, expect, vi } from "vitest";
import { putCard, putMember, putPluginKv, totalChanges } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { Sessions } from "../src/v3/identity/session.ts";
import { clientGrants } from "../src/v3/kernel/client-grants.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/hosts.ts";
import { type Fixture, scenario } from "./two-approvals.ts";

const MINUTE = 60_000;
const MODE = { op: "studio.mcp.full_access", label: "Full access", description: "Can run commands" };
const plugin = (f: Fixture, op: string, input: object) =>
  f.as({ memberId: "studio", plugin: { name: "studio", placeId: "box" } }, op, input) as Promise<any>;
const setUp = (f: Fixture, asks: string | null) => {
  f.unshare();
  putCard(
    f.sql,
    card("home", { roomId: "garden", placeId: "box", capabilities: { "external:studio": {} } as never }),
  );
  putMember(f.sql, { id: "studio", kind: "leaf", verifier: "place", externalId: "box", body: {} } as never);
  const exposures = [{ cardId: "home", hostname: "studio.example.com", service: { kind: "port", port: 80 } }];
  putPluginKv(
    f.sql,
    DAEMON_EXPOSURES_KIND,
    "box/studio",
    new TextEncoder().encode(JSON.stringify(exposures)).buffer as ArrayBuffer,
  );
  f.grant("home", "kim", { id: "sees", targetKind: "card", level: "view" });
  f.grant("garden", "kim", { id: "asks", ...(asks ? { asks } : {}) });
  f.changed();
};
const begin = async (f: Fixture, duration = "7d") => {
  const ref = { connectionId: crypto.randomUUID(), cardId: "home" };
  expect(
    await plugin(f, "client.propose", {
      ...ref,
      initiatorId: "kim",
      clientName: "Orbit",
      redirectHost: "orbit.example",
      returnHost: "studio.example.com",
      returnPath: "/continue",
      modes: [{ ...MODE, level: "control" }],
    }),
  ).toMatchObject({ ok: true });
  const choice = { connectionId: ref.connectionId, cardIds: ["home"], op: MODE.op, duration };
  return {
    preview: async () => (await f.op("kim", "client.preview", choice)).data,
    grant: (review: string) => f.op("kim", "client.grant", { ...choice, review }),
    status: async () => (await plugin(f, "client.status", ref)).data,
    askId: async () =>
      (await f.op("kim", "client.review", { connectionId: ref.connectionId })).data.askId as string,
    ref,
  };
};
const grants = (f: Fixture) =>
  [...clientGrants(f.sql, loadGraph(f.sql), "box" as never, Date.now()).values()].flat();
/** Does something at the end of the wait for the login settings, in the last wait of the call. */
const inTheWait = async (work: () => void, call: () => Promise<unknown>) => {
  const plain = Sessions.prototype.preparePlanning;
  let calls = 0;
  const spy = vi.spyOn(Sessions.prototype, "preparePlanning").mockImplementation(async function (
    this: Sessions,
  ) {
    await plain.call(this);
    if (++calls === 1) work();
  });
  const answer = await call();
  spy.mockRestore();
  return { answer: answer as any, calls };
};

describe("what is old after the wait", () => {
  scenario("a Pause that begins in the wait connects nothing", async (f) => {
    setUp(f, null);
    const app = await begin(f);
    const { decision, review } = await app.preview();
    expect(decision).toBe("run");
    const { answer } = await inTheWait(
      () => f.pause(true),
      () => app.grant(review),
    );
    expect(answer.ok).toBe(false);
    expect(f.sql.exec("SELECT 1 FROM client_connections WHERE state='approved'").toArray()).toEqual([]);
  });
  scenario("ten minutes that end in the wait connect nothing", async (f) => {
    setUp(f, null);
    const app = await begin(f);
    const { review } = await app.preview();
    f.advance(10 * MINUTE - 1000);
    const { answer } = await inTheWait(
      () => f.advance(4000),
      () => app.grant(review),
    );
    expect(answer.ok).toBe(false);
  });
  scenario("access that goes in the wait connects nothing", async (f) => {
    setUp(f, null);
    const app = await begin(f);
    const { review } = await app.preview();
    const { answer } = await inTheWait(
      () => f.sql.exec("DELETE FROM wires WHERE id='asks'"),
      () => app.grant(review),
    );
    expect(answer.ok).toBe(false);
    expect(grants(f)).toEqual([]);
  });
});
describe("the request", () => {
  for (const duration of ["7d", "forever"] as const)
    for (const seconds of [0, 1, 61, 9 * 60])
      scenario(`a yes after ${seconds} s connects ${duration}, once, as the page said`, async (f) => {
        setUp(f, "owner");
        const app = await begin(f, duration);
        const asked = Date.now();
        await app.grant((await app.preview()).review);
        const askId = await app.askId();
        const { text } = (await f.view("owner", askId))!;
        f.advance(seconds * 1000);
        await f.approve("owner", askId);
        for (let n = 0; n < 3; n++) await f.settle();
        const status = await app.status();
        expect(status).toMatchObject({ state: "approved", cardIds: ["home"], op: MODE.op });
        expect(status.endsAt).toBe(duration === "7d" ? asked + 7 * 24 * 60 * MINUTE : null);
        if (duration === "7d")
          expect(text).toContain(new Date(status.endsAt).toISOString().slice(0, 16).replace("T", " "));
        expect(f.requests()).toEqual(["consumed"]);
        expect(grants(f).length).toBe(1);
      });
  scenario("one that its app gave up takes no place for a day", async (f) => {
    setUp(f, "owner");
    for (let n = 0; n < 32; n++) {
      const app = await begin(f);
      expect(await app.grant((await app.preview()).review)).toMatchObject({ ok: true });
      f.advance(11 * MINUTE);
      expect((await app.status()).state).toBe("expired");
    }
    const other = await f.op("kim", "room.rename", { roomId: "garden", name: "Orchard" });
    expect(other).toMatchObject({ askId: expect.any(String) });
  });
  scenario("looks of the app and of the person write nothing", async (f) => {
    setUp(f, "owner");
    const app = await begin(f);
    await app.grant((await app.preview()).review);
    const count = async () => {
      const looks = async () => {
        await app.askId();
        await app.preview();
        return (await app.status()).state;
      };
      // The first look of a login writes, and so does the first call of each operation in a day (UTC).
      await looks();
      const before = totalChanges(f.sql);
      const state = await looks();
      return [state, totalChanges(f.sql) - before];
    };
    const seen = [await count()];
    f.advance(11 * MINUTE);
    seen.push(await count());
    expect(seen.map(([, writes]) => writes)).toEqual([0, 0]);
  });
  scenario("off: the old way, and switched on or off in between", async (f) => {
    setUp(f, "owner");
    f.flags.enabled = false;
    const app = await begin(f);
    await app.grant((await app.preview()).review);
    const askId = await app.askId();
    expect(f.requests()).toEqual([]);
    f.flags.enabled = true;
    const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    await f.op("owner", "ask.answer", yes);
    const first = (await app.status()).state;
    const next = await begin(f);
    await next.grant((await next.preview()).review);
    f.flags.enabled = false;
    const during = (await next.status()).state;
    await plugin(f, "client.disconnect", next.ref);
    const after = (await next.status()).state;
    f.flags.enabled = true;
    const again = await next.askId();
    await f.approve("owner", again).catch(() => {});
    await f.settle();
    expect([first, during, after, (await next.status()).state]).toEqual([
      "approved",
      "pending",
      "denied",
      "denied",
    ]);
  });
});
