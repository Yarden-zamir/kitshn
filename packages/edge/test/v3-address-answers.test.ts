// Whoever may not use a domain reads the same for each address that cannot work without it, whether kitshn has the domain,
// could add it or never heard of it: the answer, `ask.read` and the page of their own request. `card.set_capability` and
// `card.create` take an outside address for anything but a Site at Cloudflare, so there the answer differs (guide).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { makeDefaultShares } from "../src/v3/kernel/default-shares.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { ACCOUNT, GARDEN, fakeAccount } from "./cloudflare-account.ts";
import { manifestOf } from "./site.ts";
import { type Answer, type Fixture, FILES, fixture, settings } from "./two-approvals.ts";

Object.assign(settings, {
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  CLOUDFLARE_ZONE_ID: "c".repeat(32),
});
const HIDDEN = { ...GARDEN, name: "hidden.example", id: "d".repeat(32) };
const NAMES = [HIDDEN.name, GARDEN.name, "nothing.example"];

const service = (f: Fixture, name: string, more: object) => {
  f.awake.add("box");
  vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
  const workload = { driver: "service", hostnames: ["app.example.com"] };
  putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities: { workload } }));
  f.sites.plugins = [
    {
      plugin: "service",
      version: "3.0.0",
      external: false,
      capability: { workload: ["service"] },
      ops: [
        { name: "service.publish", mode: "session", level: "control" },
        { name: "service.apply", mode: "call", level: "control" },
      ],
    },
  ];
  f.restart();
  f.changed();
  return f.op("bot", name, { cardId: "app", command: ["./run"], ...more });
};
const SOURCE = (f: Fixture) => ({
  files: { count: 1, digest: "a".repeat(64) },
  envNames: [],
  key: f.thumbprint,
});
const worker = (f: Fixture, hostnames: readonly string[]) => {
  const workload = { driver: "cf-worker", script: "worker", hostnames: ["w.example.com"] };
  putCard(f.sql, card("worker", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
  f.changed();
  return f.op("bot", "cf-app.deploy", { cardId: "worker", module: "export default 1", hostnames });
};
const ensure = { key: "k", claim: { repo: "acme/new" }, suggest: { room: "Garden" } };
const CALLS: Readonly<Record<string, (f: Fixture, host: string) => Promise<Answer>>> = {
  "card.set_capability of a Site": (f, hostname) =>
    f.op("bot", "card.set_capability", {
      cardId: "site",
      capability: "workload",
      config: { driver: "site", hostname },
    }),
  "card.create of a Site": (f, hostname) =>
    f.op("bot", "card.create", {
      name: "x",
      roomId: "garden",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname } },
    }),
  "card.create of a page with files": async (f, hostname) => {
    const files = (await manifestOf(FILES)).files;
    const siteDrop = { requestId: crypto.randomUUID(), source: "folder", hostname, files };
    return f.op("bot", "card.create", {
      name: "x",
      roomId: "garden",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: null, name: "x" } },
      siteDrop,
    });
  },
  // The files of an open page change, and its address does not.
  "release.revise": async (f, hostname) => {
    const files = (await manifestOf(FILES)).files;
    const drop = { source: "folder", hostname: null, files };
    const requestId = crypto.randomUUID();
    await f.op("bot", "card.create", {
      name: "x",
      roomId: "garden",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: null, name: "x" } },
      siteDrop: { ...drop, requestId },
    });
    const siteDrop = { ...drop, hostname, requestId: crypto.randomUUID() };
    return f.op("bot", "release.revise", { requestId, siteDrop });
  },
  "release.deploy": async (f, host) =>
    f.op("bot", "release.deploy", {
      cardId: "site",
      manifest: await manifestOf(FILES, { hostnames: [host] }),
    }),
  "cf-app.deploy": (f, host) => worker(f, [host]),
  "deploy.start": (f, host) => {
    f.awake.add("box");
    f.changed();
    return f.deployApp("a", {}, { hostnames: [host] });
  },
  "service.apply": (f, host) => service(f, "service.apply", { hostnames: [host] }),
  "service.publish": (f, host) => service(f, "service.publish", { ...SOURCE(f), hostnames: [host] }),
  "deploy.preview_ensure": (f, hostname) =>
    f.op("bot", "deploy.preview_ensure", { cardId: "app", pr: 5, hostname }),
  "deploy.ensure_card": (f, host) =>
    f.op("bot", "deploy.ensure_card", { ...ensure, driver: "cf-worker", hostnames: [host] }),
};
/** Those that take several addresses in one call. */
const PAIRS: Readonly<Record<string, (f: Fixture, hostnames: readonly string[]) => Promise<Answer>>> = {
  "card.set_capability of a Site": (f, hostnames) =>
    f.op("bot", "card.set_capability", {
      cardId: "site",
      capability: "workload",
      config: { driver: "site", hostnames },
    }),
  "release.deploy": async (f, hostnames) =>
    f.op("bot", "release.deploy", { cardId: "site", manifest: await manifestOf(FILES, { hostnames }) }),
  "cf-app.deploy": (f, hostnames) => worker(f, hostnames),
  "deploy.start": (f, hostnames) => {
    f.awake.add("box");
    f.changed();
    return f.deployApp("a", {}, { hostnames });
  },
  "service.apply": (f, hostnames) => service(f, "service.apply", { hostnames }),
  "service.publish": (f, hostnames) => service(f, "service.publish", { ...SOURCE(f), hostnames }),
  "deploy.ensure_card": (f, hostnames) =>
    f.op("bot", "deploy.ensure_card", { ...ensure, driver: "cf-worker", hostnames }),
};
const share = (f: Fixture, targetId: string, asks: string | null) =>
  putWire(f.sql, {
    id: "bot-" + targetId,
    who: "bot",
    targetKind: "room",
    targetId,
    level: "control",
    ops: null,
    needsPasskey: false,
    asks,
    endsAt: null,
  });
