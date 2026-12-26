import { EVERYONE_MEMBER_ID, type CardId, type MemberId, type PauseMode } from "@kitshn/core/client";
import { beforeEach, describe, expect, it } from "vitest";
import { PluginError } from "../plugins/contract.ts";
import { siteGrants, refuseBorrowedHookGrants } from "../plugins/site-config.ts";
import { T0, wire, world } from "../reconcile/testkit.ts";
import type { HookConfig, HookResolution, SecretRef } from "@kitshn/core/active-site";
import { queueSitesOnPlace, resolveHook, type HookResolveDeps } from "./hooks.ts";

const HOOK_TOKEN = { clientId: "hooks.access", clientSecret: "hooks-secret" };
/** The cards whose hook token a resolve asked for. */
let tokensAsked: string[] = [];

/** Card `app` (on place `mac`) answers at app.example.com; `board` is the site; `vault` a secret store. */
function deps(
  hooks: Record<string, HookConfig>,
  more: {
    wires?: ReturnType<typeof wire>[];
    pauseMode?: PauseMode;
    store?: (ref: SecretRef) => string;
    offline?: boolean;
    managed?: boolean;
    token?: boolean;
    publicApp?: boolean;
  } = {},
): HookResolveDeps {
  const graph = world(
    [
      ...(more.wires ?? [
        wire("app", { card: "app" }, "alice", { level: "use" }),
        // Reading a secret needs `control`, narrowed to the secrets that the hooks read.
        wire("vault", { card: "vault" }, "alice", { level: "control", ops: ["secrets.read.*"] }),
      ]),
      ...(more.publicApp === true ? [wire("open", { card: "app" }, EVERYONE_MEMBER_ID)] : []),
    ],
    {
      cards: [
        { id: "app", capabilities: { workload: { driver: "compose", hostname: "app.example.com" } } },
        {
          id: "board",
          capabilities: { workload: { driver: "site", hostname: "board.example.com" }, data: { hooks } },
        },
        { id: "vault", capabilities: { values_meta: {} } },
      ],
    },
  );
  return {
    graph,
    pauseMode: more.pauseMode ?? "off",
    now: T0,
    approved: () => null,
    reservedHosts: ["kit.example.com"],
    hookToken: async (cardId) => {
      tokensAsked.push(cardId);
      return more.token === false ? null : HOOK_TOKEN;
    },
    managedHost: (cardId, host) => more.managed !== false && cardId === "app" && host === "app.example.com",
    isPlaceOnline: (placeId) => {
      expect(placeId).toBe("mac");
      return more.offline !== true;
    },
    readSecret: async (memberId, ref) => {
      expect(memberId).toBe("alice");
      if (more.store === undefined) throw new PluginError("not-found", "no key");
      return more.store(ref);
    },
  };
}

const toCard: HookConfig = {
  target: { kind: "card", cardId: "app", path: "/api/hooks/in?x=1" } as HookConfig["target"],
  grantedBy: "alice",
};
const toUrl: HookConfig = {
  target: { kind: "external", urlStore: { storeId: "vault", key: "URL" } } as HookConfig["target"],
  grantedBy: "alice",
};

const failure = (resolution: HookResolution) => {
  if (resolution.ok) throw new Error("expected a failure");
  return { status: resolution.status, code: resolution.code, permanent: resolution.permanent };
};

