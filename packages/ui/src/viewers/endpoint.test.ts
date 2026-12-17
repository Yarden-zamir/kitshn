// @vitest-environment node
// The proxy v2 form of the map: route rules, several secret headers and extra response headers, each checked before
// `proxy.configure`, a one-header config that reads and saves as before, and the answers of the token ops.
import { PROXY_TOKEN_MAX_TTL_MS, type CardId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { capabilityCard } from "../rooms/capability-card.ts";
import { DEMO_RULED_PROXY } from "../rooms/demo.ts";
import {
  DEFAULT_TOKEN_LIFETIME,
  configureInput,
  decodeIssued,
  decodeTokens,
  endpointLine,
  endpointOf,
  exposeProblem,
  formOf,
  formProblems,
  inputOf,
  joinProxyPath,
  lifetimeDays,
  rulePathProblem,
  tokenCurl,
  tokenEndsAt,
  type EndpointForm,
} from "./endpoint.ts";

const ruled = capabilityCard({
  id: "openai",
  roomId: "r",
  name: "OpenAI API",
  capabilities: { proxy: DEMO_RULED_PROXY as never },
  links: [{ relation: "uses", toCardId: "secrets", config: {} }],
  grantedBy: { proxy: "you" },
});

const form = (over: Partial<EndpointForm>): EndpointForm => ({
  ...formOf(null),
  baseUrl: "https://api.example.com",
  storeId: "secrets",
  key: "API_KEY",
  ...over,
});

describe("a proxy of v2", () => {
  it("reads several secret headers, rules and response headers, and saves them back unchanged", () => {
    const config = endpointOf(ruled);
    expect(config).toMatchObject({
      auth: { storeId: "secrets", key: "OPENAI_API_KEY", header: "authorization", prefix: "Bearer " },
      moreAuth: [{ key: "OPENAI_ORG_ID", header: "openai-organization" }],
      rules: DEMO_RULED_PROXY.rules,
      exposeHeaders: ["x-ratelimit-remaining-requests"],
    });
    expect(endpointLine(ruled)).toBe("api.openai.com · authorization +1");
    const sent = configureInput(ruled.id, inputOf(formOf(config)));
    expect(sent).toEqual({ cardId: "openai", proxy: DEMO_RULED_PROXY, vaultId: "secrets" });
  });

  it("sends one secret header as one object, as a Worker before v2 reads it", () => {
    const sent = configureInput("p" as CardId, inputOf(form({ header: "x-api-key" })));
    expect(sent.proxy).toEqual({
      baseUrl: "https://api.example.com",
      auth: { key: "API_KEY", header: "x-api-key" },
    });
  });

  it("lets each rule name its methods, and keeps top-level methods with no rules", () => {
    const withRules = inputOf(
      form({ methods: ["GET"], rules: [{ methods: ["POST", "GET"], path: " /v1/* " }] }),
    );
    expect(withRules.methods).toBeUndefined();
    expect(withRules.rules).toEqual([{ methods: ["GET", "POST"], path: "/v1/*" }]);
    expect(inputOf(form({ methods: ["GET"] })).methods).toEqual(["GET"]);
  });
});

describe("rule paths", () => {
  it("takes an exact path or a /* prefix", () => {
    for (const path of ["/v1/messages", "/v1/*", "/", "/v1/models/gpt-5"])
      expect(rulePathProblem(path), path).toBeUndefined();
  });

  it("refuses paths that could slip past the match on the final upstream path", () => {
    const bad = [
      "",
      "v1/messages",
      "/v1/*/x",
      "/v1*",
      "/v1/messages?x=1",
      "/v1/..;/admin",
      "/v1/%2fadmin",
      "/v1/%2E%2E/admin",
      "/v1/.env",
      "/v1/../admin",
      "/v1\\admin",
    ];
    for (const path of bad) expect(rulePathProblem(path), path).toBeDefined();
  });

  it("refuses a rule with no method and two equal rules", () => {
    expect(formProblems(form({ rules: [{ methods: [], path: "/v1" }] })).rules).toBe("/v1 allows no method.");
    expect(
      formProblems(
        form({
          rules: [
            { methods: ["GET", "POST"], path: "/v1" },
            { methods: ["POST", "GET"], path: "/v1" },
          ],
        }),
      ).rules,
    ).toBe("Two rules are the same.");
  });
});

describe("response headers", () => {
  it("adds plain headers and refuses those that change the security of the host", () => {
    expect(exposeProblem("x-ratelimit-remaining, retry-after")).toBeUndefined();
    for (const name of [
      "set-cookie",
      "Location",
      "access-control-allow-origin",
      "strict-transport-security",
      "link",
      "x-kitshn-attest",
      "cache-control",
    ])
      expect(exposeProblem(`retry-after, ${name}`), name).toMatch(/never passes on/);
    expect(exposeProblem("x-a x-a")).toBe("A response header is named twice.");
    expect(exposeProblem("bad header()")).toMatch(/is no header name/);
  });
});

describe("secret headers", () => {
  it("allows up to four from the same card, each with its own header", () => {
    const row = (n: number) => ({ key: `KEY_${n}`, header: `x-key-${n}`, prefix: "" });
    expect(formProblems(form({ moreAuth: [row(1), row(2), row(3)] })).moreAuth).toBeUndefined();
    expect(formProblems(form({ moreAuth: [row(1), row(2), row(3), row(4)] })).moreAuth).toBe(
      "At most 4 secret headers.",
    );
    expect(formProblems(form({ header: "x-key-1", moreAuth: [row(1)] })).moreAuth).toBe(
      "Two secret headers have the same name.",
    );
    expect(
      formProblems(form({ moreAuth: [row(1)], headers: [{ name: "x-key-1", value: "v" }] })).moreAuth,
    ).toBe("A fixed header already sets x-key-1.");
  });
});

describe("issued tokens", () => {
  it("reads the token list including orphaned Wire-removed rows (endsAt: null) and active flags", () => {
    expect(
      decodeTokens({
        tokens: [
          {
            memberId: "m2",
            name: "",
            endsAt: 20,
            active: true,
            rules: [{ methods: ["GET"], path: "/v1/*" }],
          },
          { memberId: "m1", name: "CI", endsAt: 10, active: false, createdAt: 1, rules: "bad" },
          { memberId: "m3", name: "Orphan", endsAt: null, active: false, rules: null },
          { name: "no member", endsAt: 5 },
        ],
      }),
    ).toEqual([
      { memberId: "m1", name: "CI", endsAt: 10, active: false, createdAt: 1, rules: null },
      {
        memberId: "m2",
        name: "m2",
        endsAt: 20,
        active: true,
        createdAt: null,
        rules: [{ methods: ["GET"], path: "/v1/*" }],
      },
      { memberId: "m3", name: "Orphan", endsAt: null, active: false, createdAt: null, rules: null },
    ]);
    expect(() => decodeTokens({})).toThrow();
  });

  it("takes only a kitshn proxy grant as the token of an issue", () => {
    const token = `kitshn_proxy_grant_m1.nonce.${"a".repeat(43)}`;
    expect(decodeIssued({ token, memberId: "m1", endsAt: 9 })).toEqual({ token, memberId: "m1", endsAt: 9 });
    expect(() => decodeIssued({ token: "sk-live-123", memberId: "m1", endsAt: 9 })).toThrow();
  });

  it("gives every token an end of at most 365 days, defaults to 30d, and builds a curl on the join route", () => {
    expect(DEFAULT_TOKEN_LIFETIME).toBe("30d");
    expect(lifetimeDays(DEFAULT_TOKEN_LIFETIME)).toBe(30);
    expect(tokenEndsAt("365d", 0)).toBe(PROXY_TOKEN_MAX_TTL_MS);
    expect(tokenEndsAt("7d", 1000)).toBe(1000 + 7 * 86_400_000);
    expect(joinProxyPath("openai")).toBe("/join/proxy/openai");
    expect(tokenCurl("https://kitshn.example.com", "openai", "TOKEN")).toBe(
      'curl -H "Authorization: Bearer TOKEN" https://kitshn.example.com/join/proxy/openai/<path>',
    );
  });
});
