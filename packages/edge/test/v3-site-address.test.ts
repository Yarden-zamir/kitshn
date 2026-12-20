import { trackSql } from "../src/v3/db/cost.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { releasePrincipal } from "../src/v3/kernel/site-drop.ts";
import {
  type MemberId,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  workerScriptProblem,
  type CardId,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { deleteCard, deleteWire, putWire, putRoom, putMember } from "../src/v3/db/store.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { cloudflare, CloudflareError } from "../src/v3/plugins/cloudflare.ts";
import { visibleReleases } from "../src/v3/kernel/state.ts";
import { assignment, managedContent, reserveAddress, routeReceipt } from "../src/v3/kernel/site-address.ts";
import { routeKernel } from "../src/v3/kernel/router.ts";
import { serveHost, ProductionKitshnV3, StaticSite, v3Verifier, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

const settings: V3Env = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "kitshn.sample-team.workers.dev",
  KITSHN_ZONE: "",
  CLOUDFLARE_ZONE_ID: "",
  CLOUDFLARE_ACCOUNT_ID: "account",
  CLOUDFLARE_API_TOKEN: "synthetic",
  KITSHN_V3_RECONCILE: "1",
  OWNER_EMAILS: "owner@example.com",
};
const roomId = "public-sites";
const publicWire = {
  id: "public",
  targetKind: "room",
  targetId: roomId,
  who: "everyone",
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
} as const;

class Provider {
  accountId = "account";
  subdomain = "sample-team";
  writes: string[] = [];
  enabled = false;
  lose = "create";
  worker: undefined | { name: string; tags: string[] };
  version: undefined | { bindings: { entrypoint: string }[]; modules: { content_base64: string }[] };
  live: unknown[] = [];
  previews = false;
  url?: string;
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const base = "/accounts/account/workers";
    if (!path.startsWith(base + "/")) throw new Error("Not a Worker request");
    if (method !== "GET") this.writes.push(method + " " + path);
    const result = () => {
      if (path === base + "/subdomain") return { subdomain: this.subdomain };
      if (method === "POST" && path === base + "/workers") {
        this.worker = body as typeof this.worker;
        if (this.lose === "create") {
          this.lose = "";
          throw new Error("lost");
        }
        return {};
      }
      if (!this.worker) throw new CloudflareError(404, "not found");
      const id = "a".repeat(32);
      const version = "b".repeat(32);
      if (path === base + "/workers/" + id || path === base + "/workers/" + this.worker.name) {
        if (method === "PATCH") {
          expect(path).toBe(base + "/workers/" + id);
          expect(body).toEqual({ subdomain: { enabled: true, previews_enabled: false } });
          this.enabled = true;
          return {};
        }
        if (method === "DELETE") {
          this.worker = undefined;
          if (this.lose === "delete") {
            this.lose = "";
            throw new Error("lost delete");
          }
          return {};
        }
        return {
          ...this.worker,
          id,
          subdomain: {
            enabled: this.enabled,
            url: this.url,
            previews_enabled: this.previews,
          },
        };
      }
      if (path === base + "/workers/" + id + "/versions") {
        if (method === "POST") {
          this.version = body as typeof this.version;
          if (this.lose === "version") {
            this.lose = "";
            throw new Error("lost version");
          }
        }
        return this.version ? [{ id: version }] : [];
      }
      if (path === base + "/workers/" + id + "/versions/" + version + "?include=modules") return this.version;
      const script = base + "/scripts/" + this.worker.name;
      if (path === script + "/deployments") {
        if (method === "POST") this.live = [body];
        return { deployments: this.live };
      }
      throw new Error("Unexpected provider request");
    };
    return result() as T;
  }
  get proof() {
    return atob(this.version!.modules[0]!.content_base64).match(/"x-kitshn-assignment":"([a-f0-9]+)"/)![1]!;
  }
}
class SiteMap extends ProductionKitshnV3 {
  provider!: Provider;
  stale = false;
  custom = async (): Promise<Response> => new Response(null, { headers: { "x-kitshn-release": "old" } });
  async assetCost(host: string) {
    const key = await this.askKey();
    const { sql, cost } = trackSql(this.ctx.storage.sql);
    loadGraph(sql);
    const warm = cost();
    const result = await managedContent(
      sql,
      key,
      this.provider.accountId,
      host,
      "/api/site.css",
      this.provider.proof,
    );
    expect(result.kind).toBe("objects");
    const total = cost();
    expect(total.truncated).toBe(false);
    return { reads: total.rowsRead - warm.rowsRead, writes: total.rowsWritten - warm.rowsWritten };
  }
  override createCloudflare() {
    const config = super.createCloudflare();
    return config && { ...config, client: new FakeCloudflare() };
  }
  override accountApi() {
    return this.provider;
  }
  override siteFetch() {
    return (url: string) =>
      url === "https://pages-demo.example.org/"
        ? this.custom()
        : this.stale
          ? Promise.resolve(new Response(null, { headers: { "x-kitshn-release": "old" } }))
          : this.visit(url, "HEAD");
  }
  visit(url: string, method = "GET", proof = this.provider.proof) {
    const receiver = { env: { ...settings, KITSHN: { getByName: () => this } } } as unknown as StaticSite;
    return StaticSite.prototype.fetch.call(
      receiver,
      new Request(url, { method, headers: { "x-kitshn-assignment": proof } }),
    );
  }
}