async function start(state: DurableObjectState, combined: boolean) {
  const f = await fixture(state);
  fakeAccount(settings.KITSHN_HOST, settings.KITSHN_VERSION).status.zones = [GARDEN, HIDDEN];
  f.flags.enabled = combined;
  makeDefaultShares(f.sql, Date.now());
  f.changed();
  expect((await f.op("owner", "domains.add", { name: HIDDEN.name })).ok).toBe(true);
  return f;
}
const inside = (combined: boolean, scenario: (f: Fixture) => Promise<void>) =>
  runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), async (_, state) =>
    scenario(await start(state, combined)),
  );
const zone = (f: Fixture, who: string, asks: string | null) => {
  f.grant("zone-hidden_example", who, { id: "zone-" + who, targetKind: "card", level: "use", asks });
  f.changed();
};
const PAGE = "card.create of a page with files";
const HOST = "shop." + HIDDEN.name;
/** What the agent reads about each name, without the name. */
async function told(
  combined: boolean,
  shares: string,
  call: (f: Fixture, host: string) => Promise<Answer>,
): Promise<ReadonlySet<string>> {
  const all = new Set<string>();
  for (const name of NAMES)
    await runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (_, state) => {
        const f = await start(state, combined);
        // The fixture has one that asks two people for the Room.
        if (shares !== "asks two people") f.unshare();
        if (shares === "asks nobody" || shares === "asks jo" || shares === "asks owner")
          for (const id of ["garden", "shed"])
            share(f, id, shares === "asks nobody" ? null : shares.slice("asks ".length));
        f.changed();
        const answer = await call(f, "shop." + name);
        const { askId } = answer;
        const read = askId ? (await f.op("bot", "ask.read", { askId })).data : null;
        const page = askId ? await (await f.page("bot", askId)).text() : null;
        const said = [answer, read, page].map((each) =>
          typeof each === "string" ? each : JSON.stringify(each),
        );
        all.add(
          said
            .join("\n")
            .replaceAll(askId ?? "none", "ID")
            .replaceAll(name, "NAME")
            .replaceAll(name.replaceAll(".", "_"), "CARD")
            .replaceAll(/\d{13}/g, "TIME"),
        );
      },
    );
  return all;
}

