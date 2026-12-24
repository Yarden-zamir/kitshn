// A deploy to a Site that exists already, under a share that needs two approvals: both read one request, the start uses
// it up, and the release goes live once.
import { KITSHN_ROOM_ID, type MemberId, type RequestView, type WireRequirement } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import type { RuntimePolicy } from "../src/v3/identity/runtime.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { manifestOf, type Files } from "./site.ts";

const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
};
const origin = "https://" + settings.KITSHN_HOST;
const approval = (id: string) => ({ kind: "approval", memberId: id as MemberId, self: true }) as const;
const TWO = [approval("owner"), approval("jo")];
const FILES: Files = { "index.html": "one", "about.html": "who" };

type Answer = {
  ok: boolean;
  // oxlint-disable-next-line typescript/no-explicit-any
  data?: any;
  askId?: string;
  identityRequest?: true;
  error?: { code: string; message: string };
};

async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  vi.spyOn(console, "error").mockImplementation(() => {});
  let offset = 0;
  const clock = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => clock() + offset);
  migrateV3(state.storage, "activate-identity");
  const { sql } = state.storage;
  beginProjectionDrain(sql, 0, true);
  for (const id of ["owner", "jo", "kim"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-client", body: {} });
  putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
  const full = { targetKind: "room", level: "control", ops: null, endsAt: null } as const;
  const plain = { ...full, asks: null, needsPasskey: false };
  putWire(sql, { ...plain, id: "admin", targetId: KITSHN_ROOM_ID, who: "owner" });
  putWire(sql, { ...plain, id: "jo", targetId: "garden", who: "jo" });
  const flags = { enabled: true };
  const runtime: RuntimePolicy = {
    enabled: () => flags.enabled,
    stage: () => undefined,
    sharing: { extendedWrites: () => true, changed: () => undefined },
  };
  class Integrated extends ProductionKitshnV3 {
    protected override identityActivation() {
      return {
        installation: "home",
        passkeyPolicyPossible: () => true,
        passkeyPolicyConfirmed: () => true,
        preparePolicy: async () => {},
        runtime,
      };
    }
  }
  const map = new Integrated(state, settings);
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  const post = async (who: string, path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    worker.fetch(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": await accessToken(
            "admin",
            who === "bot" ? { common_name: "bot-client" } : { email: who + "@example.com" },
            {
              issuedAt: Math.floor(Date.now() / 1000),
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            },
          ),
          ...headers,
        },
      }),
      bindings,
    );
  const op = async (who: string, name: string, input: unknown, body?: string) =>
    (
      await post(
        who,
        "/op/" + name,
        body ?? JSON.stringify(input),
        body === undefined
          ? {}
          : { "x-kitshn-input": JSON.stringify(input), "content-length": String(body.length) },
      )
    ).json<Answer>();
  const share = (requirements: readonly WireRequirement[], more: object = {}) =>
    changeIdentity(
      state.storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [{ ...full, id: "share", targetId: "garden", who: "bot", ...more, requirements }],
      },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  share(TWO);
  const logins = new Map<string, Record<string, string>>();
  async function identity<T>(who: string, path: string, body: unknown) {
    if (!logins.has(who)) {
      const login = await post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }));
      logins.set(who, { "Kitshn-Login": (await login.json<{ handle: string }>()).handle });
    }
    const response = await post(who, "/api/identity/" + path, JSON.stringify(body), logins.get(who));
    return response.json<T>();
  }
  const view = async (who: string, id: string) =>
    (await identity<{ requests: RequestView[] }>(who, "inbox", { opened: id })).requests.find(
      (each) => each.id === id,
    );
  async function approve(who: string, id: string | undefined) {
    const seen = (await view(who, id!))!;
    const row = seen.rows.find((each) => each.actions.includes("approve"))!;
    const response = { requestId: id, rowId: row.id, nonce: row.nonce, action: "approve" };
    return identity(who, "respond", { response });
  }
  const manifest = (files = FILES) => manifestOf(files, { hostnames: [] });
  const deploy = async (files = FILES, requestId?: string) =>
    op("bot", "release.deploy", {
      cardId: "site",
      manifest: await manifest(files),
      ...(requestId === undefined ? {} : { requestId }),
    });
  const upload = async (revision: string, files = FILES) => {
    const answers: Answer[] = [];
    for (const [path, text] of Object.entries(files))
      answers.push(await op("bot", "release.upload", { cardId: "site", revision, path }, text));
    return answers;
  };
  const activate = async (revision: string, files = FILES) =>
    op("bot", "release.activate", { cardId: "site", revision, manifest: await manifest(files) });
  return {
    sql,
    flags,
    share,
    op,
    view,
    approve,
    deploy,
    upload,
    activate,
    /** Asks, and both approve. */
    approved: async (files = FILES, requestId?: string) => {
      const { askId } = await deploy(files, requestId);
      for (const who of ["owner", "jo"]) await approve(who, askId);
      return askId!;
    },
    live: () => sql.exec("SELECT revision FROM site_heads WHERE card_id='site'").toArray()[0]?.["revision"],
    requests: () =>
      sql
        .exec("SELECT closed FROM request_parents")
        .toArray()
        .map((row) => row["closed"]),
    advance: (ms: number) => {
      offset += ms;
    },
  };
}
const scenario = (name: string, test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) =>
  it(name, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (object, state) => {
      Object.assign(object, { alarm: async () => {} });
      await test(await fixture(state));
      vi.restoreAllMocks();
    }),
  );

scenario("both approvers read one request, and the deploy goes live once", async (f) => {
  const asked = await f.deploy();
  expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
  // The same call finds the same request.
  expect((await f.deploy()).askId).toBe(asked.askId);
  await f.approve("owner", asked.askId);
  expect((await f.deploy()).askId).toBe(asked.askId);
  const seen = await f.view("jo", asked.askId!);
  expect(seen).toMatchObject({ op: "release.deploy", state: "pending" });
  expect(seen!.effects.join("\n")).toContain("about.html");
  await f.approve("jo", asked.askId);

  const started = await f.deploy();
  expect(started).toMatchObject({ ok: true, data: { state: "staging" } });
  const { revision } = started.data;
  expect(f.requests()).toEqual(["consumed"]);
  // A lost reply: the same call goes on.
  expect((await f.deploy()).data.revision).toBe(revision);
  expect((await f.upload(revision)).every(({ ok }) => ok)).toBe(true);
  expect(await f.activate(revision)).toMatchObject({ ok: true, data: { state: "confirmed" } });
  expect(f.live()).toBe(revision);
  expect((await f.deploy()).data.revision).toBe(revision);
  expect(f.requests()).toEqual(["consumed"]);
  // Other files are another request.
  expect(await f.deploy({ "index.html": "two" })).toMatchObject({ ok: false, identityRequest: true });
});
