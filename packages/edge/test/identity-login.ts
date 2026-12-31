// A kitshn with combined approvals on, and people who sign in: what the tests of requests and logins share.
// The Worker loads this module at the first passkey. Loaded here, its time does not count for one test.
import { confirmed, reviewOf, withEdit } from "./reviewed.ts";
import "../src/v3/identity/browser-ceremony.ts";
import { Refused } from "../src/v3/identity/session.ts";
import { type PushTarget } from "../src/v3/kernel/push.ts";
import { CLIENT_HEADER, CLIENT_VERSION, KITSHN_ROOM_ID, type RequestView } from "@kitshn/core";
import type { HistoryResponse } from "@kitshn/core/history";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { accessToken, stubAccessCerts } from "./access.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { getRoom, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import type { RuntimePolicy } from "../src/v3/identity/runtime.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";

export const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
};
export const origin = "https://" + settings.KITSHN_HOST;
export const input = { roomId: "garden", name: "Orchard" };
export const verification = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
export const approval = { kind: "approval", memberId: "owner", self: true };
export const second = { kind: "approval", memberId: "jo", self: true };
export const owner = {
  id: "admin",
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  level: "control",
  who: "owner",
  ops: null,
  endsAt: null,
  asks: null,
  needsPasskey: false,
} as const;

