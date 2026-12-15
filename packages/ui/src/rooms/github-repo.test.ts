// @vitest-environment node
import type { RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { canRunImmediately, matchDropPayload } from "./drop/matchers.ts";
import { payloadOf } from "./drop/normalize.ts";
import { githubRepoOf, parseGithubRepo } from "./github-repo.ts";

const tree = "https://github.com/Example/Sample/tree/main";

describe("GitHub repository identity", () => {
  it("shows the whole repository for confirmation before a tree drop can deploy", async () => {
    const choices = await matchDropPayload(payloadOf({ urls: [tree] }), {
      roomId: "team" as RoomId,
      machines: [],
      zones: [],
      edgePlugins: null,
    });
    expect(choices.map((choice) => choice.id)).toEqual(["github:repo"]);
    expect(choices[0]?.description).toContain("example/sample");
    expect(canRunImmediately(choices)).toBeNull();
  });

  it.each([
    "Example/Sample",
    " Example/Sample.git/ ",
    "github.com/Example/Sample",
    "http://github.com/Example/Sample",
  ])("accepts %s only in the wizard", (input) => {
    expect(parseGithubRepo(input)).toBe("example/sample");
    expect(githubRepoOf(input)).toBeNull();
  });

  it.each([
    "Example/Sample/tree/main",
    "Example/.",
    "Example/..",
    "Example/.git",
    "Example/",
    "Example/a b",
    "https://other/sample",
    "ftp://github.com/Example/Sample",
  ])("rejects invalid wizard input %s", (input) => {
    expect(parseGithubRepo(input)).toBeNull();
  });

  it.each([
    tree,
    "https://www.github.com/Example/Sample.git/",
    "https://github.com/Example/Sample?tab=readme#intro",
    "https://github.com/Example/Sample/blob/main/README.md",
  ])("reads %s", (input) => {
    expect(githubRepoOf(input)).toBe("example/sample");
    expect(parseGithubRepo(input)).toBe("example/sample");
  });

  it.each([
    "https://github.com.example.org/Example/Sample",
    "https://gist.github.com/Example/Sample",
    "https://gitlab.com/Example/Sample",
    "https://github.com@other.example/Example/Sample",
    "https://other.example@github.com/Example/Sample",
    "https://github.com:8443/Example/Sample",
    "https://github.com/settings/profile",
    "https://github.com/users/example",
    "https://github.com/Example/%2e%2e/Other/Sample",
    `https://github.com/${"a".repeat(40)}/Sample`,
    `https://github.com/Example/${"a".repeat(101)}`,
    "https://github.com/Example",
    "https://github.com/Example//Sample",
    "https://github.com/Example/.git",
    "https://github.com/Example/a%2Fb",
    "https://github.com/Example/../Other/Sample",
    "https://github.com/Example/Sample/../../Other/Repo",
    "https://github.com/-bad/Sample",
  ])("rejects %s", (input) => {
    expect(githubRepoOf(input)).toBeNull();
    expect(parseGithubRepo(input)).toBeNull();
  });
});
