// A new address in a domain that its deployer may not use, for each kind of app: by a request for the domain, which gives a
// day, and by a share on the card of the domain that asks. What a request for a domain says is in `v3-infrastructure.test.ts`.
import type { CardId, NextStep } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getCard, putCard, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { makeDefaultShares } from "../src/v3/kernel/default-shares.ts";
import { DOMAIN_USE_MS } from "../src/v3/kernel/infrastructure.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { ACCOUNT, fakeAccount } from "./cloudflare-account.ts";
import { manifestOf } from "./site.ts";
import { type Answer, type Fixture, FILES, fixture, settings } from "./two-approvals.ts";

Object.assign(settings, {
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  CLOUDFLARE_ZONE_ID: "c".repeat(32),
});
const ZONE = "zone-example_com";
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
const inside = (combined: boolean, scenario: (f: Fixture) => Promise<void>) =>
  runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    const f = await fixture(state);
    fakeAccount(settings.KITSHN_HOST, settings.KITSHN_VERSION);
    f.flags.enabled = combined;
    makeDefaultShares(f.sql, Date.now());
    // The agent controls its apps and their machine for good, and no domain.
    wire(f, "bot-room", {});
    wire(f, "bot-box", { targetId: "shed" });
    f.changed();
    await scenario(f);
  });
const yes = async (f: Fixture, combined: boolean, id: string | undefined) => {
  if (combined) return expect(await f.approve("owner", id)).toEqual({ accepted: true });
  const { review } = JSON.parse(await (await f.page("owner", id!)).text()) as { review?: string };
  const answer = { askId: id, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("owner", "ask.answer", { ...answer, ...(review ? { review } : {}) })).toMatchObject({
    ok: true,
  });
};
const hostOf = (f: Fixture, id: string) => getCard(f.sql, id)?.capabilities.workload?.config["hostnames"];
const domainOf = ({ error }: Answer) => (error as { needs?: NextStep } | undefined)?.needs?.call;