export async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  migrateV3(state.storage, "activate-identity");
  const sql = state.storage.sql;
  beginProjectionDrain(sql, 0, true);
  for (const id of ["owner", "sam", "jo"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(sql, card("app"));
  putWire(sql, owner);
  sql.exec("CREATE TABLE staged(payload TEXT)");
  const flags = {
    enabled: true,
    fail: false,
    writes: true,
    confirmed: true,
    outage: false,
    /** The last look at the passkey login is older than a minute. `look`: what the next one finds, and when. */
    old: false,
    look: async (): Promise<void> => {},
    looks: 0,
  };
  const runtime: RuntimePolicy = {
    enabled: () => flags.enabled,
    stage(change) {
      sql.exec("INSERT INTO staged VALUES(?)", JSON.stringify(change));
      if (flags.fail) throw Error("outbox unavailable");
      return undefined;
    },
    sharing: {
      extendedWrites: () => flags.writes,
    },
  };
  const pushes: { endpoint: string; message: object }[] = [];
  class Integrated extends ProductionKitshnV3 {
    protected override passkeyProblem() {
      return Promise.resolve(null);
    }
    protected override sendPush(target: PushTarget, message: object) {
      pushes.push({ endpoint: target.endpoint, message });
      return Promise.resolve("delivered" as const);
    }
    protected override identityActivation() {
      return {
        installation: "home",
        passkeyPolicyPossible: () => flags.confirmed,
        passkeyPolicyConfirmed: () => {
          if (flags.outage) throw Error("inconclusive");
          if (flags.old) throw new Refused({ reason: "provider-unreachable" });
          return flags.confirmed;
        },
        preparePolicy: async () => {
          if (flags.outage) throw new Refused({ reason: "provider-unreachable" });
          if (!flags.old) return;
          flags.looks += 1;
          await flags.look();
          flags.old = false;
        },
        authorizeKey: () => true,
        runtime,
      };
    }
  }
  let map = new Integrated(state, settings);
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  /** `at`: when Cloudflare signed the person in. Two logins of one moment share that sign-in. */
  async function login(id: string, browser = false, minutes = 5, at = Date.now()) {
    const email = id + "@example.com";
    const issuedAt = Math.floor(at / 1000);
    const token = await accessToken("admin", { email }, { issuedAt, expiresAt: issuedAt + minutes * 60 });
    const proof = await accessToken("step", { email });
    const headers: Record<string, string> = browser ? { origin } : {};
    async function post(
      path: string,
      body: unknown = {},
      extra: Record<string, string> = {},
      withLogin = true,
    ) {
      const url = origin + (path.startsWith("/") ? path : "/api/identity/" + path);
      const reviews = path === "sharing/review";
      const response = await worker.fetch(
        new Request(url, {
          method: "POST",
          body: JSON.stringify(reviews ? reviewOf(sql, body) : body),
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": path.startsWith("/op/passkey/") ? proof : token,
            ...(withLogin ? headers : {}),
            ...extra,
          },
        }),
        bindings,
      );
      if (!reviews || !response.ok) return response;
      const { status, headers: sent } = response;
      return Response.json(withEdit(await response.json<object>(), body), { status, headers: sent });
    }
    /** A plain request of this person to any path. */
    const reach = (path: string, extra: Record<string, string>) =>
      worker.fetch(
        new Request(origin + path, { headers: { "cf-access-jwt-assertion": token, ...extra } }),
        bindings,
      );
    const r = await post("capabilities", { version: 1 });
    expect(r.status).toBe(200);
    if (browser) headers.cookie = r.headers.get("set-cookie")!.split(";")[0]!;
    else {
      headers["Kitshn-Login"] = (await r.json<{ handle: string }>()).handle;
      headers[CLIENT_HEADER] = `cli/${CLIENT_VERSION}`;
    }
    const op = (name: string, body: unknown, parent?: string, request = "first") =>
      post("/op/" + name, body, {
        "Kitshn-Identity": "1",
        "x-kitshn-request-id": request,
        ...(parent ? { "x-kitshn-request-parent": parent } : {}),
      });
    /** Sends what this person read in the review of the map. */
    const confirm = (review: unknown, extra: Record<string, string> = {}) =>
      confirmed(sql, review, (name, body) =>
        post("/op/" + name, body, {
          "Kitshn-Identity": "1",
          "x-kitshn-request-id":
            (review as { proposal?: { requestId: string } }).proposal?.requestId ?? "none",
          ...extra,
        }),
      );
    const inbox = async (opened?: string) => {
      const answer = await (await post("inbox", { opened })).json<{ requests?: RequestView[] }>();
      if (!answer.requests) throw new Error(`The Inbox of ${id} answers ${JSON.stringify(answer)}`);
      return answer.requests;
    };
    async function action(requestId: string, action: "approve" | "deny" | "verify") {
      const view = (await inbox(requestId)).find((v) => v.id === requestId)!;
      const row = view.rows.find((r) => r.actions.includes(action))!;
      return { requestId, rowId: row.id, nonce: row.nonce!, action };
    }
    /** Without the marker of the Inbox. A browser sends its cookie on the passkey path by itself. */
    const legacy = (path: string, body: unknown) =>
      post(
        path,
        body,
        path.startsWith("/op/passkey/")
          ? { origin, cookie: headers.cookie ?? `__Host-kitshn-login=${headers["Kitshn-Login"]}` }
          : {},
        false,
      );
    const state = (marked = true) =>
      worker.fetch(
        new Request(origin + "/api/state", {
          headers: {
            "cf-access-jwt-assertion": token,
            ...(browser && { cookie: headers.cookie! }),
            ...(marked && { "Kitshn-Identity": "1" }),
          },
        }),
        bindings,
      );
    /** `path`: what the Inbox hears, or `/ws`, what the map hears. */
    async function listen(path = "/api/identity/events") {
      const { cookie, ...login } = headers;
      const reply = await worker.fetch(
        new Request(origin + path, {
          headers: {
            upgrade: "websocket",
            "cf-access-jwt-assertion": token,
            ...login,
            ...(cookie ? { cookie } : {}),
          },
        }),
        bindings,
      );
      if (!reply.webSocket) throw new Error(`${reply.status} ${await reply.text()}`);
      const socket = reply.webSocket;
      socket.accept();
      return socket;
    }
    /** `GET /api/history`, as the map reads it. */
    const historyText = async (query = "") => {
      const { cookie } = headers;
      const request = new Request(origin + "/api/history" + query, {
        headers: { "cf-access-jwt-assertion": token, ...(cookie ? { cookie } : {}) },
      });
      return (await worker.fetch(request, bindings)).text();
    };
    const history = async (query?: string) => JSON.parse(await historyText(query)) as HistoryResponse;
    return { post, reach, op, confirm, inbox, action, legacy, state, listen, history, historyText };
  }
  const admin = await login("owner");
  const snapshot = async () =>
    (await admin.post("sharing/snapshot")).json<{ revision: string; extendedWrites: boolean }>();
  async function grant(requirements: unknown[], who = "sam", targetId = "garden") {
    const proposal = {
      viewer: "owner",
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      wires: [
        {
          id: crypto.randomUUID(),
          targetKind: "room",
          targetId,
          level: "control",
          who,
          ops: null,
          endsAt: null,
          requirements,
        },
      ],
    };
    const review = await admin.post("sharing/review", proposal);
    expect(review.status).toBe(200);
    const body = await review.json<{ proposal: { wires: { id: string }[] } }>();
    const { state, wireId } = await admin.confirm(body);
    expect(state).toBe("committed");
    body.proposal.wires[0]!.id = wireId!;
    return { body, requestId: proposal.requestId };
  }
  return {
    bindings,
    state,
    storage: state.storage,
    pushes,
    sql,
    map,
    admin,
    login,
    grant,
    snapshot,
    flags,
    room: () => getRoom(sql, "garden")!.name,
    restart: () => {
      map = new Integrated(state, settings);
    },
  };
}
export function scenario(name: string, test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it(name, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) =>
      test(await fixture(state)),
    ),
  );
}

export const named = (f: { sql: SqlStorage }) =>
  f.sql.exec("UPDATE auth_sessions SET name='Chrome on a Mac' WHERE member='sam'");
export async function disown(
  from: { post(path: string, body: unknown): Promise<Response> },
  requestId: string,
) {
  const response = await from.post("disown", { requestId });
  return [response.status, await response.json()];
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
export type Login = Awaited<ReturnType<Fixture["login"]>>;