it("sends JSON Merge Patch for Worker subdomain edits only", async () => {
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ success: true, result: {} }));
  try {
    for (const method of ["PATCH", "POST"] as const) {
      await cloudflare("synthetic", method, "/accounts/account/workers/workers/id", {});
      expect(spy.mock.lastCall?.[1]?.redirect).toBe("manual");
      expect(new Headers(spy.mock.lastCall?.[1]?.headers).get("content-type")).toBe(
        method === "PATCH" ? "application/merge-patch+json" : "application/json",
      );
    }
  } finally {
    spy.mockRestore();
  }
});

it.each(["migration", "purge", "version", "private", "direct"])(
  "publishes without DNS, recovers a lost create and checks ownership at %s",
  async (end) => {
    await runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
      const sql = state.storage.sql;
      deleteCard(sql, "zone-example_com");
      const provider = new Provider();
      const restart = () => Object.assign(new SiteMap(state, settings), { provider });
      let map = restart();
      stubAccessCerts();
      let token = await accessToken("admin-aud", { email: "owner@example.com" });
      const call = async (name: string, input: unknown, bytes?: string) => {
        const request = new Request("https://" + settings.KITSHN_HOST + "/op/" + name, {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": token,
            ...(bytes
              ? {
                  "content-type": "application/octet-stream",
                  "content-length": String(bytes.length),
                  "x-kitshn-input": JSON.stringify(input),
                }
              : {}),
          },
          body: bytes ?? JSON.stringify(input),
        });
        const result = (await (await routeKernel(request, map, v3Verifier(settings)))!.json()) as {
          ok: boolean;
          data: Record<string, string>;
          error?: { message: string };
        };
        return result;
      };
      expect(await call("release.address", { roomId: PRIVATE_ROOM_ID })).toMatchObject({
        ok: true,
        data: { automatic: null, public: false },
      });
      putRoom(sql, { id: roomId, parentRoomId: null, name: "Pages" });
      putWire(sql, publicWire);
      const owner = token;
      putMember(sql, {
        id: "editor",
        kind: "leaf",
        verifier: "person",
        externalId: "editor@example.com",
        body: {},
      });
      putWire(sql, {
        ...publicWire,
        id: "editor-room",
        who: "editor",
        level: "control",
        ops: ["release.deploy"],
      });
      token = await accessToken("admin-aud", { email: "editor@example.com" });
      expect(await call("release.address", { roomId })).toMatchObject({
        ok: true,
        data: { automatic: null, remaining: null },
      });
      expect((await call("release.address", { roomId: PRIVATE_ROOM_ID })).error).toEqual(
        (await call("release.address", { roomId: "absent" })).error,
      );
      putWire(sql, { ...publicWire, id: "editor-room", who: "editor", level: "control" });
      expect(await call("release.address", { roomId })).toMatchObject({
        ok: true,
        data: { automatic: null, remaining: null },
      });
      token = owner;
      const review = await call("release.address", { roomId });
      expect(review).toMatchObject({ ok: true, data: { public: true, remaining: 20 } });
      const { automatic, audience, proposal } = review.data;
      expect(automatic).toMatch(/^ks-[a-f0-9]{20}\.sample-team\.workers\.dev$/);
      expect(workerScriptProblem(automatic!.split(".")[0])).toBeTruthy();
      const addressReview = { automatic, audience, proposal };
      const html = '<!doctype html><link rel="stylesheet" href="api/site.css"><h1>Lunch</h1>';
      const css = "h1 { color: green }";
      const files = [
        { path: "api/site.css", body: css, contentType: "text/css" },
        { path: "index.html", body: html, contentType: "text/html" },
      ];
      async function upload(ref: { cardId: string | undefined; revision: string | undefined }) {
        for (const { path, body } of files)
          expect(await call("release.upload", { ...ref, path }, body)).toMatchObject({ ok: true });
      }
      const manifest = {
        key: "site",
        move: false,
        hostnames: [],
        addressReview,
        files: await Promise.all(
          files.map(async ({ path, body, contentType }) => ({
            path,
            contentType,
            sha256: Array.from(
              new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))),
              (b) => b.toString(16).padStart(2, "0"),
            ).join(""),
          })),
        ),
      };
      const requestId = crypto.randomUUID();
      const siteDrop = { requestId, source: "folder", hostname: null, addressReview, files: manifest.files };
      const create = {
        siteDrop,
        name: "Lunch",
        roomId,
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: null, name: "Lunch" } },
      };
      for (const rejected of [undefined, { ...addressReview, audience: "a".repeat(64) }]) {
        const badId = crypto.randomUUID();
        expect(
          await call("card.create", {
            ...create,
            siteDrop: { ...siteDrop, requestId: badId, addressReview: rejected },
          }),
        ).toMatchObject({ ok: false });
        expect((await call("release.inspect", { requestId: badId })).data).toEqual([]);
      }
      const created = await call("card.create", create);
      expect(created).toMatchObject({ ok: true });
      const cardId = created.data.cardId!;
      map = restart();
      expect((await call("release.inspect", { requestId })).data).toMatchObject([
        { cardId, state: "deploy", draft: { siteDrop } },
      ]);
      expect(
        await call("release.revise", {
          requestId,
          siteDrop: {
            ...siteDrop,
            requestId: crypto.randomUUID(),
            addressReview: { ...addressReview, automatic: null },
          },
        }),
      ).toMatchObject({ ok: false });
      const privateReview = await call("release.address", { roomId: PRIVATE_ROOM_ID });
      const saved = await call("card.create", {
        roomId: PRIVATE_ROOM_ID,
        name: "Draft",
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: null, name: "Draft" } },
      });
      const privateManifest = {
        ...manifest,
        addressReview: { audience: privateReview.data.audience, automatic: null },
      };
      expect(
        await call("release.deploy", {
          cardId: saved.data.cardId,
          requestId: "private-auto",
          manifest: {
            ...manifest,
            addressReview: { ...addressReview, audience: privateReview.data.audience },
          },
        }),
      ).toMatchObject({ ok: false });
      const draft = await call("release.deploy", {
        cardId: saved.data.cardId,
        requestId: "save",
        manifest: privateManifest,
      });
      expect(draft).toMatchObject({ ok: true, data: { state: "staging" } });
      const draftRef = { cardId: saved.data.cardId, revision: draft.data.revision };
      await upload(draftRef);
      expect(await call("release.activate", { ...draftRef, manifest: privateManifest })).toMatchObject({
        ok: true,
        data: { state: "confirmed" },
      });
      expect(assignment(sql, saved.data.cardId!)).toBeNull();
      expect(provider.writes).toEqual([]);
      if (end === "direct") {
        // A Card editor can deploy to its existing audience without Room or allocation rights.
        const targetId = saved.data.cardId!;
        const direct = { ...publicWire, targetKind: "card", targetId } as const;
        putWire(sql, { ...direct, id: "direct-public" });
        putWire(sql, {
          ...direct,
          id: "direct-editor",
          who: "editor",
          level: "control",
          ops: ["release.deploy"],
        });
        token = await accessToken("admin-aud", { email: "editor@example.com" });
        const visible = await call("release.address", { roomId: PRIVATE_ROOM_ID, cardId: targetId });
        expect(visible).toMatchObject({ ok: true, data: { public: true, automatic: null } });
        putWire(sql, {
          ...direct,
          id: "allocate",
          targetId: PLACE_EDGE_ID,
          who: "editor",
          level: "use",
          ops: ["release.address"],
        });
        const offered = await call("release.address", { roomId: PRIVATE_ROOM_ID, cardId: targetId });
        expect(offered.data.automatic).toMatch(/^ks-/);
        deleteWire(sql, "allocate");
        const { automatic: host, proposal: proof, audience: digest } = offered.data;
        expect(
          await call("release.deploy", {
            cardId: targetId,
            requestId: "revoked",
            manifest: { ...manifest, addressReview: { automatic: host, proposal: proof, audience: digest } },
          }),
        ).toMatchObject({ ok: false });
        const update = {
          cardId: targetId,
          requestId: "editor",
          manifest: { ...manifest, addressReview: { audience: visible.data.audience, automatic: null } },
        };
        putWire(sql, { ...direct, id: "extra-viewer", who: "editor" });
        expect(await call("release.deploy", update)).toMatchObject({ ok: false });
        deleteWire(sql, "extra-viewer");
        expect(await call("release.deploy", update)).toMatchObject({ ok: true, data: { state: "staging" } });
        token = owner;
      }
      const request = { cardId, requestId, manifest };
      expect(
        await call("release.deploy", {
          ...request,
          manifest: { ...manifest, addressReview: { ...addressReview, proposal: "b".repeat(64) } },
        }),
      ).toMatchObject({ ok: false });
      deleteWire(sql, "public");
      expect(await call("release.deploy", request)).toMatchObject({ ok: false });
      putWire(sql, publicWire);
      expect(
        await call("release.deploy", { ...request, manifest: { ...manifest, active: { live: true } } }),
      ).toMatchObject({ ok: false });
      expect(
        await call("release.deploy", {
          ...request,
          manifest: {
            ...manifest,
            addressReview: { ...addressReview, automatic: "ks-aaaaaaaaaaaaaaaaaaaa.sample-team.workers.dev" },
          },
        }),
      ).toMatchObject({ ok: false });
      const staged = await call("release.deploy", request);
      expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
      const ref = { cardId, revision: staged.data.revision };
      const readiness = () =>
        call("state.readiness", { _passive: true, call: { op: "release.activate", input: ref } });
      expect(await readiness()).toMatchObject({ data: { reason: "staging" } });
      const account = provider.accountId;
      provider.accountId = "other";
      expect(await readiness()).toMatchObject({ data: { reason: "changed" } });
      provider.accountId = account;
      expect(assignment(sql, cardId)).toBeNull();
      expect(await call("release.upload", { ...ref, path: "api/site.css" }, css)).toMatchObject({
        ok: true,
      });
      map = restart();
      expect((await call("release.inspect", { requestId })).data).toMatchObject([
        { ...ref, state: "staging", draft: { siteDrop } },
      ]);
      expect(await call("release.missing", ref)).toMatchObject({
        ok: true,
        data: { count: 1, files: [{ path: "index.html" }] },
      });
      expect(await call("release.upload", { ...ref, path: "index.html" }, html)).toMatchObject({ ok: true });
      expect(await call("release.missing", ref)).toMatchObject({ ok: true, data: { count: 0 } });
      provider.accountId = "other";
      expect(await call("release.activate", { ...ref, manifest })).toMatchObject({ ok: false });
      expect(assignment(sql, cardId)).toBeNull();
      expect(provider.writes).toHaveLength(0);
      provider.accountId = account;
      expect(await readiness()).toMatchObject({ data: { reason: "staging" } });
      deleteWire(sql, "public");
      expect(await call("release.activate", { ...ref, manifest })).toMatchObject({ ok: false });
      expect(assignment(sql, cardId)).toBeNull();
      putWire(sql, publicWire);
      expect(await call("release.activate", { ...ref, manifest })).toMatchObject({ ok: false });
      expect(assignment(sql, cardId)?.state).toBe("reserved");
      expect(provider.writes).toHaveLength(1);
      map = restart();
      expect((await call("release.inspect", { requestId })).data).toMatchObject([
        { ...ref, state: "routing", destination: { public: true, host: automatic } },
      ]);
      // Replacing a Wire leaves the compiled visitor policy unchanged, but invalidates the review.
      deleteWire(sql, "public");
      putWire(sql, { ...publicWire, id: "replacement" });
      expect(await call("release.activate", ref)).toMatchObject({ ok: false });
      expect(provider.writes).toHaveLength(1);
      deleteWire(sql, "replacement");
      putWire(sql, publicWire);
      await map.alarm();
      expect((await call("release.inspect", { requestId })).data).toMatchObject([
        { ...ref, state: "routing", routedAt: null },
      ]);
      provider.previews = true;
      expect(await call("release.activate", ref)).toMatchObject({ ok: false });
      provider.previews = false;
      provider.subdomain = "other";
      expect(await call("release.activate", ref)).toMatchObject({ ok: false });
      provider.subdomain = "sample-team";
      expect(provider.writes).toHaveLength(1);
      provider.url = "https://other.example.org";
      expect(await call("release.activate", ref)).toMatchObject({ ok: false });
      if (end === "direct") provider.url = "https://" + automatic;
      else delete provider.url;
      if (end === "version") {
        provider.lose = "version";
        expect(await call("release.activate", ref)).toMatchObject({ ok: false });
        expect(assignment(sql, cardId)?.version).toBeUndefined();
        expect(provider.writes).toHaveLength(2);
        map = restart();
        expect(await call("card.delete", { cardId })).toMatchObject({ ok: true });
        const purgeAt = Date.now() + 8 * 86400000;
        const original = provider.version!;
        const binding = original.bindings[0]!;
        binding.entrypoint = "Other";
        expect(await map.purgeDeletedSites(purgeAt)).toEqual([]);
        binding.entrypoint = "StaticSite";
        const code = original.modules[0]!.content_base64;
        original.modules[0]!.content_base64 = btoa("other");
        expect(await map.purgeDeletedSites(purgeAt + 61000)).toEqual([]);
        expect(provider.writes).toHaveLength(2);
        original.modules[0]!.content_base64 = code;
        expect(await map.purgeDeletedSites(purgeAt + 122000)).toEqual([cardId]);
        expect(provider.writes.at(-1)).toBe("DELETE /accounts/account/workers/workers/" + "a".repeat(32));
        expect(assignment(sql, cardId)).toBeNull();
        return;
      }
      map.stale = true;
      expect(await call("release.activate", ref)).toMatchObject({ ok: true, data: { state: "routing" } });
      expect(assignment(sql, cardId)?.observed).toBeUndefined();
      const probe = await map.visit("https://" + automatic + "/", "HEAD");
      expect(probe.headers.get("access-control-expose-headers")).toContain("x-kitshn-observed");
      const observed = probe.headers.get("x-kitshn-observed");
      expect(observed).toMatch(/^[0-9]{13}\.[0-9a-f]{64}$/);
      for (const invalid of [
        await routeReceipt(provider.proof, "another", Date.now()),
        await routeReceipt(provider.proof, ref.revision!, Date.now() - 61_000),
        await routeReceipt("a".repeat(64), ref.revision!, Date.now()),
      ])
        expect(await call("release.activate", { ...ref, observed: invalid })).toMatchObject({ ok: false });
      expect(assignment(sql, cardId)?.observed).toBeUndefined();
      if (end === "migration") map.stale = false;
      expect(await call("release.activate", end === "migration" ? ref : { ...ref, observed })).toMatchObject({
        ok: true,
        data: { state: "confirmed" },
      });
      map.stale = false;
      expect(await call("release.activate", ref)).toMatchObject({ ok: true, data: { state: "confirmed" } });
      expect(provider.writes).toHaveLength(4);
      expect(assignment(sql, cardId)?.observed).toEqual(ref.revision);
      const visible = [{ id: cardId as CardId }];
      expect(visibleReleases(sql, visible, () => true)[cardId]?.automatic).toBe(automatic);
      sql.exec("UPDATE site_heads SET revision='' WHERE card_id=?", cardId);
      expect(visibleReleases(sql, visible, () => true)[cardId]?.automatic).toBeUndefined();
      expect((await map.visit("https://" + automatic + "/")).status).toBe(404);
      sql.exec("UPDATE site_heads SET revision=? WHERE card_id=?", ref.revision, cardId);
      expect(visibleReleases(sql, visible, () => false)[cardId]?.automatic).toBeUndefined();
      expect(visibleReleases(sql, [], () => true)).toEqual({});
      expect(
        await call("release.retire_address", { ...ref, automatic, host: "other.example.com" }),
      ).toMatchObject({ ok: false });
      const again = await call("release.address", { roomId, cardId });
      expect(again.data.automatic).toBe(automatic);
      expect(
        await call("release.deploy", {
          ...request,
          requestId: "omit-alias",
          manifest: { ...manifest, addressReview: { ...addressReview, automatic: null } },
        }),
      ).toMatchObject({ ok: false });
      const next = await call("release.deploy", { ...request, requestId: "replace" });
      expect(next).toMatchObject({ ok: true, data: { state: "staging" } });
      const nextRef = { cardId, revision: next.data.revision };
      expect(nextRef.revision).not.toBe(ref.revision);
      await upload(nextRef);
      map.stale = true;
      expect(await call("release.activate", { ...nextRef, manifest })).toMatchObject({
        ok: true,
        data: { state: "routing" },
      });
      map = restart();
      map.stale = true;
      expect((await call("release.inspect", { cardId })).data).toMatchObject([
        { ...nextRef, state: "routing", destination: { public: true, host: automatic } },
      ]);
      const replacement = await map.visit("https://" + automatic + "/", "HEAD");
      expect(
        await call("release.activate", {
          ...nextRef,
          observed: replacement.headers.get("x-kitshn-observed"),
        }),
      ).toMatchObject({
        ok: true,
        data: { state: "confirmed" },
      });
      expect(await call("release.activate", ref)).toMatchObject({ ok: false });
      expect(assignment(sql, cardId)?.observed).toEqual(nextRef.revision);
      expect(provider.writes).toHaveLength(4);
      const url = "https://" + automatic + "/";
      const page = await map.visit(url);
      expect(page.headers.get("cache-control")).toContain("no-store");
      expect(await page.text()).toBe(html);
      const cost = await map.assetCost(new URL(url).hostname);
      expect(cost.writes).toBe(0);
      expect(cost.reads).toBeLessThanOrEqual(20);
      const asset = await map.visit(new URL("api/site.css", url).href);
      expect(asset.headers.get("content-type")).toBe("text/css");
      expect(await asset.text()).toBe(css);
      expect((await map.visit(url, "GET", "wrong")).status).toBe(404);
      for (const path of ["api/state", "_kitshn/me", "op/card.create", "session", "connect"])
        expect((await map.visit(url + path)).status).toBe(404);
      expect((await map.visit("https://" + settings.KITSHN_HOST)).status).toBe(404);
      deleteWire(sql, "public");
      expect((await map.visit(url)).status).toBe(404);
      if (end === "private") {
        const retire = { ...nextRef, automatic };
        expect((await call("release.inspect", { cardId, requestId: "replace" })).data).toMatchObject([
          { ...nextRef, destination: { host: automatic, public: false } },
        ]);
        expect(await call("release.retire_address", { ...ref, automatic })).toMatchObject({ ok: false });
        token = await accessToken("admin-aud", { email: "editor@example.com" });
        expect(await call("release.retire_address", retire)).toMatchObject({ ok: false });
        putWire(sql, {
          ...publicWire,
          id: "editor-room",
          who: "editor",
          level: "control",
          needsPasskey: true,
        });
        expect(await call("release.retire_address", retire)).toMatchObject({
          ok: false,
          error: { code: "refused" },
        });
        const digest = sql
          .exec<{ manifest: string }>("SELECT manifest FROM site_releases WHERE revision=?", nextRef.revision)
          .one().manifest;
        sql.exec(
          "UPDATE site_releases SET caller='editor',plan=json_set(plan,'$.principal',?) WHERE revision=?",
          releasePrincipal(loadGraph(sql), "editor" as MemberId, digest),
          nextRef.revision,
        );
        expect(await call("release.retire_address", retire)).toMatchObject({
          ok: false,
          error: { code: "passkey" },
        });
        token = owner;
        expect(await call("release.address", { roomId, cardId })).toMatchObject({
          data: { closed: { automatic, revision: nextRef.revision } },
        });
        deleteWire(sql, "editor-room");
        // A lost R2 binding must not prevent cleanup of a closed Worker.
        const withoutStorage = { ...settings };
        delete withoutStorage.BUCKET;
        map = Object.assign(new SiteMap(state, withoutStorage), { provider });
        provider.lose = "delete";
        expect(await call("release.retire_address", retire)).toMatchObject({ ok: false });
        expect(assignment(sql, cardId)?.state).toBe("retiring");
        map = restart();
        expect(await call("release.retire_address", retire)).toMatchObject({ ok: true });
        expect(await call("release.retire_address", retire)).toMatchObject({ ok: true });
        expect(assignment(sql, cardId)).toBeNull();
        const current = await call("release.address", { roomId, cardId });
        const savedManifest = {
          ...manifest,
          addressReview: { audience: current.data.audience, automatic: null },
        };
        const update = await call("release.deploy", {
          cardId,
          requestId: "private",
          manifest: savedManifest,
        });
        expect(update).toMatchObject({ ok: true, data: { state: "staging" } });
        const updated = { cardId, revision: update.data.revision };
        await upload(updated);
        expect(await call("release.activate", { ...updated, manifest: savedManifest })).toMatchObject({
          ok: true,
          data: { state: "confirmed" },
        });
        expect((await map.visit(url)).status).toBe(404);
        expect(provider.writes).toHaveLength(5);
        return;
      }
      putWire(sql, publicWire);
      expect(await call("release.retire_address", { ...nextRef, automatic })).toMatchObject({ ok: false });
      if (end === "migration" || end === "direct") {
        map = Object.assign(
          new SiteMap(state, { ...settings, KITSHN_ZONE: "example.org", CLOUDFLARE_ZONE_ID: "zone" }),
          { provider },
        );
        const host = "pages-demo.example.org";
        const secondHost = "pages-second.example.org";
        const change = { ...manifest, hostnames: [host, secondHost] };
        const moved = await call("release.deploy", { cardId, requestId: "migration", manifest: change });
        expect(moved).toMatchObject({ ok: true, data: { state: "staging" } });
        const moveRef = { cardId, revision: moved.data.revision! };
        await upload(moveRef);
        expect(await call("release.activate", { ...moveRef, manifest: change })).toMatchObject({
          ok: true,
          data: { state: "routing" },
        });
        expect((await map.visit(url)).status).toBe(200);
        // The zone can settle independently. Only a successful managed check may confirm both.
        await map.alarm();
        expect((await call("release.inspect", { requestId: "migration" })).data).toMatchObject([
          { ...moveRef, state: "routing", routedAt: expect.any(Number) },
        ]);
        map.stale = true;
        expect(await call("release.activate", moveRef)).toMatchObject({
          ok: true,
          data: { state: "routing" },
        });
        expect(visibleReleases(sql, visible, () => true)[cardId]?.automatic).toBeUndefined();
        map.stale = false;
        expect(await call("release.activate", moveRef)).toMatchObject({
          ok: true,
          data: { state: "confirmed" },
        });
        const retire = { ...moveRef, host, automatic };
        expect(await call("release.retire_address", retire)).toMatchObject({ ok: false });
        expect((await map.visit(url)).status).toBe(200);
        const visit = (hostname = host) =>
          serveHost(
            new Request("https://" + hostname + "/", { method: "HEAD" }),
            settings,
            map as unknown as DurableObjectStub<ProductionKitshnV3>,
          );
        const custom = await visit();
        expect(custom.status).toBe(200);
        expect(custom.headers.get("access-control-allow-origin")).toBe("https://" + settings.KITSHN_HOST);
        const receipt = custom.headers.get("x-kitshn-observed");
        expect(receipt).toBeTruthy();
        expect(await map.customSiteObservation("other.example.org", moveRef.revision)).toBeNull();
        deleteWire(sql, "public");
        expect((await visit()).headers.has("x-kitshn-observed")).toBe(false);
        expect(await call("release.retire_address", { ...retire, observed: receipt })).toMatchObject({
          ok: false,
        });
        putWire(sql, publicWire);
        const paused = Promise.withResolvers<Response>();
        const started = Promise.withResolvers<void>();
        map.custom = () => {
          started.resolve();
          return paused.promise;
        };
        const pending = call("release.retire_address", retire);
        await started.promise;
        for (const name of ["release.activate", "release.retire_address"])
          expect((await call(name, name === "release.activate" ? moveRef : retire)).error?.message).toContain(
            "in progress",
          );
        paused.reject(new Error("1042"));
        expect((await pending).error?.message).toContain("Keep the alias");
        for (const invalid of [
          observed,
          (await map.visit(url, "HEAD")).headers.get("x-kitshn-observed"),
          (await visit(secondHost)).headers.get("x-kitshn-observed"),
        ])
          expect(await call("release.retire_address", { ...retire, observed: invalid })).toMatchObject({
            ok: false,
          });
        expect((await map.visit(url)).status).toBe(200);
        if (end === "direct") map.custom = visit;
        expect(
          await call("release.retire_address", end === "direct" ? retire : { ...retire, observed: receipt }),
        ).toMatchObject({ ok: true });
        expect(await call("release.retire_address", retire)).toMatchObject({ ok: true });
        expect(provider.writes).toHaveLength(5);
        expect((await map.visit(url)).status).toBe(404);
        return;
      }
      expect(await call("card.delete", { cardId })).toMatchObject({ ok: true });
      expect((await map.visit(url)).status).toBe(404);
      expect(await map.purgeDeletedSites(Date.now())).toEqual([]);
      const tags = provider.worker!.tags;
      provider.worker!.tags = ["other"];
      const purgeAt = Date.now() + 8 * 86400000;
      expect(await map.purgeDeletedSites(purgeAt)).toEqual([]);
      expect(provider.writes).toHaveLength(4);
      provider.worker!.tags = tags;
      expect(await map.purgeDeletedSites(purgeAt + 61000)).toEqual([cardId]);
      expect(provider.writes.at(-1)).toBe("DELETE /accounts/account/workers/workers/" + "a".repeat(32));
      expect(() =>
        reserveAddress(sql, "second" as CardId, "revision", { host: automatic!, account: "account" }),
      ).toThrow();
    });
  },
);

it("counts reserved slots before provider writes and keeps retries within quota", async () => {
  await runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), (_, state) => {
    const reserve = (i: number) =>
      reserveAddress(state.storage.sql, String(i) as CardId, "revision", {
        host: "ks-" + String(i).padStart(20, "0") + ".sample-team.workers.dev",
        account: "account",
      });
    for (let i = 0; i < 20; i++) reserve(i);
    reserve(0);
    expect(() => reserve(20)).toThrow(/capacity/);
  });
});
