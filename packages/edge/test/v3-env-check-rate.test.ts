// How often an open page reads the env of the apps (`stores.check`). kitshn once made 80,490 of these calls in a day, most
// of the free day of Cloudflare, because each change of the map read them again. Here the real kernel lives through an
// hour with a change every 20 seconds, and after each one two open pages decide with the code of the page.
import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID, buildGraph } from "@kitshn/core";
import { connectText, newMachineKey, signText } from "@kitshn/core/machine";
import { afterEach, expect, it, vi } from "vitest";
import { decodeState, graphOf } from "../../ui/src/lib/state.ts";
import { envInputs, fullBudget, takeRead } from "../../ui/src/rooms/env-inputs.ts";
import { getCard, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const ana = { verifier: "person", externalId: "ana@example.com" };
const bob = { verifier: "person", externalId: "bob@example.com" };
const shop = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
const MAC = { verifier: "token", externalId: "mac.access" };
type Who = Readonly<Record<string, unknown>>;

const fetchAs = (object: string, who: Who, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
async function op(object: string, who: Who, name: string, input: unknown) {
  const response = await fetchAs(object, who, `/op/${name}`, { method: "POST", body: JSON.stringify(input) });
  const answer = (await response.json()) as { ok: boolean };
  if (!answer.ok) throw new Error(`${name}: ${JSON.stringify(answer)}`);
}

const ENV = {
  DB: { kind: "secret", minLength: 8 },
  MAX: { kind: "value", type: "int", min: 1, max: 9 },
};
/** What a deploy of the repository stores: the recipe of both apps, with the commit that made it. */
const deploy = (object: string, commit: string, env: object = ENV) =>
  op(object, shop, "deploy.recipe_save", {
    source: { commit, sha256: "a".repeat(64) },
    inputs: {
      zone: "example.com",
      zones: ["example.com"],
      repo: { owner: "acme", name: "shop", slug: "shop" },
    },
    apps: Object.fromEntries(
      ["web", "api"].map((id) => [
        id,
        { compose: { file: "compose.yml", hostname: `${id}.example.com` }, env },
      ]),
    ),
    cards: { web: "web", api: "api" },
  });
/** What the machine reports after a deploy: the new release on the card. */
const release = (object: string, id: string, tag: string) =>
  inDb(object, (sql) => {
    const { capabilities } = getCard(sql, id)!;
    const config = { ...(capabilities.workload?.config as object), status: "online", release: tag };
    putCard(sql, {
      ...getCard(sql, id)!,
      capabilities: { ...capabilities, workload: { version: 1, grantedBy: null, config } },
    } as never);
  });

async function saveTiles(object: string, n: number) {
  const { screens } = decodeState(await (await fetchAs(object, ana, "/api/state")).json());
  const body = { screen: screens![0]!.id, tiles: { rooms: { shelf: { x: n, y: 0, cols: 3 } } } };
  const answer = await fetchAs(object, ana, "/api/layout", { method: "PUT", body: JSON.stringify(body) });
  if (!answer.ok) throw new Error(`the tiles: ${await answer.text()}`);
}

/** ana owns kitshn. bob views the Room "Apps" with both apps and their values. The machine `mac` runs them. */
async function seed() {
  const object = crypto.randomUUID();
  const key = await newMachineKey();
  await runInDurableObject(stub(object), (instance) => {
    instance.offlineZones = true;
    (instance as unknown as { connectOnce: undefined }).connectOnce = undefined;
  });
  await inDb(object, (sql) => {
    for (const id of ["apps", "shelf", "attic", "deployments"])
      putRoom(sql, { id, parentRoomId: null, name: id });
    for (const [id, who] of Object.entries({ ana, bob }))
      putMember(sql, { id, kind: "leaf", ...who, body: { name: id } });
    putMember(sql, {
      id: "repo",
      kind: "leaf",
      verifier: "repo",
      externalId: "acme/shop",
      body: { name: "shop" },
    });
    putMember(sql, {
      id: "mac-leaf",
      kind: "leaf",
      verifier: "place",
      externalId: "mac",
      body: { name: "Mac" },
    });
    const machine = {
      clientId: MAC.externalId,
      serviceTokenId: "st-mac",
      tunnelId: "tun-mac",
      key: { kind: "public", publicKey: key.x, fingerprint: "SHA256:mac", since: 1 },
    };
    putCard(sql, card("mac", { roomId: "shelf", capabilities: { place: { machine } } }));
    for (const id of ["web", "api"]) {
      putCard(
        sql,
        card(id, { roomId: "apps", placeId: "mac", capabilities: { workload: { driver: "compose" } } }),
      );
      putCard(sql, card(`${id}-secrets`, { roomId: "apps", capabilities: { values_meta: {} } }));
      putWire(sql, wire(`w-repo-${id}`, { targetKind: "card", targetId: id, who: "repo" }));
    }
    putCard(sql, card("vals", { roomId: "apps", capabilities: { values_meta: {} } }));
    putCard(sql, card("tokens", { roomId: "attic", capabilities: { values_meta: {} } }));
    for (let i = 0; i < 6; i += 1) putCard(sql, card(`note-${i}`, { roomId: "shelf" }));
    putWire(sql, wire("w-ana", { targetId: KITSHN_ROOM_ID, who: "ana" }));
    putWire(sql, wire("w-bob", { targetId: "apps", who: "bob", level: "view" }));
  });
  await deploy(object, "first");
  for (const id of ["web", "api"]) {
    await op(object, ana, "secrets.set", {
      cardId: `${id}-secrets`,
      key: "DB",
      value: "long-enough",
      preview: false,
    });
    await op(object, ana, "stores.set_bindings", { cardId: id, bindings: { stores: ["vals"] } });
  }
  await op(object, ana, "values.set", { cardId: "vals", key: "MAX", value: "4", preview: false });
  /** The daemon of the machine, over its real socket. */
  const connect = async () => {
    const response = await fetchAs(object, MAC, "/connect", { headers: { upgrade: "websocket" } });
    const socket = response.webSocket!;
    socket.accept();
    await new Promise<void>((done) =>
      socket.addEventListener("message", async ({ data }) => {
        const message = JSON.parse(String(data)) as { type: string; challenge?: string };
        if (message.type === "accepted") done();
        if (message.type !== "challenge") return;
        const signature = await signText(key, connectText("kit.example.com", "mac", message.challenge!));
        socket.send(JSON.stringify({ type: "answer", signature }));
      }),
    );
    return socket;
  };
  return { object, connect };
}

/** An open page: it loads the map after each change, and reads the env when the inputs of the answer changed. */
function page(object: string, who: Who) {
  let key: string | null = null;
  let budget = fullBudget(Date.now());
  const agents = new Set<string>();
  const reads: string[] = [];
  return {
    reads,
    agents,
    async load(why: string) {
      const response = await fetchAs(object, who, "/api/state");
      const state = decodeState(await response.json());
      agents.add(String(state.connections?.["mac"]?.agent));
      const graph = buildGraph(graphOf(state));
      const { recipeCards, storesRevision, viewer } = state;
      const next = envInputs(graph, { viewer, recipeCards, storesRevision }, Date.now());
      if (next.cardIds.length === 0) throw new Error("no app to check");
      if (next.key === key) return;
      // As `useEnvChecks` does. Its timer reads later what this one leaves out, here at the next change.
      const { budget: left, wait } = takeRead(budget, Date.now());
      if (wait > 0) return;
      budget = left;
      key = next.key;
      reads.push(why);
    },
  };
}

const HOUR = 3_600_000;
const EVERY = 20_000;
afterEach(() => vi.useRealTimers());

/** Lives through an hour. `change(n)` does change number n and names it. */
async function hour(object: string, change: (n: number) => Promise<string>) {
  const pages = [page(object, ana), page(object, bob)];
  for (const each of pages) await each.load("the page opens");
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let n = 1; n <= HOUR / EVERY; n += 1) {
    vi.setSystemTime(Date.now() + EVERY);
    const why = await change(n);
    await Promise.all(pages.map((each) => each.load(why)));
  }
  return pages;
}

it("reads the env a handful of times in an hour of deploys, moves and a machine that comes and goes", async () => {
  const { object, connect } = await seed();
  let socket: Awaited<ReturnType<typeof connect>> | null = null;
  const pages = await hour(object, async (n) => {
    // The two changes that really change an answer.
    if (n === 60) {
      await op(object, ana, "values.set", { cardId: "vals", key: "MAX", value: "7", preview: false });
      return "a new value";
    }
    if (n === 120) {
      await deploy(object, "more-env", { ...ENV, MAIL: { kind: "secret" } });
      return "a deploy with another key";
    }
    switch (n % 6) {
      case 0:
        await deploy(object, `commit-${n}`, n > 120 ? { ...ENV, MAIL: { kind: "secret" } } : ENV);
        return "a deploy";
      case 1:
        await release(object, n % 12 === 1 ? "web" : "api", `r${n}`);
        return "a new release";
      case 2:
        if (socket === null) socket = await connect();
        else {
          socket.close();
          socket = null;
        }
        return "the machine";
      case 3: {
        const cardId = `note-${Math.floor(n / 6) % 6}`;
        await op(object, ana, "card.move", { cardId, toRoomId: Math.floor(n / 36) % 2 ? "shelf" : "attic" });
        return "a move";
      }
      case 4:
        await op(object, ana, "room.create", { name: `Room ${n}`, parentRoomId: null });
        return "a new Room";
      default:
        await saveTiles(object, n);
        return "the tiles";
    }
  });
  // A daemon that names no version counts as an old one.
  expect(pages.map(({ agents }) => [...agents].sort())[0]).toEqual(["disconnected", "legacy"]);
  for (const { reads } of pages)
    expect(reads).toEqual(["the page opens", "a new value", "a deploy with another key"]);
}, 60_000);

it("does not read again for a key that no app reads", async () => {
  const { object } = await seed();
  const pages = await hour(object, async (n) => {
    await op(object, ana, "secrets.set", {
      cardId: "tokens",
      key: "CI",
      value: `token-${n}`,
      preview: false,
    });
    return "a key that no app reads";
  });
  for (const { reads } of pages) expect(reads).toEqual(["the page opens"]);
}, 60_000);

it("reads at most nine times in an hour in which a workflow writes a key of an app all the time", async () => {
  const { object } = await seed();
  const pages = await hour(object, async (n) => {
    await op(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "DB",
      value: `another-${n}`,
      preview: false,
    });
    return "a key of an app";
  });
  for (const { reads } of pages) expect(reads).toHaveLength(9);
}, 60_000);
