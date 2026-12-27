// The map checks the shape of each answer that its panels read. So the real answers of this Worker go through the same
// checks here: a field that one side renames fails, and no test has to repeat the answer by hand.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { afterEach, expect, it, vi } from "vitest";
import { putCard, putJob, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { inDb, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

afterEach(() => vi.unstubAllGlobals());

// The types of a browser and of a Worker exclude each other, so TypeScript does not follow this import.
// @ts-expect-error Vite answers it.
const [load] = Object.values(import.meta.glob("../../ui/src/panels/source.ts")) as (() => Promise<unknown>)[];
type Read = (...args: unknown[]) => Promise<unknown>;
const { httpPanelsSource } = (await load!()) as {
  httpPanelsSource: Record<string, Read> & {
    changes: (cardId: null) => Promise<{ id: string }[]>;
    identity: { status: Read };
    apps: { list: Read };
  };
};

const ana = { verifier: "person", externalId: "ana@example.com" };

async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "work", parentRoomId: null, name: "Work" });
    putMember(sql, { id: "ana", kind: "leaf", ...ana, body: { name: "Ana" } } as never);
    putMember(sql, {
      id: "box",
      kind: "leaf",
      verifier: "place",
      externalId: "box",
      body: { name: "box" },
    } as never);
    putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID }));
    putCard(sql, card("box", { roomId: "work", capabilities: { place: {} } }));
    const site = { driver: "site", hostname: "trip.example.com" };
    putCard(sql, card("trip", { roomId: "work", capabilities: { workload: site } }));
    putCard(
      sql,
      card("photo", {
        roomId: "work",
        capabilities: { workload: { driver: "site", hostname: null, file: "photo.jpg", size: 2048 } },
      }),
    );
    putJob(sql, {
      id: "deploy-1",
      placeId: "box",
      cardId: "trip",
      kind: "deploy",
      caller: "ana",
      state: "failed",
      progress: {},
      summary: "no space left",
      createdAt: Date.now(),
      endedAt: Date.now(),
    });
  });
  // The page asks its own origin, signed in with a passkey.
  vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set(TEST_OBJECT_HEADER, object);
    headers.set(TEST_IDENTITY_HEADER, JSON.stringify({ passkeyApp: true, ...ana }));
    const { method = "GET", body = null } = init;
    return worker.fetch(new Request(`https://kit.example.com${path}`, { method, body, headers }), testEnv);
  });
}

/** Each read of a panel that needs no other service. */
const READS = [
  "diagnostics",
  "history",
  "installation",
  "jobs",
  "library",
  "machines",
  "notifications",
  "plugins",
  "push",
  "usage",
] as const;
it.each(READS)("the map takes the answer of %s", async (name) => {
  await seed();
  expect(await httpPanelsSource[name]!({})).toBeTruthy();
});

it("the map takes the other answers, and the lists are not empty", async () => {
  await seed();
  const { changes, changeDetail, jobs, machines, library, notifications, identity, apps } =
    httpPanelsSource as typeof httpPanelsSource & Record<string, Read>;
  await (
    await fetch("/op/card.set_data", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cardId: "trip", notes: "See you there" }),
    })
  ).json();
  const [change] = await changes(null);
  expect(change).toMatchObject({ memberName: "Ana" });
  expect(await changeDetail!(change!.id)).toBeTruthy();
  expect(await jobs!()).toMatchObject([{ id: "deploy-1", callerName: "Ana" }]);
  expect(await machines!()).toMatchObject([{ id: "box", online: false }]);
  expect(await library!()).toMatchObject([
    { id: "photo", look: "file", size: 2048, url: null },
    { id: "trip", look: "site", url: "https://trip.example.com" },
  ]);
  expect(await notifications!()).toMatchObject({ events: [{ kind: "machine" }, { kind: "job" }] });
  expect(await identity.status("confirmed")).toMatchObject({ state: expect.any(String) });
  expect(await apps.list()).toBeTruthy();
});
