import { describe, expect, it } from "vitest";
import { liveRules } from "./tunnel-rules.ts";

describe("liveRules (#783)", () => {
  const app = { hostname: "app.example.com", service: "https://localhost:1" };
  const end = { service: "http_status:404" };
  const answer = (ingress: unknown, more: object = {}) => ({ config: { ingress, ...more } });

  it("reads every documented rule with all its settings, and those of the whole tunnel", () => {
    const access = { required: true, teamName: "team", audTag: ["one", "two"] };
    expect(
      liveRules({
        tunnel_id: "tun-1",
        version: 3,
        source: "cloudflare",
        ...answer(
          [
            { ...app, path: "^/api", originRequest: { noTLSVerify: false, access } },
            { ...app, path: "", originRequest: {} },
            end,
          ],
          { originRequest: { noTLSVerify: true, connectTimeout: 10 }, "warp-routing": { enabled: false } },
        ),
      }),
    ).toEqual([
      { ...app, path: "^/api", originRequest: { noTLSVerify: false, connectTimeout: 10, access } },
      { ...app, originRequest: { noTLSVerify: true, connectTimeout: 10 } },
    ]);
    expect(liveRules(answer([{ ...app, originRequest: {} }, end]))).toEqual([app]);
  });

  it.each([{}, { config: null }, { config: {} }, answer([]), answer([end])])(
    "reads %j as a tunnel that serves no hostname",
    (empty) => expect(liveRules(empty)).toEqual([]),
  );

  it("takes no part in where the rules without a hostname lead, because kitshn writes its own", () =>
    expect(
      liveRules(answer([{ path: "/x", ...end }, app, { hostname: "", service: "http://localhost:80" }])),
    ).toEqual([app]));

  it.each([
    ["no answer", undefined],
    ["a list", answer({})],
    ["a last rule for one hostname", answer([app])],
    ["a last rule for one path", answer([app, { path: "/x", ...end }])],
    ["a rule with no service", answer([{ hostname: "app.example.com" }, end])],
    ["a check of another shape", answer([{ ...app, originRequest: { access: { required: true } } }, end])],
    [
      "a check for every audience",
      answer([{ ...app, originRequest: { access: { required: true, teamName: "team", audTag: [] } } }, end]),
    ],
    ["a file on the machine", { source: "local", ...answer([app, end]) }],
  ])("uses no answer with %s", (_, odd) => expect(liveRules(odd)).toBeNull());
});
