import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sha = "a".repeat(40);
const other = "b".repeat(40);
const root = join(import.meta.dirname, "..");
const open = {
  id: "pr",
  url: "https://example.org/pull/1",
  state: "OPEN",
  isDraft: false,
  headRefOid: sha,
  isMergeQueueEnabled: true,
  statusCheckRollup: { state: "SUCCESS" },
  mergeQueueEntry: null,
  autoMergeRequest: null,
};
const queued = { ...open, mergeQueueEntry: { state: "QUEUED", headCommit: { oid: sha } } };
const pending = { ...open, statusCheckRollup: { state: "PENDING" } };
const auto = { ...pending, autoMergeRequest: { enabledAt: "2026-01-01T00:00:00Z" } };
const merged = { ...open, state: "MERGED" };

// Use the real shell and jq. Only the GitHub transport is a fixture.
function sandbox<T>(script: string, run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-delivery-"));
  try {
    writeFileSync(join(dir, "gh"), "#!/bin/bash\nset -eu\n" + script, { mode: 0o755 });
    return run(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function shell(dir: string, args: string[], env: Record<string, string>) {
  const result = spawnSync("bash", ["-eo", "pipefail", ...args], {
    cwd: dir,
    env: { PATH: dir + ":" + process.env.PATH, ...env },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    calls: existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "",
  };
}

function queue(before: object, after?: object, error = "") {
  const response = (pullRequest?: object) => JSON.stringify({ data: { repository: { pullRequest } } });
  return sandbox(
    `case "$*" in
       *'query($owner:'*)
         if [[ -e calls ]]; then
           echo "$AFTER"
           [[ "$ERROR" != query ]]
         else
           echo "$BEFORE"
         fi ;;
       *) echo "$*" >> calls; [[ "$ERROR" != mutation ]] ;;
     esac`,
    (dir) => {
      return shell(dir, [join(root, "scripts/queue-pr.sh"), "1", sha], {
        BEFORE: response(before),
        AFTER: response(after),
        ERROR: error,
      });
    },
  );
}

for (const [before, after, mutation] of [
  [open, queued, "enqueuePullRequest"],
  [pending, auto, "enablePullRequestAutoMerge"],
  [{ ...open, isMergeQueueEnabled: false }, merged, "pr merge"],
] as const) {
  test(mutation + " pins the reviewed revision and needs a fresh acceptance", () => {
    const result = queue(before, after);
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toContain(mutation);
    if (mutation === "pr merge") expect(result.calls).toContain("--match-head-commit " + sha);
    else {
      expect(result.calls).toContain("head=" + sha);
      expect(result.calls).toContain("expectedHeadOid: $head");
    }
    expect(queue(before, before).status).not.toBe(0);
    expect(queue(before, before, "mutation").status).not.toBe(0);
    expect(queue(before, after, "query").status).not.toBe(0);
    expect(queue(before, { ...after, headRefOid: other }).status).not.toBe(0);
  });
}

test("confirmed acceptance is idempotent, including after a lost response", () => {
  for (const before of [queued, auto, merged]) {
    const result = queue(before);
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toBe("");
  }
  expect(queue(open, queued, "mutation").status).toBe(0);
});

test("unknown, stale or refused state stops before a mutation", () => {
  for (const before of [
    {},
    { ...open, isDraft: true },
    { ...open, state: "CLOSED" },
    { ...open, statusCheckRollup: null },
    { ...open, statusCheckRollup: { state: "FAILURE" } },
    { ...auto, autoMergeRequest: {} },
    { ...merged, headRefOid: other },
    { ...queued, mergeQueueEntry: { state: "QUEUED", headCommit: { oid: other } } },
    { ...queued, mergeQueueEntry: { state: "UNMERGEABLE", headCommit: { oid: sha } } },
  ]) {
    const result = queue(before);
    expect(result.status, result.output).not.toBe(0);
    expect(result.calls).toBe("");
  }
});

test("live discovery fails on an empty result or a broken recipe", () => {
  sandbox("exit 1", (dir) => {
    const run = (repos: string[]) =>
      shell(
        dir,
        [
          "-c",
          `node --input-type=module -e '
        globalThis.fetch = async () => Response.json(JSON.parse(process.env.REPOS));
        process.argv.push("check-app-recipes.ts", "--live");
        await import(process.env.SCRIPT);
      '`,
        ],
        {
          REPOS: JSON.stringify(repos.map((full_name) => ({ full_name, private: false, archived: false }))),
          SCRIPT: join(root, "scripts/check-app-recipes.ts"),
          GITHUB_REPOSITORY: "fixtures/example",
        },
      );
    const file = join(dir, "kitshn.recipe.ts");
    writeFileSync(
      file,
      'import {defineApp, site} from "kitshn"; export default defineApp(site({output: "site"}));',
    );
    const local = ["fixtures/example"];
    const valid = run(local);
    expect(valid.status, valid.output).toBe(0);
    expect(run([]).status).not.toBe(0);
    writeFileSync(file, "export default {};");
    expect(run(local).status).not.toBe(0);
  });
});

function workflow(name: string) {
  return Bun.YAML.parse(readFileSync(join(root, ".github/workflows", name + ".yml"), "utf8")) as {
    on: Record<string, unknown>;
    permissions: { contents: string };
    jobs: Record<
      string,
      {
        permissions?: { contents: string };
        steps: {
          uses?: string;
          run?: string;
          with?: Record<string, unknown>;
          env?: Record<string, string>;
        }[];
      }
    >;
  };
}
const edge = workflow("edge");
const publish = edge.jobs.publish!;

test("the combined revision gets the same offline checks and only publication can write", () => {
  expect(edge.on.pull_request).toBeNull();
  expect(edge.on.merge_group).toMatchObject({ types: ["checks_requested"] });
  expect(Object.keys(workflow("recipe-compat").on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  expect(edge.permissions.contents).toBe("read");
  for (const [name, job] of Object.entries(edge.jobs)) {
    expect((job.permissions ?? edge.permissions).contents).toBe(name === "publish" ? "write" : "read");
    for (const step of job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"))) {
      expect(name).not.toBe("publish");
      expect(step.with?.["persist-credentials"]).toBe(false);
      if (name === "check") expect(step.with?.ref).toContain("github.sha");
      else expect(step.with?.ref).toBe("${{ needs.check.outputs.sha }}");
    }
  }
});

test("publication rejects other refs, a different revision and corrupt artifacts", () => {
  const step = publish.steps.find((step) => step.env?.GH_TOKEN)!;
  expect(step.env?.KITSHN_SHA).toBe("${{ needs.check.outputs.sha }}");
  sandbox(
    `echo "$*" >> calls
    case "$*" in
      "release view edge") [[ -n "$EXISTING" ]] ;;
      "release view "*) exit 1 ;;
      "api --method PATCH "*) [[ "$EXISTING" != stale ]] ;;
      "api "*) echo "$TAG_SHA" ;;
    esac`,
    (dir) => {
      mkdirSync(join(dir, "release"));
      const file = join(dir, "release/kitshn.mjs");
      writeFileSync(file, "fixture");
      expect(shell(dir, ["-c", "cd release && sha256sum kitshn* > SHA256SUMS"], {}).status).toBe(0);
      function run(env: Record<string, string>) {
        return shell(dir, ["-c", step.run!], {
          DEFAULT_BRANCH: "trunk",
          GITHUB_REF: "refs/heads/trunk",
          GITHUB_SHA: sha,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GH_REPO: "fixtures/example",
          EXISTING: "",
          TAG_SHA: sha,
          KITSHN_SHA: sha,
          PR: "",
          ...env,
        });
      }
      for (const env of [
        { GITHUB_REF: "refs/heads/feature" },
        { GITHUB_REF: "refs/heads/Trunk" },
        { GITHUB_REF: "refs/tags/trunk" },
        { GITHUB_SHA: other },
        { PR: "0" },
        { GITHUB_EVENT_NAME: "merge_group" },
        { PR: "1", GITHUB_EVENT_NAME: "push" },
      ])
        expect(run(env).status).not.toBe(0);
      writeFileSync(file, "tampered");
      expect(run({}).status).not.toBe(0);
      expect(existsSync(join(dir, "calls"))).toBe(false);
      writeFileSync(file, "fixture");
      const pr = run({ PR: "1", GITHUB_SHA: other });
      expect(pr.status, pr.output).toBe(0);
      expect(pr.calls).toContain("create pr-1-" + sha.slice(0, 12));
      expect(pr.calls).not.toContain("create edge");
      expect(pr.calls).not.toContain("PATCH");
      expect(pr.calls).toContain("--target " + sha);
      const release = run({ GITHUB_EVENT_NAME: "push" });
      expect(release.status, release.output).toBe(0);
      expect(release.calls).toContain("create edge-" + sha.slice(0, 12));
      expect(release.calls).toContain("create edge ");
      expect(run({ TAG_SHA: other }).status).not.toBe(0);
      const stale = run({ EXISTING: "stale" });
      expect(stale.status).not.toBe(0);
      expect(stale.calls).not.toContain("upload edge");
      const update = run({ EXISTING: "yes" });
      expect(update.status, update.output).toBe(0);
      expect(update.calls).toContain("git/refs/tags/edge -f sha=" + sha + " -F force=false");
      expect(update.calls).toContain("upload edge");
    },
  );
});
