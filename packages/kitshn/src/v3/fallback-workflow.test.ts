import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { fallbackProblems, workflowLacks } from "./fallback-workflow.ts";
import type { Apps } from "./recipe.ts";

const GUIDE = `name: Build
on:
  # kitshn starts it when no machine can.
  workflow_dispatch:
    inputs:
      sha: { type: string, required: true }
      pr:
        type: string
  pull_request:
    types: [opened, synchronize]
jobs:
  build:
    env:
      tag: v1
`;

describe("workflowLacks", () => {
  it.each([
    [GUIDE, "github.pr_synced", null],
    [GUIDE, "github.tagged", "the input tag"],
    [
      GUIDE.replace("  pull_request:", "  push:"),
      "github.pr_synced",
      "the trigger pull_request, which checks the pull requests of strangers",
    ],
    [
      GUIDE.replace(
        "type: string\n  pull",
        "required: true\n      by: { required: true, default: kitshn }\n  pull",
      ),
      "github.tagged",
      "the input tag and a default for pr, which it requires and kitshn does not send",
    ],
    // The workflow for pull requests calls it for strangers.
    [GUIDE.replace("  pull_request:", "  workflow_call:"), "github.pr_synced", null],
    ["on: push\n", "github.pushed", "the trigger workflow_dispatch with the inputs sha and branch"],
    ["on: [push, workflow_dispatch]", "github.tagged", "the inputs sha and tag"],
    ["on:\n- push\n- workflow_dispatch\n", "github.tagged", "the inputs sha and tag"],
    ['"on":\n  workflow_dispatch: { inputs: { sha: {}, tag: {} } }\n', "github.tagged", null],
    [
      "on:\r\n    workflow_dispatch:\r\n        inputs:\r\n            sha:\r\n            branch:\r\n",
      "github.pushed",
      null,
    ],
    ["on: [push", "github.pushed", "a form that YAML can read"],
    ["", "github.pushed", "the trigger workflow_dispatch with the inputs sha and branch"],
    // The words elsewhere do not count.
    [
      "jobs:\n  workflow_dispatch:\n    inputs:\n      sha:\n",
      "github.pushed",
      "the trigger workflow_dispatch with the inputs sha and branch",
    ],
    ["on:\n  workflow_dispatch: # inputs: sha branch\n", "github.pushed", "the inputs sha and branch"],
  ] as const)("reads %j for %s", async (text, on, lacks) => {
    expect(await workflowLacks(text, on)).toBe(lacks);
  });
});

it("takes the workflow of the guide", async () => {
  const guide = readFileSync(new URL("../../../../docs/user/commit-builds.md", import.meta.url), "utf8");
  const [, workflow = ""] = /```yaml\n(on:[^]*?)```/.exec(guide) ?? [];
  expect(workflow).toContain("workflow_dispatch");
  expect(await workflowLacks(workflow, "github.pr_synced")).toBeNull();
});

it("finds the workflows of the repository from the folder of the recipe, and names what is missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "kitshn-fallback-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const dir = join(root, "apps", "web");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, ".git"));
  const sub = (fallback?: string) => ({ on: "github.tagged", ...(fallback && { fallback }) });
  const apps = { web: { subscriptions: { release: sub("build.yml"), other: sub() } } } as unknown as Apps;
  expect(await fallbackProblems(dir, apps)).toEqual([
    "web.subscriptions.release: .github/workflows/build.yml is not there.",
  ]);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".github", "workflows", "build.yml"), GUIDE);
  expect(await fallbackProblems(dir, apps)).toEqual([
    "web.subscriptions.release: .github/workflows/build.yml lacks the input tag.",
  ]);
});
