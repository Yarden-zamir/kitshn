import { describe, expect, it } from "vitest";
import {
  fillKeyRefs,
  headerNameProblem,
  httpActionKeyRefs,
  keyRefsOf,
  outsideUrlProblem,
} from "./http-rules.ts";

describe("key references", () => {
  it("finds {secret:KEY} and {value:KEY} once each and leaves any other brace as text", () => {
    expect(
      keyRefsOf("Bearer {secret:API_TOKEN} {secret:API_TOKEN} {value:ACCOUNT} {name} {secret:} {x:Y}"),
    ).toEqual([
      { kind: "secret", key: "API_TOKEN" },
      { kind: "value", key: "ACCOUNT" },
    ]);
    expect(
      fillKeyRefs("a={secret:A}&b={value:B}&c={c}", (ref) => (ref.kind === "secret" ? "s3cret" : "plain")),
    ).toBe("a=s3cret&b=plain&c={c}");
  });

  it("reads the keys of the headers and the body together", () => {
    expect(
      httpActionKeyRefs({ headers: { authorization: "Bearer {secret:T}" }, body: '{"id":"{value:ID}"}' }),
    ).toEqual([
      { kind: "secret", key: "T" },
      { kind: "value", key: "ID" },
    ]);
  });
});

describe("outsideUrlProblem", () => {
  it("refuses kitshn's own hosts and zones besides the SSRF rules", () => {
    const at = (url: string) => outsideUrlProblem(new URL(url), ["kit.example.com"], ["example.org"]);
    expect(at("https://api.github.com/user")).toBeNull();
    expect(at("https://KIT.example.com./x")).not.toBeNull();
    expect(at("https://app.example.org../x")).not.toBeNull();
    expect(at("https://localhost../")).not.toBeNull();
    expect(at("https://app.example.org/")).not.toBeNull();
    expect(at("https://example.org/")).not.toBeNull();
    expect(at("https://127.0.0.1/")).not.toBeNull();
    expect(at("http://api.github.com/")).not.toBeNull();
  });
});

describe("headerNameProblem", () => {
  it("allows authorization and refuses hop, cookie and kitshn headers", () => {
    expect(headerNameProblem("Authorization")).toBeNull();
    for (const name of [
      "host",
      "cookie",
      "cf-connecting-ip",
      "x-kitshn-x",
      "x-forwarded-for",
      "sec-x",
      "a b",
    ])
      expect(headerNameProblem(name), name).not.toBeNull();
  });
});