describe.each([
  ["with combined approvals", true],
  ["without combined approvals", false],
])("%s", (_name, combined) => {
  describe.each(["asks nobody", "asks jo", "asks owner", "asks two people", "none"])(
    "a caller whose share: %s",
    (shares) => {
      it.each(Object.keys(CALLS))("%s says the same for every domain", async (name) => {
        const all = await told(combined, shares, CALLS[name]!);
        expect([...all].slice(1), [...all][0]).toEqual([]);
        // Nothing that they read names the card of a domain.
        expect([...all][0]).not.toContain("CARD");
      });
    },
  );

  // With two addresses, neither the one that it names nor the kind of answer tells anything about the other.
  it.each(["asks nobody", "asks jo", "asks owner", "asks two people", "none"])(
    "two addresses in one call, for a caller whose share: %s",
    async (shares) => {
      for (const [name, call] of Object.entries(PAIRS))
        for (const pair of [
          (host: string) => [host, "z.other.example"],
          (host: string) => ["z.other.example", host],
        ]) {
          const all = await told(combined, shares, (f, host) => call(f, pair(host)));
          expect([...all].slice(1), name + "\n" + [...all][0]).toEqual([]);
        }
    },
    30_000,
  );

  it("a field that the operation does not have changes nothing", async () => {
    for (const extra of [
      { ingress: "lan" },
      { config: { driver: "compose" } },
      { capabilities: { workload: { driver: "compose" } } },
    ]) {
      const calls: Record<string, (f: Fixture, hostnames: string[]) => Promise<Answer>> = {
        "release.deploy": async (f, hostnames) => {
          const manifest = await manifestOf(FILES, { hostnames });
          return f.op("bot", "release.deploy", { cardId: "site", manifest, ...extra });
        },
        // The machine reads the input of this one itself, so kitshn passes it on as it came.
        "service.apply": (f, hostnames) => service(f, "service.apply", { hostnames, ...extra }),
      };
      for (const [name, call] of Object.entries(calls)) {
        const all = await told(combined, "asks nobody", (f, host) => call(f, ["z.other.example", host]));
        expect([...all].slice(1), name + "\n" + [...all][0]).toEqual([]);
        expect([...all][0]).toContain("z.other.example here yet");
      }
    }
  });

  it("a page with files names the call that asks for its domain, and whoever sees the domain asks once", () =>
    inside(combined, async (f) => {
      f.unshare();
      share(f, "garden", "owner");
      f.changed();
      const call = { op: "domains.add", input: { hostname: HOST } };
      expect((await CALLS[PAGE]!(f, HOST)).error).toMatchObject({ code: "refused", needs: { call } });
      zone(f, "bot", "owner");
      expect((await CALLS[PAGE]!(f, HOST)).askId).toEqual(expect.any(String));
    }));

  it("whoever may add domains reads that kitshn does not have this one", () =>
    inside(combined, async (f) => {
      const manifest = await manifestOf(FILES, { hostnames: ["shop." + GARDEN.name] });
      expect((await f.op("owner", "release.deploy", { cardId: "site", manifest })).error).toMatchObject({
        message: `kitshn does not have the domain of shop.${GARDEN.name} yet. Add it with domains.add.`,
        needs: { call: { op: "domains.add", input: { hostname: "shop." + GARDEN.name } } },
      });
    }));

  it("names the domain that is missing, and no outside address that works", () =>
    inside(combined, async (f) => {
      f.unshare();
      share(f, "garden", null);
      f.changed();
      const input = { ...ensure, driver: "compose", hostnames: ["nas.corp.internal", HOST], ingress: "lan" };
      const { error } = await f.op("bot", "deploy.ensure_card", input);
      expect(JSON.stringify(error)).not.toContain("domain of nas.corp.internal");
      const config = { driver: "compose", hostnames: ["nas.corp.internal", HOST] };
      const set = { cardId: "app", capability: "workload", config };
      expect((await f.op("bot", "card.set_capability", set)).error?.message).toContain(
        `domain of ${HOST} here`,
      );
    }));

  it.skipIf(combined)("whoever sees the domain, or approves their own request, reads that need", () =>
    inside(combined, async (f) => {
      f.unshare();
      share(f, "garden", "owner");
      zone(f, "bot", "owner");
      const page = async (who: string, host: string) => {
        const input = { ...ensure, driver: "cf-worker", hostnames: [host] };
        const { askId } = await f.op(who, "deploy.ensure_card", input);
        return JSON.parse(await (await f.page(who, askId!)).text()) as {
          requirements: { targetId: string }[];
          oneUse: boolean;
        };
      };
      expect((await page("bot", HOST)).requirements.map(({ targetId }) => targetId)).toContain(
        "zone-hidden_example",
      );
      // Kim may add domains, and their share of the Room asks themself.
      f.grant("garden", "kim", { id: "kim-room", asks: "kim" });
      f.grant("place-edge", "kim", { id: "kim-edge", targetKind: "card" });
      f.changed();
      const own = await page("kim", "shop." + GARDEN.name);
      expect(own.requirements.map(({ targetId }) => targetId)).toContain("place-edge");
      expect(own.oneUse).toBe(true);
    }),
  );

  // On the local network a new name works, and their own request does not tell it from a domain here either.
  it.skipIf(combined)("their request for an app on the local network", async () => {
    const all = await told(combined, "asks owner", (f, host) =>
      f.op("bot", "deploy.ensure_card", { ...ensure, driver: "compose", ingress: "lan", hostnames: [host] }),
    );
    expect([...all].slice(1), [...all][0]).toEqual([]);
  });

  it("also where they asked for longer than once", async () => {
    const all = await told(combined, "asks owner", async (f, host) => {
      const input = { ...ensure, driver: "cf-worker", hostnames: [host] };
      const response = await f.post("bot", "/op/deploy.ensure_card", JSON.stringify(input), {
        "x-kitshn-ask-duration": "hour",
      });
      return response.json<Answer>();
    });
    expect([...all].slice(1), [...all][0]).toEqual([]);
  });
});
