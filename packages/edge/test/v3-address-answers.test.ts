import type { CardId } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { it, vi } from "vitest";
import { deleteWire, putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { makeDefaultShares } from "../src/v3/kernel/default-shares.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { ACCOUNT, GARDEN, fakeAccount } from "./cloudflare-account.ts";
import { manifestOf } from "./site.ts";
import { type Fixture, FILES, fixture, settings } from "./two-approvals.ts";

Object.assign(settings, {
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  CLOUDFLARE_ZONE_ID: "c".repeat(32),
});
const HIDDEN = { ...GARDEN, name: "hidden.example", id: "d".repeat(32) };
const files = (f: Fixture) => ({
  files: { count: 1, digest: "a".repeat(64) },
  envNames: [],
  key: f.thumbprint,
});
const service = (f: Fixture) => {
  vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
  putCard(
    f.sql,
    card("app", {
      roomId: "garden",
      placeId: "box",
      capabilities: { workload: { driver: "service", hostnames: ["app.example.com"] } },
    }),
  );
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
};
const CALLS: Record<string, (f: Fixture, host: string) => Promise<any>> = {
  "set site": (f, h) =>
    f.op("bot", "card.set_capability", {
      cardId: "site",
      capability: "workload",
      config: { driver: "site", hostname: h },
    }),
  "set compose": (f, h) =>
    f.op("bot", "card.set_capability", {
      cardId: "app",
      capability: "workload",
      config: { driver: "compose", hostnames: [h] },
    }),
  "set address": (f, h) =>
    f.op("bot", "card.set_capability", {
      cardId: "app",
      capability: "external:thing",
      config: { address: h },
    }),
  "create site": (f, h) =>
    f.op("bot", "card.create", {
      name: "x",
      roomId: "garden",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: h } },
    }),
  "create compose": (f, h) =>
    f.op("bot", "card.create", {
      name: "x",
      roomId: "garden",
      placeId: "box",
      capabilities: { workload: { driver: "compose", hostname: h } },
    }),
  release: async (f, h) =>
    f.op("bot", "release.deploy", { cardId: "site", manifest: await manifestOf(FILES, { hostnames: [h] }) }),
  worker: (f, h) => {
    putCard(
      f.sql,
      card("api2", {
        roomId: "garden",
        placeId: "place-edge",
        capabilities: { workload: { driver: "cf-worker", script: "api2", hostnames: ["w.example.com"] } },
      }),
    );
    f.changed();
    return f.op("bot", "cf-app.deploy", { cardId: "api2", module: "export default 1", hostnames: [h] });
  },
  "deploy.start": (f, h) => {
    f.awake.add("box");
    f.changed();
    return f.deployApp("a", {}, { hostnames: [h] });
  },
  "service.apply": (f, h) => {
    f.awake.add("box");
    service(f);
    return f.op("bot", "service.apply", { cardId: "app", command: ["./run"], hostnames: [h] });
  },
  "service.publish": (f, h) => {
    f.awake.add("box");
    service(f);
    return f.op("bot", "service.publish", { cardId: "app", command: ["./run"], ...files(f), hostnames: [h] });
  },
  preview: (f, h) => f.op("bot", "deploy.preview_ensure", { cardId: "app", pr: 5, hostname: h }),
  ensure: (f, h) =>
    f.op("bot", "deploy.ensure_card", {
      key: "k",
      driver: "cf-worker",
      claim: { repo: "a/b" },
      suggest: { room: "Garden" },
      hostnames: [h],
    }),
  "ensure lan": (f, h) =>
    f.op("bot", "deploy.ensure_card", {
      key: "k",
      driver: "compose",
      ingress: "lan",
      claim: { repo: "a/b" },
      suggest: { room: "Garden" },
      hostnames: [h],
    }),
};
const wire = (f: Fixture, id: string, more: object) =>
  putWire(f.sql, {
    id,
    who: "bot",
    targetKind: "room",
    targetId: "garden",
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
    ...more,
  });
it("measures", async () => {
  const out: string[] = [];
  for (const [what, call] of Object.entries(CALLS).filter(([w]) =>
    ["create site", "ensure", "ensure lan"].includes(w),
  ))
    for (const combined of [true, false])
      for (const share of ["runs", "jo", "owner", "two", "none"]) {
        const told = new Map<string, string[]>();
        for (const name of [HIDDEN.name, GARDEN.name, "nothing.example"])
          await runInDurableObject(
            (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
            async (_, state) => {
              const f = await fixture(state);
              fakeAccount(settings.KITSHN_HOST, settings.KITSHN_VERSION).status.zones = [GARDEN, HIDDEN];
              f.flags.enabled = combined;
              makeDefaultShares(f.sql, Date.now());
              f.changed();
              await f.op("owner", "domains.add", { name: HIDDEN.name });
              if (share !== "two") f.unshare();
              if (share !== "two")
                if (share !== "none")
                  for (const id of ["garden", "shed"])
                    wire(f, "bot-" + id, { targetId: id, ...(share === "runs" ? {} : { asks: share }) });
              f.changed();
              let said: string;
              try {
                const a = await call(f, "shop." + name);
                const read = a.askId ? (await f.op("bot", "ask.read", { askId: a.askId })).data : null;
                const own = a.askId ? await (await f.page("bot", a.askId)).text() : null;
                const x = JSON.stringify([a, read, own])
                  .replaceAll(a.askId ?? "-----", "ID")
                  .replaceAll(name, "NAME")
                  .replaceAll(name.replace(".", "_"), "NAME_")
                  .replaceAll(/\d{13}/g, "1")
                  .replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "U")
                  .replaceAll(/[0-9a-f]{64}/g, "H");
                said = x;
              } catch (e) {
                said = "THROW " + String(e).slice(0, 100);
              }
              told.set(said, [...(told.get(said) ?? []), name]);
            },
          );
        const flat = (o: any, at = ""): [string, string][] => {
          if (typeof o === "string" && /^[[{]/.test(o)) {
            try {
              o = JSON.parse(o);
            } catch {}
          }
          return o && typeof o === "object"
            ? Object.entries(o).flatMap(([k, v]) => flat(v, at + "." + k))
            : [[at, String(o)]];
        };
        const all = [...told].map(([t, n]) => [n.map((x) => x[0]).join(""), new Map(flat(t))] as const);
        const keys = new Set(all.flatMap(([, m]) => [...m.keys()]));
        const diff =
          all.length < 2
            ? ""
            : [...keys]
                .filter((k) => new Set(all.map(([, m]) => m.get(k))).size > 1)
                .map((k) => k + "= " + all.map(([n, m]) => n + ":" + m.get(k)?.slice(0, 110)).join(" / "))
                .join("\n      ");
        out.push(
          `ROW ${told.size === 1 ? "same" : "DIFF"} | ${what} | ${combined ? "combined" : "ordinary"} | ${share} ${all.length < 2 ? [...told.keys()][0]!.slice(0, 130) : "\n      " + diff}`,
        );
      }
  console.log(out.join("\n"));
}, 200_000);