interface App {
  readonly id: string;
  /** Sends the deploy with these addresses. */
  readonly deploy: (hostnames: readonly string[]) => Promise<Answer>;
  /** Everything after it that takes the app live. */
  readonly finish: (started: Answer, hostnames: readonly string[]) => Promise<void>;
}
const machine = (f: Fixture, name: string): App => {
  f.awake.add("box");
  if (name !== "deploy.start") {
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
  }
  f.changed();
  const files = { files: { count: 1, digest: "a".repeat(64) }, envNames: [], key: f.thumbprint };
  return {
    id: "app",
    deploy: (hostnames) =>
      name === "deploy.start"
        ? f.deployApp("a", {}, { hostnames })
        : f.op("bot", name, {
            cardId: "app",
            command: ["./run"],
            ...(name === "service.publish" ? files : {}),
            hostnames,
          }),
    finish: async ({ data }) => {
      if (name !== "service.apply") {
        expect(await f.opens(data)).toMatchObject({ ok: true });
        f.report(data.jobId, { kind: "start" });
        f.report(data.jobId, { kind: "exit", code: 0, signal: null });
      }
      await f.done();
    },
  };
};
const APPS: Readonly<Record<string, (f: Fixture) => App>> = {
  "a Compose app": (f) => machine(f, "deploy.start"),
  "a service": (f) => machine(f, "service.apply"),
  "a service from source": (f) => machine(f, "service.publish"),
  "a Worker": (f) => {
    const workload = { driver: "cf-worker", script: "api", hostnames: ["app.example.com"] };
    putCard(f.sql, card("api", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    f.changed();
    return {
      id: "api",
      deploy: (hostnames) =>
        f.op("bot", "cf-app.deploy", { cardId: "api", module: "export default 1", hostnames }),
      finish: () => f.done(),
    };
  },
  "a Site": (f) => {
    const manifest = (hostnames: readonly string[]) => manifestOf(FILES, { hostnames: [...hostnames] });
    return {
      id: "site",
      deploy: async (hostnames) =>
        f.op("bot", "release.deploy", { cardId: "site", manifest: await manifest(hostnames) }),
      finish: async ({ data }, hostnames) => {
        const { revision } = data;
        for (const [path, text] of Object.entries(FILES))
          await f.op("bot", "release.upload", { cardId: "site", revision, path }, text);
        const input = { cardId: "site", revision, manifest: await manifest(hostnames) };
        expect(await f.op("bot", "release.activate", input)).toMatchObject({ ok: true });
      },
    };
  },
};
/** The address `app` is that of the Compose app of the fixture. */
const hostsOf = (kind: string) => [
  kind === "a Site" ? "blog.example.com" : "app.example.com",
  "new.example.com",
];

describe.each([
  ["with combined approvals", true],
  ["without combined approvals", false],
])("%s", (_name, combined) => {
  it.each(Object.keys(APPS))(
    "%s gets an address after a yes for its domain, and the next one that day",
    (kind) =>
      inside(combined, async (f) => {
        const app = APPS[kind]!(f);
        const hosts = hostsOf(kind);
        const call = domainOf(await app.deploy(hosts));
        expect(call).toMatchObject({
          op: "domains.add",
          input: { hostname: expect.stringMatching(/example\.com$/) },
        });
        expect(hostOf(f, app.id)).not.toEqual(hosts);
        const { askId } = await f.op("bot", call!.op, call!.input);
        await yes(f, combined, askId);
        expect((await f.op("bot", call!.op, call!.input)).data).toMatchObject({
          name: "example.com",
          state: "already",
        });
        const started = await app.deploy(hosts);
        expect(started.error).toBeUndefined();
        await app.finish(started, hosts);
        expect(hostOf(f, app.id)).toEqual(hosts);
        const more = [...hosts, "third.example.com"];
        const next = await app.deploy(more);
        expect(next.error).toBeUndefined();
        await app.finish(next, more);
        expect(hostOf(f, app.id)).toEqual(more);
        // What they took stays after the day, and another address asks again.
        vi.setSystemTime(Date.now() + DOMAIN_USE_MS + 1000);
        expect((await app.deploy(more)).error).toBeUndefined();
        expect(domainOf(await app.deploy([...more, "fourth.example.com"]))).toMatchObject({
          op: "domains.add",
        });
      }),
  );

  it.each(Object.keys(APPS))("%s asks by itself where a share on the domain says so", (kind) =>
    inside(combined, async (f) => {
      const app = APPS[kind]!(f);
      const hosts = hostsOf(kind);
      const asking = { targetKind: "card", targetId: ZONE as CardId, level: "use", asks: "owner" };
      wire(f, "zone", asking);
      f.changed();
      const { askId, error } = await app.deploy(hosts);
      expect(error).toBeUndefined();
      expect(askId).toEqual(expect.any(String));
      await yes(f, combined, askId);
      const started = await app.deploy(hosts);
      expect(started.error).toBeUndefined();
      await app.finish(started, hosts);
      expect(hostOf(f, app.id)).toEqual(hosts);
      const next = await app.deploy([...hosts, "third.example.com"]);
      expect(next.askId).toEqual(expect.any(String));
      expect(next.askId).not.toBe(askId);
    }),
  );

  it("a Worker keeps its own address without a question, and takes nobody else's with the domain", () =>
    inside(combined, async (f) => {
      const hosts = { api: "api.example.com", other: "other.example.com" };
      for (const [id, host] of Object.entries(hosts)) {
        const workload = { driver: "cf-worker", script: id, hostnames: [host] };
        putCard(f.sql, card(id, { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
      }
      f.changed();
      const deploy = (hostnames: readonly string[]) =>
        f.op("bot", "cf-app.deploy", { cardId: "api", module: "export default 1", hostnames });
      expect((await deploy([hosts.api])).error).toBeUndefined();
      // The other one belongs to another Worker, and the answer does not say so before the yes.
      const call = domainOf(await deploy([hosts.other]));
      expect(call).toMatchObject({ op: "domains.add", input: { hostname: hosts.other } });
      const { askId } = await f.op("bot", call!.op, call!.input);
      await yes(f, combined, askId);
      expect((await f.op("bot", call!.op, call!.input)).data).toMatchObject({ name: "example.com" });
      const taken = await deploy([hosts.other]);
      expect(taken.askId).toBeUndefined();
      expect(taken.error).toMatchObject({ code: "refused" });
      expect(hostOf(f, "api")).toEqual([hosts.api]);
      expect(hostOf(f, "other")).toEqual([hosts.other]);
    }));
});
