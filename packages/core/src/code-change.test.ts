import { expect, it } from "vitest";
import { codeChangeText, compareLink } from "./code-change.ts";

const commit = (sha: string, more: object = {}) => ({
  repoId: "7",
  repo: "acme/shop",
  sha: sha.repeat(40),
  ...more,
});
const plain = "The code or its files change. kitshn does not show how.";

it("compares two commits of one repository, also after it got another name", () => {
  const text = codeChangeText(commit("a", { repo: "acme/old" }), commit("b"));
  expect(text).toContain("kitshn does not know whether the files are really those");
  expect(compareLink(text)).toEqual({
    words: expect.stringMatching(/^The code or its files change\. The runs .*: $/),
    url: `https://github.com/acme/shop/compare/${"a".repeat(40)}...${"b".repeat(40)}`,
  });
});
it("compares nothing without two different commits of the same repository number", () => {
  for (const [before, now] of [
    [undefined, commit("b")],
    [commit("a"), undefined],
    [commit("a"), commit("a")],
    [commit("a", { repoId: "8" }), commit("b")],
  ] as const)
    expect(codeChangeText(before, now)).toBe(plain);
});
it("makes a link of nothing else", () => {
  const real = codeChangeText(commit("a"), commit("b"));
  for (const text of [
    plain,
    `Command: ${real}`,
    real.replace("github.com", "github.com.example.com"),
    real.replace("compare", "blob"),
    `${real}?x=1`,
    "The code or its files change. See: https://example.com/",
  ])
    expect(compareLink(text), text).toBeNull();
});
