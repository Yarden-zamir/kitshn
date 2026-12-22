import { expect, it } from "vitest";
import { proxyRulePathProblem } from "./proxy-rules.ts";

it("takes an exact path or a /* prefix", () => {
  for (const path of ["/v1/messages", "/v1/*", "/", "/*", "/v1/models/gpt-5", "/v1/a%2eb"])
    expect(proxyRulePathProblem(path), path).toBeNull();
});

it("refuses paths that could slip past the match on the final upstream path", () => {
  const bad = [
    "",
    "v1/messages",
    "/v1/*/x",
    "/v1*",
    "/v1//x",
    "/v1/messages/",
    "/v1/messages?x=1",
    "/v1/..;/admin",
    "/v1/%2fadmin",
    "/v1/%2E%2E/admin",
    "/v1/.env",
    "/v1/../admin",
    "/v1\\admin",
    "/v1/\u0000",
    `/${"x".repeat(512)}`,
  ];
  for (const path of bad) expect(proxyRulePathProblem(path), path).toBeTypeOf("string");
});