describe("resolveHook", () => {
  beforeEach(() => {
    tokensAsked = [];
  });

  it.each([true, false])(
    "refuses a LAN-only target before approval, at commit and on delivery (public %s)",
    async (publicApp) => {
      const hooks = { submit: toCard };
      const input = deps(hooks, { publicApp });
      const cards = new Map(input.graph.cards);
      const app = cards.get("app" as CardId)!;
      const workload = app.capabilities.workload!;
      cards.set(app.id, {
        ...app,
        capabilities: {
          ...app.capabilities,
          workload: { ...workload, config: { ...workload.config, ingress: "lan" } },
        },
      });
      const graph = { ...input.graph, cards };
      const caller = "alice" as MemberId;
      expect(() => refuseBorrowedHookGrants(graph, { hooks }, caller, T0)).toThrow("LAN-only");
      const grant = siteGrants({ cards: { get: () => null }, graph: () => graph });
      expect(() => grant("board" as CardId, { hooks }, caller)).toThrow("LAN-only");
      expect(failure(await resolveHook({ ...input, graph }, "board", "submit", false))).toEqual({
        code: "target",
        status: 400,
        permanent: true,
      });
      expect(tokensAsked).toEqual([]);
    },
  );

  it("sends a card only its own token, and only when it is private and kitshn exposes its address", async () => {
    const headersOf = async (input: HookResolveDeps) => {
      const resolution = await resolveHook(input, "board", "submit", false);
      return resolution.ok ? resolution.dispatch.headers : null;
    };
    expect(await headersOf(deps({ submit: toCard }))).toMatchObject({
      "cf-access-client-id": "hooks.access",
    });
    expect(tokensAsked).toEqual(["app"]);
    tokensAsked = [];
    expect(await headersOf(deps({ submit: toCard }, { publicApp: true }))).toEqual({});
    expect(await headersOf(deps({ submit: toCard }, { managed: false }))).toEqual({});
    expect(tokensAsked).toEqual([]);
  });

  it("waits, with what a queue needs, while the machine is offline or the token is not made", async () => {
    const offline = await resolveHook(deps({ submit: toCard }, { offline: true }), "board", "submit", false);
    expect(offline).toMatchObject({
      ok: false,
      code: "offline",
      permanent: false,
      held: { targetCard: "app", targetPlace: "mac", turnstileSecret: null },
    });
    const pending = await resolveHook(deps({ submit: toCard }, { token: false }), "board", "submit", false);
    expect(pending).toMatchObject({ ok: false, status: 503, code: "token-pending", permanent: false });
  });

  it("resolves a card target from the map, with the hook token and the place of the card", async () => {
    expect(await resolveHook(deps({ submit: toCard }), "board", "submit", false)).toEqual({
      ok: true,
      dispatch: {
        url: "https://app.example.com/api/hooks/in?x=1",
        method: "POST",
        headers: {
          "cf-access-client-id": "hooks.access",
          "cf-access-client-secret": "hooks-secret",
          "x-kitshn-site": "board",
        },
      },
      targetCard: "app",
      targetPlace: "mac",
      turnstileSecret: null,
    });
  });

  it("fails for good when the hook, the target, the grant or its Wire went, and for a while when paused", async () => {
    const cases: Array<[HookResolveDeps, string, ReturnType<typeof failure>]> = [
      [deps({}), "submit", { status: 404, code: "not-found", permanent: true }],
      [
        deps({ submit: { target: toCard.target } }),
        "submit",
        { status: 403, code: "refused", permanent: true },
      ],
      [deps({ submit: toCard }, { wires: [] }), "submit", { status: 403, code: "refused", permanent: true }],
      [
        deps({ submit: { ...toCard, target: { ...toCard.target, cardId: "gone" } } as HookConfig }),
        "submit",
        { status: 404, code: "not-found", permanent: true },
      ],
      [
        deps({ submit: toCard }, { pauseMode: "pause" }),
        "submit",
        { status: 503, code: "paused", permanent: false },
      ],
    ];
    for (const [input, name, expected] of cases)
      expect(failure(await resolveHook(input, "board", name, false))).toEqual(expected);
  });

  it("reads an external URL from its store and refuses every unsafe address for good", async () => {
    const at = (url: string) => deps({ notify: toUrl }, { store: () => url });
    const ok = await resolveHook(at("https://hooks.example.org/in"), "board", "notify", false);
    expect(ok).toMatchObject({ ok: true, dispatch: { url: "https://hooks.example.org/in", headers: {} } });
    for (const url of [
      "http://hooks.example.org/in",
      "https://localhost/in",
      "https://127.0.0.1/in",
      "https://10.0.0.8/in",
      "https://192.168.1.1/in",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/in",
      "https://[fd00::1]/in",
      "https://0x7f.1/in",
      "https://printer.internal/in",
      "https://hooks.example.org:8443/in",
      "https://board.example.com/_kitshn/hook/notify",
      "https://kit.example.com/op/x",
      "not a url",
    ]) {
      const resolution = await resolveHook(at(url), "board", "notify", false);
      expect(failure(resolution), url).toMatchObject({ permanent: true });
      // The URL comes from a secret: no message names its host.
      if (!resolution.ok && URL.canParse(url))
        expect(resolution.message, url).not.toContain(new URL(url).hostname);
    }
  });

  it("keeps trying when a store key is missing, and reads the Turnstile secret only when asked", async () => {
    expect(failure(await resolveHook(deps({ notify: toUrl }), "board", "notify", false))).toEqual({
      status: 502,
      code: "store",
      permanent: false,
    });
    const guarded = { ...toCard, turnstile: { secretStore: { storeId: "vault", key: "TURNSTILE" } } };
    const withStore = deps({ submit: guarded as HookConfig }, { store: (ref) => `secret-of-${ref.key}` });
    expect(await resolveHook(withStore, "board", "submit", true)).toMatchObject({
      turnstileSecret: "secret-of-TURNSTILE",
    });
    expect(await resolveHook(withStore, "board", "submit", false)).toMatchObject({ turnstileSecret: null });
    // A grant that lost the store fails for good.
    const noStore = deps(
      { submit: guarded as HookConfig },
      { wires: [wire("app", { card: "app" }, "alice", { level: "use" })] },
    );
    expect(failure(await resolveHook(noStore, "board", "submit", true))).toMatchObject({ permanent: true });
  });
});

describe("queueSitesOnPlace", () => {
  it("names only the sites with a queue hook to a card on that place", () => {
    const queued = { ...toCard, delivery: "queue" } as HookConfig;
    expect(queueSitesOnPlace(deps({ submit: queued }).graph, "mac" as CardId)).toEqual(["board"]);
    expect(queueSitesOnPlace(deps({ submit: queued }).graph, "other" as CardId)).toEqual([]);
    expect(queueSitesOnPlace(deps({ submit: toCard }).graph, "mac" as CardId)).toEqual([]);
  });
});
