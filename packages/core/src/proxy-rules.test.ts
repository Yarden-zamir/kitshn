import { expect, it } from "vitest";
import { proxyRulePathProblem, proxySlug } from "./proxy-rules.ts";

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

it("names a mesh slug after the card name and the short card id", () => {
  const cases: readonly [string, string, string | null][] = [
    ["card-7f3a1b", "Anthropic API", "anthropic-api-7f3a1b"],
    ["ep1", "  ¡Open--AI!  ", "open-ai-ep1"],
    ["ep1", "!!!", null],
    ["card-1", "", null],
    ["card-7f3a1b", "x".repeat(80), `${"x".repeat(56)}-7f3a1b`],
    ["card-7f3a1b", "Thing 7f3a1b", "thing-7f3a1b"],
    ["7f3a1b", "7F3A1B", "7f3a1b"],
    ["---", "Plain", "plain"],
  ];
  for (const [cardId, name, slug] of cases) expect(proxySlug(cardId, name), name).toBe(slug);
});
