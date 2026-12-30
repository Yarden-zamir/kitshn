// The sign-in of local development takes the place of Cloudflare Access for approvals too, and nowhere else.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { putWire } from "../src/v3/db/store.ts";
import { ACCESS_JWT_HEADER } from "../src/v3/plugins/cf-access.ts";
import { LocalLogin } from "../src/v3/local-login.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";

/** What wrangler.v3.jsonc and docs/README.md give a local kitshn. */
const LOCAL: V3Env = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "localhost",
  KITSHN_ZONE: "localhost",
  ACCESS_TEAM_DOMAIN: "",
  ACCESS_ADMIN_AUD: "",
  ACCESS_PASSKEY_AUD: "",
  DEV_IDENTITY: "owner@example.com",
  DEV_DEMO: "1",
};
const HOST = "home.example.com";
const TEAM = {
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_PASSKEY_AUD: "step",
};
afterEach(() => vi.restoreAllMocks());

type Answer = { ok: boolean; askId?: string; data?: Record<string, unknown>; error?: { code: string } };
const kitshn = (
  more: Partial<V3Env>,
  run: (f: {
    sql: SqlStorage;
    send(origin: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
    as(email: string): void;
  }) => Promise<void>,
) =>
  runInDurableObject(LOCAL.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    stubAccessCerts();
    let settings = { ...LOCAL, ...more };
    let map = new ProductionKitshnV3(state, settings);
    await run({
      sql: state.storage.sql,
      send: (origin, path, body, headers = {}) =>
        worker.fetch(
          new Request(origin + path, {
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
            headers: { "content-type": "application/json", ...headers },
          }),
          { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] },
        ),
      as: (email) => {
        settings = { ...settings, DEV_IDENTITY: email };
        map = new ProductionKitshnV3(state, settings);
      },
    });
  });

for (const origin of ["http://localhost:8787", "http://127.0.0.1:9000"])
  it(`a local kitshn at ${origin} has approvals from its first request, and one goes the whole way`, () =>
    kitshn({}, async ({ sql, send, as }) => {
      const op = async (name: string, input: object) =>
        (await send(origin, "/op/" + name, input)).json<Answer>();
      expect((await op("identity.status", {})).data).toMatchObject({ state: "on", blockers: [] });
      const wire = {
        targetKind: "room",
        targetId: "family",
        level: "control",
        ops: null,
        endsAt: null,
      } as const;
      putWire(sql, { ...wire, id: "asks", who: "partner", needsPasskey: false, asks: "owner" });
      const rename = () => op("room.rename", { roomId: "family", name: "Home" });
      as("partner@example.com");
      const { askId } = await rename();
      expect(askId).toEqual(expect.any(String));
      // The owner signs in and answers, as the page does.
      as("owner@example.com");
      const post = async (path: string, body: object, headers = {}) =>
        (await send(origin, "/api/identity/" + path, body, headers)).json<Record<string, any>>();
      const { handle, person } = await post("capabilities", { version: 1 });
      expect(person).toMatchObject({ origin, member: "owner" });
      const login = { "Kitshn-Login": handle };
      const { requests } = await post("inbox", { opened: askId }, login);
      const [{ id: rowId, nonce }] = requests[0].rows;
      const response = { requestId: askId, rowId, nonce, action: "approve" };
      expect(await post("respond", { response }, login)).toMatchObject({ accepted: true });
      as("partner@example.com");
      expect(await rename()).toMatchObject({ ok: true });
    }));

describe("a deployed kitshn never takes that way", () => {
  const cases: Record<string, Partial<V3Env>> = {
    "behind Access, with DEV_IDENTITY by mistake": { KITSHN_HOST: HOST, ...TEAM },
    "behind Access, even with the address of a local one": TEAM,
    "without Access yet, with DEV_IDENTITY by mistake": { KITSHN_HOST: HOST },
    "without DEV_IDENTITY": { DEV_IDENTITY: "" },
  };
  for (const [what, more] of Object.entries(cases))
    it(what, async () => {
      expect(LocalLogin.of({ ...LOCAL, ...more })).toBeNull();
      // A token of a local kitshn, as somebody could make one on their own computer.
      const signed = await LocalLogin.of(LOCAL)!.sign(new Request("http://localhost/api/state"), false);
      const token = signed.headers.get(ACCESS_JWT_HEADER)!;
      await kitshn({ ...more, DEV_DEMO: "", OWNER_EMAILS: "owner@example.com" }, async ({ sql, send }) => {
        for (const origin of ["https://" + HOST, "http://" + HOST])
          for (const headers of [{}, { [ACCESS_JWT_HEADER]: token }]) {
            const answer = await send(origin, "/api/state", undefined, headers);
            await answer.body?.cancel();
            expect(answer.status).not.toBe(200);
          }
        const on = sql.exec("SELECT value FROM meta WHERE key='identity-switch' AND value LIKE '%\"on\"%'");
        expect(on.toArray()).toEqual([]);
      });
    });
  it("signs no request that names another host than this computer", async () => {
    const request = new Request(`https://${HOST}/api/state`);
    expect(await LocalLogin.of(LOCAL)!.sign(request, true)).toBe(request);
  });
});
