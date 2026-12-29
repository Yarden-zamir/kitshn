import { expect, test } from "bun:test";
import { DEFAULT_DEPLOY_REFS, deployRefs, refNames, refsOf } from "./deploy-refs.ts";

test("a card that names no refs deploys from main, and an empty list from nothing", () => {
  expect(refNames(deployRefs({ repo: "ann/shop" }))).toBe("main");
  expect(refNames(deployRefs({ trustedRefs: [] }))).toBe("none");
  expect(DEFAULT_DEPLOY_REFS).toEqual(["refs/heads/main"]);
});

test("the names that people read come back as the same refs", () => {
  const refs = [
    "refs/heads/main",
    "refs/heads/release/*",
    "refs/tags/v*",
    "refs/heads/refs/odd",
    "refs/heads/a,b",
  ];
  expect(refNames(refs)).toBe("main, release/*, tag v*, refs/heads/refs/odd, a,b");
  expect(refsOf(refs.map((ref) => refNames([ref])).join("\n"))).toEqual(refs);
  expect(refsOf(" main \n\nmain\n")).toEqual(["refs/heads/main"]);
});

test("a name that matches nothing is refused with its reason", () => {
  expect(refsOf(" \n")).toBe("Name at least one branch or tag.");
  expect(refsOf("main dev")).toContain("holds a space");
  expect(refsOf("release/*/x")).toContain("only at its end");
});
