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
  "release.deploy": async (f, host) =>
    f.op("bot", "release.deploy", {
      cardId: "site",
      manifest: await manifestOf(FILES, { hostnames: [host] }),
    }),
  "cf-app.deploy": (f, host) => {
    const workload = { driver: "cf-worker", script: "worker", hostnames: ["w.example.com"] };
    putCard(f.sql, card("worker", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    f.changed();
    const input = { cardId: "worker", module: "export default 1", hostnames: [host] };
    return f.op("bot", "cf-app.deploy", input);
  },
  "deploy.start": (f, host) => {
    f.awake.add("box");
    f.changed();
    return f.deployApp("a", {}, { hostnames: [host] });
  },
  "service.apply": (f, host) => service(f, "service.apply", { hostnames: [host] }),
  "service.publish": (f, host) =>
    service(f, "service.publish", {
      files: { count: 1, digest: "a".repeat(64) },
      envNames: [],
      key: f.thumbprint,
      hostnames: [host],
    }),
  "deploy.preview_ensure": (f, hostname) =>
    f.op("bot", "deploy.preview_ensure", { cardId: "app", pr: 5, hostname }),
  "deploy.ensure_card": (f, host) =>
    f.op("bot", "deploy.ensure_card", { ...ensure, driver: "cf-worker", hostnames: [host] }),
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
        const f = await fixture(state);
        fakeAccount(settings.KITSHN_HOST, settings.KITSHN_VERSION).status.zones = [GARDEN, HIDDEN];
        f.flags.enabled = combined;
        makeDefaultShares(f.sql, Date.now());
        f.changed();
        expect((await f.op("owner", "domains.add", { name: HIDDEN.name })).ok).toBe(true);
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
