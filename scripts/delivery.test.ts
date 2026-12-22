import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DAEMON_STAMP } from "../packages/edge/src/v3/daemon-version.ts";
import { packRelease, stampRelease } from "../packages/edge/scripts/release.ts";
import { daemons as daemonFiles, fingerprint, select, verifiedRelease } from "./release.ts";

// Each integration test can launch dozens of shell, jq and archive processes on a busy runner.
setDefaultTimeout(30_000);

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
  [
    { ...pending, isMergeQueueEnabled: false, statusCheckRollup: { state: "EXPECTED" } },
    { ...auto, isMergeQueueEnabled: false },
    "enablePullRequestAutoMerge",
  ],
  [{ ...open, isMergeQueueEnabled: false }, merged, "pr merge"],
] as const) {
  test(
    mutation +
      " for " +
      before.statusCheckRollup.state +
      " pins the reviewed revision and needs a fresh acceptance",
    () => {
      const result = queue(before, after);
      expect(result.status, result.output).toBe(0);
      expect(result.calls).toContain(mutation);
      if (mutation === "pr merge")
        expect(result.calls.trim()).toBe("pr merge 1 --squash --match-head-commit " + sha);
      else {
        if (mutation === "enablePullRequestAutoMerge") expect(result.calls).toContain("mergeMethod: SQUASH");
        expect(result.calls).toContain("head=" + sha);
        expect(result.calls).toContain("expectedHeadOid: $head");
      }
      expect(queue(before, before).status).not.toBe(0);
      expect(queue(before, before, "mutation").status).not.toBe(0);
      expect(queue(before, after, "query").status).not.toBe(0);
      expect(queue(before, { ...after, headRefOid: other }).status).not.toBe(0);
    },
  );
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
        if?: string;
        needs?: string | string[];
        "runs-on"?: string;
        environment?: unknown;
        strategy?: { "fail-fast"?: boolean; matrix: { include: Record<string, string>[] } };
        concurrency?: { group: string; queue: string };
        permissions?: Record<string, string>;
        outputs?: Record<string, string>;
        steps: {
          if?: string;
          name?: string;
          "continue-on-error"?: boolean;
          "working-directory"?: string;
          id?: string;
          uses?: string;
          run?: string;
          with?: Record<string, unknown>;
          env?: Record<string, string>;
        }[];
      }
    >;
  };
}
test("the reusable workflow forwards one app as one argument and rejects invalid selectors", () => {
  const reusable = workflow("kitshn-deploy");
  expect(reusable.on.workflow_call).toMatchObject({ inputs: { app: { type: "string", default: "*" } } });
  expect(reusable.jobs.deploy!.concurrency).toEqual({
    group: "kitshn-${{ github.repository }}-${{ github.event.pull_request.number || github.ref }}",
    queue: "max",
  });
  const step = reusable.jobs.deploy!.steps.find((step) => step.env?.APP)!;
  expect(step.env?.APP).toBe("${{ inputs.app }}");
  const invoke = (app: string) =>
    spawnSync("bash", ["-ec", 'node() { printf "%s\\n" "$@"; }\n' + step.run], {
      env: { APP: app, SERVER: "https://example.org", RUNNER_TEMP: "/tmp" },
      encoding: "utf8",
    });
  const base = "/tmp/kitshn.mjs\ndeploy\n--server\nhttps://example.org\n";
  expect(invoke("*").stdout).toBe(base);
  expect(invoke("field-notes").stdout).toBe(base + "--app\nfield-notes\n");
  for (const length of [33, 100])
    expect(invoke("a".repeat(length)).stdout).toBe(base + "--app\n" + "a".repeat(length) + "\n");
  for (const app of ["", "--help", "a b", "a\nb", "a; echo bad", "a-"]) {
    const result = invoke(app);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  }
});

test("the reusable workflow caches npm only on request, with a root lockfile, outside pull requests", () => {
  const reusable = workflow("kitshn-deploy");
  expect(reusable.on.workflow_call).toMatchObject({
    inputs: { "npm-cache": { type: "boolean", default: false } },
  });
  const setup = reusable.jobs.deploy!.steps.find((step) => step.uses === "actions/setup-node@v7")!;
  expect(setup.with?.["node-version"]).toBe(24);
  expect(setup.with?.["package-manager-cache"]).toBeUndefined();
  const condition =
    "inputs.npm-cache && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && hashFiles('package-lock.json') != ''";
  for (const [key, value] of [
    ["cache", "npm"],
    ["cache-dependency-path", "package-lock.json"],
  ] as const)
    expect(setup.with?.[key]).toBe("${{ " + condition + " && '" + value + "' || '' }}");
});

const edge = workflow("edge");
const publish = edge.jobs.publish!;
const deploy = edge.jobs.deploy!;
const publishStep = publish.steps.find((step) => step.env?.GH_TOKEN)!;
const deployStep = deploy.steps.find((step) => step.env?.CLOUDFLARE_API_TOKEN)!;
const deliveryEnv = {
  DEFAULT_BRANCH: "trunk",
  GITHUB_REF: "refs/heads/trunk",
  GITHUB_SHA: sha,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GH_REPO: "fixtures/example",
  KITSHN_SHA: sha,
  PR: "",
};
const worker = "kitshn-edge.tar.gz";
const inputs = { worker: "a".repeat(64), cli: "b".repeat(64), daemon: "c".repeat(64) };
const manifest = { ...inputs, revision: sha, daemonRevision: sha };

test("only shipped bytes and build settings change the fingerprint", () => {
  sandbox("exit 1", (dir) => {
    const build = (root: string, names: string[]) => {
      mkdirSync(root);
      for (const name of names) writeFileSync(join(root, name), name);
    };
    const first = join(dir, "first"),
      second = join(dir, "second");
    build(first, ["js", "style"]);
    build(second, ["style", "js"]);
    const settings = join(dir, "flags");
    writeFileSync(settings, "aot");
    const before = fingerprint(first, [settings]);
    writeFileSync(join(dir, "test.ts"), "changed");
    expect(fingerprint(second, [settings])).toBe(before);
    writeFileSync(settings, "jit");
    expect(fingerprint(second, [settings])).not.toBe(before);
    writeFileSync(join(second, "js"), "new");
    expect(fingerprint(first)).not.toBe(fingerprint(second));
  });
});

test("stamp the daemon only after hashing and reject missing or ambiguous markers", () => {
  sandbox("exit 1", (dir) => {
    const out = join(dir, "bundle");
    mkdirSync(out);
    const worker = join(out, "worker.js");
    const tarball = join(dir, "release.tar.gz");
    const version = other.slice(0, 12);
    for (const text of ["", DAEMON_STAMP.repeat(2)]) {
      writeFileSync(worker, text);
      expect(() => stampRelease(out, tarball, version, version)).toThrow("exactly one daemon stamp");
    }
    const source = join(dir, "source.js");
    writeFileSync(source, JSON.stringify(DAEMON_STAMP));
    const hashes = [sha, other].map((revision) => {
      packRelease({ worker: source, assets: [], out, tarball });
      expect(readFileSync(worker, "utf8")).toBe(JSON.stringify(DAEMON_STAMP));
      const hash = fingerprint(out);
      stampRelease(out, tarball, version, revision.slice(0, 12));
      expect(readFileSync(worker, "utf8")).toBe(JSON.stringify(revision.slice(0, 12)));
      return hash;
    });
    expect(hashes[0]).toBe(hashes[1]);
  });
});

test("first or forced release, test-only, UI, CLI and native changes select the right daemon", () => {
  expect(select(inputs, other)).toMatchObject({
    release: true,
    rebuild: true,
    manifest: { daemonRevision: other },
  });
  expect(select(inputs, other, manifest)).toMatchObject({ release: false, rebuild: false });
  for (const part of ["worker", "cli"]) {
    const changed = { ...inputs, [part]: "d".repeat(64) };
    const next = select(changed, other, manifest);
    expect(next).toMatchObject({
      release: true,
      rebuild: false,
      manifest: { revision: other, daemonRevision: sha },
    });
    expect(select(changed, sha, next.manifest).release).toBe(false);
  }
  expect(select({ ...inputs, daemon: "e".repeat(64) }, other, manifest)).toMatchObject({
    release: true,
    rebuild: true,
    manifest: { daemonRevision: other },
  });
  const json = JSON.stringify(manifest);
  const sums = createHash("sha256").update(json).digest("hex") + "  release.json\n";
  expect(verifiedRelease(json, sums, sha)).toEqual(manifest);
  expect(() => verifiedRelease(json, sums, other)).toThrow();
  expect(() => verifiedRelease(json, "", sha)).toThrow();
  expect(() => verifiedRelease("{}", sums, sha)).toThrow();
});

function bundle(dir: string, contents: string, revision = sha, daemonRevision = revision) {
  mkdirSync(dir);
  writeFileSync(join(dir, "version"), revision.slice(0, 12));
  writeFileSync(join(dir, "daemon-version"), daemonRevision.slice(0, 12));
  writeFileSync(join(dir, "release.json"), JSON.stringify({ ...manifest, revision, daemonRevision }));
  writeFileSync(join(dir, "worker.js"), contents);
  writeFileSync(join(dir, "kitshn.mjs"), contents);
  const pack = shell(
    dir,
    [
      "-c",
      `tar -czf ${worker} ./version ./daemon-version ./worker.js && sha256sum kitshn* release.json > SHA256SUMS`,
    ],
    {},
  );
  expect(pack.status, pack.output).toBe(0);
}

test("the combined revision gets the same offline checks and only publication can write", () => {
  expect(edge.on.pull_request).toBeNull();
  expect(edge.on.merge_group).toMatchObject({ types: ["checks_requested"] });
  expect(Object.keys(workflow("recipe-compat").on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  expect(edge.permissions.contents).toBe("read");
  for (const [name, job] of Object.entries(edge.jobs)) {
    expect((job.permissions ?? edge.permissions).contents).toBe(name === "publish" ? "write" : "read");
    // Only the Windows builder job may ask for an OIDC token, and no job gets any other permission.
    const extra = Object.keys(job.permissions ?? {}).filter((key) => key !== "contents");
    expect(extra).toEqual(name === "windows-kitshn" ? ["id-token"] : []);
    if (name === "windows-kitshn") expect(job.permissions?.["id-token"]).toBe("write");
    for (const step of job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"))) {
      expect(name).not.toBe("publish");
      expect(step.with?.["persist-credentials"]).toBe(false);
      if (name === "source") expect(step.with?.ref).toContain("github.sha");
      else if (job.needs?.includes("source")) expect(step.with?.ref).toBe("${{ needs.source.outputs.sha }}");
      else expect(step.with?.ref).toBe("${{ needs.check.outputs.sha }}");
    }
  }
});

test("the required check rejects any failed, cancelled or skipped part", () => {
  const gate = edge.jobs.check!;
  expect(gate.if).toBe("always()");
  expect(gate.needs).toEqual(["source", "static", "tests", "workers", "browser", "packaging", "plan"]);
  const results = Object.fromEntries((gate.needs as string[]).map((id) => [id, { result: "success" }]));
  const run = () => shell(root, ["-c", gate.steps[0]!.run!], { RESULTS: JSON.stringify(results) }).status;
  expect(run()).toBe(0);
  for (const job of Object.values(results)) {
    for (const result of ["failure", "skipped", "cancelled", ""]) {
      job.result = result;
      expect(run()).not.toBe(0);
    }
    job.result = "success";
  }
  expect(
    edge.jobs.browser!.steps.flatMap((step) => (step.run?.startsWith("pnpm --filter") ? [step.run] : [])),
  ).toEqual([
    "pnpm --filter @kitshn/ui exec playwright install --only-shell chromium",
    "pnpm --filter @kitshn/ui overflow",
  ]);
});

test("checks and releases use the Bun version that supplies the test and daemon types", () => {
  const version = readFileSync(join(root, ".bun-version"), "utf8").trim();
  const dependencies = (dir: string) =>
    JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")).devDependencies;
  expect(dependencies(".")["bun-types"]).toBe(version);
  expect(dependencies("packages/daemon")["@types/bun"]).toBe(version);
  for (const job of [
    "static",
    "tests",
    "workers",
    "browser",
    "packaging",
    "plan",
    "daemon",
    "windows-actions",
    "build-release",
  ]) {
    const setup = edge.jobs[job]!.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
    expect(setup?.with?.["bun-version-file"]).toBe(".bun-version");
  }
});

test("check exercises the packed CLI, native daemon and offline examples before release", () => {
  for (const [job, daemon, cwd] of [
    ["packaging", 'sh packages/daemon/scripts/build-release.sh linux-x64 "$KITSHN_SHA"', "."],
    // The release checks the linux-x64 daemon that it publishes, not a rebuild.
    ["build-release", 'gzip -dc "$out/kitshn-linux-x64.gz" > packages/daemon/dist/v3/kitshn-linux-x64', "."],
  ] as const) {
    const steps = edge.jobs[job]!.steps;
    const commands = steps
      .filter((step) => !step.if)
      .flatMap(
        (step) =>
          step.run
            ?.trim()
            .split("\n")
            .map((line) => [step["working-directory"] ?? ".", line.trim()]) ?? [],
      );
    const index = (cmd: string, cwd = ".") => {
      const at = commands.findIndex(([dir, line]) => dir === cwd && line === cmd);
      expect(at, `${job}: ${cwd} > ${cmd}`).toBeGreaterThanOrEqual(0);
      return at;
    };
    const build = index("pnpm run build", "packages/kitshn");
    const pack = index("pnpm pack --out dist/kitshn.tgz", "packages/kitshn");
    const verify = index("node scripts/check-app-skill-package.ts");
    expect(build).toBeLessThan(pack);
    expect(pack).toBeLessThan(verify);
    expect(index(daemon, cwd)).toBeLessThan(verify);
    if (job === "packaging") {
      const browser = index("pnpm --filter @kitshn/ui exec node scripts/approval-performance.ts");
      expect(index("pnpm --filter @kitshn/ui build")).toBeLessThan(browser);
      expect(index("pnpm --filter @kitshn/ui exec playwright install --only-shell chromium")).toBeLessThan(
        browser,
      );
      expect(index("pnpm exec tsc -p scripts/app-recipes")).toBeGreaterThan(pack);
      index("node --test examples/active-sites/*/*.test.mjs");
      expect(index("for recipe in examples/active-sites/*/kitshn.recipe.ts; do")).toBeGreaterThan(build);
      index('node packages/kitshn/dist/kitshn.mjs check --dir "${recipe%/*}"');
    }
  }
});

const platformOf = (file: string) => file.replace(/^kitshn-/, "").replace(/(\.exe)?\.gz$/, "");
const buildCommand = 'sh packages/daemon/scripts/build-release.sh "$PLATFORM" "$KITSHN_SHA"';
const releaseCondition =
  "(github.event_name == 'push' || github.event_name == 'workflow_dispatch') &&\ngithub.ref == format('refs/heads/{0}', github.event.repository.default_branch)";

test("each daemon builds natively on its own platform, and Windows falls back to GitHub", () => {
  const daemon = edge.jobs.daemon!;
  const matrix = daemon.strategy!.matrix.include;
  expect(daemon["runs-on"]).toBe("${{ matrix.runner }}");
  expect(Object.fromEntries(matrix.map(({ platform, runner }) => [platform, runner]))).toEqual({
    "linux-x64": "ubuntu-24.04",
    "linux-arm64": "ubuntu-24.04-arm",
    "darwin-arm64": "macos-15",
    "darwin-x64": "macos-15-intel",
  });
  expect([...matrix.map((leg) => leg.platform!), "windows-x64"].sort()).toEqual(
    daemonFiles.map(platformOf).sort(),
  );
  expect(daemon.steps.find((step) => step.run?.includes("build-release.sh"))?.run).toBe(buildCommand);
  expect(edge.jobs["windows-actions"]!["runs-on"]).toBe("windows-latest");
  for (const job of ["windows-kitshn", "windows-actions"])
    expect(JSON.stringify(edge.jobs[job]!.steps)).toContain("build-release.sh windows-x64");
  // Every build job uploads a distinct attempt-scoped artifact, and only for the default branch.
  for (const [name, prefix] of [
    ["daemon", "kitshn-daemon-"],
    ["windows-kitshn", "kitshn-windows-kitshn-"],
    ["windows-actions", "kitshn-windows-actions-"],
  ] as const) {
    const job = edge.jobs[name]!;
    expect(job.if!.replace(/\s+/g, " ")).toContain(releaseCondition.replace(/\s+/g, " "));
    expect(job.if).toContain("needs.plan.outputs.rebuild == 'true'");
    const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"))!;
    expect(String(upload.with?.name)).toStartWith(prefix);
    expect(String(upload.with?.name)).toEndWith("-${{ github.run_attempt }}");
    expect(upload.with?.path).toBe("packages/daemon/dist/release/");
  }
  // The fallback runs whenever the builder left no artifact: unset, offline, refused or failed.
  expect(edge.jobs["windows-actions"]!.if).toContain("needs.windows-kitshn.outputs.daemon == ''");
  expect(edge.jobs["windows-actions"]!.if).toStartWith("!cancelled() && needs.plan.result == 'success'");
  expect(edge.jobs["windows-kitshn"]!.outputs?.daemon).toBe("${{ steps.upload.outputs.artifact-id }}");
  expect(edge.jobs["windows-actions"]!.outputs?.daemon).toBe("${{ steps.upload.outputs.artifact-id }}");
  const release = edge.jobs["build-release"]!;
  expect(release.needs).toEqual(["source", "plan", "daemon", "windows-kitshn", "windows-actions"]);
  expect(release.if).toContain("needs.plan.outputs.release == 'true'");
  expect(release.if).toContain("needs.plan.outputs.rebuild == 'false'");
  expect(release.if).toContain("needs.daemon.result == 'success'");
  expect(release.if).toContain(
    "(needs.windows-kitshn.outputs.daemon != '' || needs.windows-actions.outputs.daemon != '')",
  );
  // A skipped Windows job would skip later jobs whose condition has no status function (actions/runner#2205).
  for (const [name, need] of [
    ["publish", "build-release"],
    ["deploy", "publish"],
  ] as const)
    expect(edge.jobs[name]!.if).toStartWith(
      `!cancelled() && needs.check.result == 'success' && needs.${need}.result == 'success' &&`,
    );
});

test("the Windows builder job runs no code of the commit and fails over on any error", () => {
  const job = edge.jobs["windows-kitshn"]!;
  expect(job.if).toStartWith("vars.KITSHN_WINDOWS_BUILDER != '' && !inputs.pr &&");
  expect(job.environment).toBe("kitshn-windows-builder");
  // No toolchain, no install and no script of the checkout runs here; the build runs on the builder.
  for (const step of job.steps) {
    expect(step.uses ?? "").not.toMatch(/setup-bun|setup-node|pnpm/);
    expect(step.run ?? "").not.toMatch(/pnpm|bun |node scripts|npm /);
  }
  const cli = job.steps.find((step) => step.id === "cli")!;
  expect(cli.run).toContain("grep ' kitshn.mjs$' SHA256SUMS | sha256sum -c -");
  const build = job.steps.find((step) => step.id === "build")!;
  for (const step of [cli, build]) expect(step["continue-on-error"]).toBe(true);
  expect(build.if).toBe("steps.cli.outcome == 'success'");
  expect(build.run).not.toContain('kitshn.mjs" connection ');
  expect(job.steps.find((step) => step.id === "upload")!.if).toBe("steps.build.outcome == 'success'");
  const out = "packages/daemon/dist/release/kitshn-windows-x64.exe.gz";
  sandbox("exit 1", (dir) => {
    writeFileSync(
      join(dir, "node"),
      `#!/bin/bash
printf '%s\\n' "$@" >> "$WORK/args"
[[ "$FAKE" == offline && "$2" == run ]] && exit 255
[[ "$FAKE" == fail && "$2" == run ]] && exit 3
[[ "$2" == run ]] || exit 1
mkdir -p "$(dirname "${out}")"
if [[ "$FAKE" == corrupt ]]; then echo bad > "${out}"; else echo daemon | gzip > "${out}"; fi
`,
      { mode: 0o755 },
    );
    const run = (env: Record<string, string>) => {
      rmSync(join(dir, "packages"), { recursive: true, force: true });
      rmSync(join(dir, "args"), { force: true });
      return shell(dir, ["-c", build.run!], {
        WORK: dir,
        RUNNER_TEMP: "/runner",
        SERVER: "https://kitshn.example.org",
        BUILDER: "builder-1",
        KITSHN_SHA: sha,
        ...env,
      });
    };
    const ok = run({});
    expect(ok.status, ok.output).toBe(0);
    expect(readFileSync(join(dir, "args"), "utf8").split("\n")).toEqual([
      "/runner/kitshn.mjs",
      "run",
      "builder-1",
      "--server",
      "https://kitshn.example.org",
      "--sync",
      "--out",
      out,
      "--",
      "sh",
      "packages/daemon/scripts/build-release.sh",
      "windows-x64",
      sha,
      "",
    ]);
    // An offline builder (exit 255), an Ask (exit 3), a corrupt result or an unsafe name fails over.
    for (const env of [
      { FAKE: "offline" },
      { FAKE: "fail" },
      { FAKE: "corrupt" },
      { BUILDER: "a b" },
      { BUILDER: "--server=x" },
      { BUILDER: "--json" },
    ])
      expect(run(env).status, JSON.stringify(env)).not.toBe(0);
  });
});

test("the release collects exactly one verified daemon per platform with the other release files", () => {
  const collect = edge.jobs["build-release"]!.steps.find(
    (step) => step.name === "Collect the release files",
  )!;
  const downloadMatrix = edge.jobs["build-release"]!.steps.find((step) => step.with?.pattern)!;
  expect(downloadMatrix.with).toEqual({ pattern: "kitshn-daemon-*", path: "${{ runner.temp }}/daemons" });
  const downloadWindows = edge.jobs["build-release"]!.steps.find(
    (step) => step.with?.path === "${{ runner.temp }}/windows",
  )!;
  expect(downloadWindows.with?.["artifact-ids"]).toBe(
    "${{ needs.windows-kitshn.outputs.daemon || needs.windows-actions.outputs.daemon || 'missing' }}",
  );
  sandbox("exit 1", (dir) => {
    const temp = join(dir, "temp");
    const make = (path: string, contents: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, contents);
    };
    const packFile = (path: string, contents: string, gzip = true) => {
      make(path, "");
      const packed = shell(dir, ["-c", gzip ? 'printf %s "$C" | gzip -n > "$P"' : 'printf %s "$C" > "$P"'], {
        C: contents,
        P: path,
      });
      expect(packed.status, packed.output).toBe(0);
    };
    const daemon = (platform: string, attempt: number, contents: string, gzip = true) => {
      const name = daemonFiles.find((file) => platformOf(file) === platform)!;
      const path =
        platform === "windows-x64"
          ? join(temp, "windows", name)
          : join(temp, "daemons", `kitshn-daemon-${platform}-${attempt}`, name);
      packFile(path, contents, gzip);
    };
    const setup = () => {
      rmSync(temp, { recursive: true, force: true });
      rmSync(join(dir, "packages"), { recursive: true, force: true });
      mkdirSync(join(temp, "worker"), { recursive: true });
      bundle(join(temp, "edge"), "worker");
      make(join(temp, "worker/release.json"), JSON.stringify(manifest));
      shell(
        dir,
        ["-c", `cp "${join(temp, "edge", worker)}" "${join(temp, "worker/kitshn-v3-edge.tar.gz")}"`],
        {},
      );
      for (const file of [
        "kitshn/dist/kitshn.mjs",
        "kitshn/dist/kitshn.tgz",
        "edge/public/install",
        "edge/public/install.ps1",
      ])
        make(join(dir, "packages", file), file);
      for (const file of daemonFiles) daemon(platformOf(file), 1, platformOf(file));
    };
    const run = (attempt = 1) =>
      shell(dir, ["-c", collect.run!], {
        RUNNER_TEMP: temp,
        KITSHN_SHA: sha,
        GITHUB_RUN_ATTEMPT: String(attempt),
      });
    setup();
    const ok = run();
    expect(ok.status, ok.output).toBe(0);
    const release = join(temp, "release");
    const sums = shell(release, ["-c", "sha256sum -c SHA256SUMS && ls"], {});
    expect(sums.status, sums.output).toBe(0);
    expect(
      sums.output
        .trim()
        .split("\n")
        .filter((line) => !line.endsWith(": OK"))
        .sort(),
    ).toEqual(
      [
        "SHA256SUMS",
        "release.json",
        worker,
        "kitshn.mjs",
        "kitshn.tgz",
        "kitshn-install.sh",
        "kitshn-install.ps1",
        ...daemonFiles,
      ].sort(),
    );
    expect(readFileSync(join(dir, "packages/daemon/dist/v3/kitshn-linux-x64"), "utf8")).toBe("linux-x64");
    // A rerun of failed jobs takes the newest build of each matrix platform and keeps the others.
    setup();
    daemon("linux-arm64", 3, "arm64 rebuilt");
    const rerun = run(3);
    expect(rerun.status, rerun.output).toBe(0);
    const unpack = (name: string) => shell(release, ["-c", `gzip -dc ${name}`], {}).output;
    expect(unpack("kitshn-linux-arm64.gz")).toBe("arm64 rebuilt");
    expect(unpack("kitshn-darwin-x64.gz")).toBe("darwin-x64");
    expect(unpack("kitshn-windows-x64.exe.gz")).toBe("windows-x64");
    // Missing, empty or corrupt daemons, a later attempt than the run, extra files or another revision fail.
    const faults: [string, () => void, number?][] = [
      [
        "missing matrix",
        () => rmSync(join(temp, "daemons", "kitshn-daemon-darwin-x64-1"), { recursive: true }),
      ],
      ["missing windows", () => rmSync(join(temp, "windows", "kitshn-windows-x64.exe.gz"))],
      ["empty", () => daemon("linux-arm64", 1, "", false)],
      ["corrupt", () => daemon("darwin-arm64", 1, "not gzip", false)],
      ["corrupt windows", () => daemon("windows-x64", 1, "not gzip", false)],
      [
        "future attempt only",
        () => {
          rmSync(join(temp, "daemons", "kitshn-daemon-linux-arm64-1"), { recursive: true });
          daemon("linux-arm64", 2, "later");
        },
      ],
      [
        "unexpected daemon artifact",
        () => packFile(join(temp, "daemons", "kitshn-daemon-rogue-1", "kitshn-rogue.gz"), "rogue"),
      ],
      [
        "extra file in matrix artifact",
        () => make(join(temp, "daemons", "kitshn-daemon-linux-x64-1", "extra.txt"), "extra"),
      ],
      ["extra file in windows artifact", () => make(join(temp, "windows", "extra.txt"), "extra")],
      ["empty CLI package", () => make(join(dir, "packages/kitshn/dist/kitshn.tgz"), "")],
      [
        "revision",
        () => {
          bundle(join(temp, "other"), "worker", other);
          shell(
            dir,
            ["-c", `cp "${join(temp, "other", worker)}" "${join(temp, "worker/kitshn-v3-edge.tar.gz")}"`],
            {},
          );
        },
      ],
    ];
    for (const [fault, apply, attempt] of faults) {
      setup();
      apply();
      expect(run(attempt).status, fault).not.toBe(0);
    }
  });
});

test("a verified UI-only release reuses all five original downloads and rejects corruption", () => {
  const build = edge.jobs["build-release"]!;
  const reuse = build.steps.find((step) => step.name === "Reuse the original daemon downloads")!;
  const collect = build.steps.find((step) => step.name === "Collect the release files")!;
  expect(reuse.if).toBe("needs.plan.outputs.rebuild == 'false'");
  sandbox(
    `case "$*" in
    "release download edge"*" -O -") cat "$FIXTURE/original/$5" ;;
    "api "*"git/ref/tags/edge"*) echo "$OLD" ;;
    "api "*"releases/tags/edge"*) cat "$FIXTURE/assets" ;;
    "release download edge-${sha.slice(0, 12)} "*) cp -r "$FIXTURE/original" ../reused ;;
    *) exit 1 ;;
  esac`,
    (dir) => {
      const temp = join(dir, "temp");
      const dist = join(dir, "packages/edge/dist");
      const original = join(dir, "original");
      const env = {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        FIXTURE: dir,
        OLD: sha,
        KITSHN_SHA: other,
        GITHUB_REPOSITORY: "fixtures/example",
        GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        RUNNER_TEMP: temp,
        REBUILD: "false",
      };
      writeFileSync(join(dir, "git"), '#!/bin/sh\necho "$KITSHN_SHA"\n', { mode: 0o755 });
      writeFileSync(
        join(dir, "curl"),
        '#!/bin/sh\ntest "$4" = "https://fixture.invalid/deploy/version" || exit 1\necho "$LIVE"\n',
        { mode: 0o755 },
      );
      mkdirSync(join(dist, "release-v3"), { recursive: true });
      mkdirSync(join(temp, "worker"), { recursive: true });
      for (const file of [
        "kitshn/dist/kitshn.mjs",
        "kitshn/dist/kitshn.tgz",
        "edge/public/install",
        "edge/public/install.ps1",
      ]) {
        const path = join(dir, "packages", file);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, file);
      }
      bundle(original, "old");
      const files = [...daemonFiles, "kitshn.tgz", "kitshn-install.sh", "kitshn-install.ps1"];
      const prepare = shell(
        original,
        [
          "-c",
          'for f in "$@"; do echo "$f" | gzip > "$f"; done; sha256sum kitshn* release.json > SHA256SUMS',
          "prepare",
          ...files,
        ],
        {},
      );
      expect(prepare.status, prepare.output).toBe(0);
      const assets = Object.fromEntries(
        readFileSync(join(original, "SHA256SUMS"), "utf8")
          .trim()
          .split("\n")
          .map((line) => {
            const [hash, name] = line.split("  ");
            return [name, "sha256:" + hash];
          }),
      );
      const plan = (worker = inputs.worker, compare = "true", live?: string) => {
        writeFileSync(join(dist, "release-v3/worker.js"), JSON.stringify(DAEMON_STAMP));
        writeFileSync(join(dist, "inputs.json"), JSON.stringify({ ...inputs, worker }));
        writeFileSync(env.GITHUB_OUTPUT, "");
        const result = shell(dir, ["-c", 'node "$1" plan', "plan", join(root, "scripts/release.ts")], {
          ...env,
          COMPARE: compare,
          KITSHN_SERVER: live === undefined ? "" : "https://fixture.invalid",
          LIVE: live ?? "",
        });
        expect(result.status, result.output).toBe(0);
        return readFileSync(env.GITHUB_OUTPUT, "utf8");
      };
      // Missing asset metadata or a forced build never reuses a release.
      writeFileSync(join(dir, "assets"), "{}");
      expect(plan()).toContain("rebuild=true");
      writeFileSync(join(dir, "assets"), JSON.stringify(assets));
      expect(plan(inputs.worker, "false")).toContain("rebuild=true");
      expect(plan()).toContain("release=false");
      expect(plan(inputs.worker, "true", sha.slice(0, 12))).toContain("release=false");
      expect(plan(inputs.worker, "true", "invalid")).toContain("release=false");
      expect(plan(inputs.worker, "true", "111111111111")).toContain("release=true\nrebuild=false");
      expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("Deploy again.");
      expect(plan("d".repeat(64))).toContain("release=true\nrebuild=false");
      const summary = readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
      expect(summary).toContain("Worker and assets — changed");
      expect(summary).toContain("CLI package — unchanged");
      expect(summary).toContain("Daemon — unchanged, keep edge-" + sha.slice(0, 12));
      const stage = shell(
        dir,
        ["-c", "cp packages/edge/dist/{release.json,kitshn-v3-edge.tar.gz} temp/worker/"],
        env,
      );
      expect(stage.status, stage.output).toBe(0);
      const run = () => shell(dir, ["-c", reuse.run!], env);
      const verified = run();
      expect(verified.status, verified.output).toBe(0);
      const assembled = shell(dir, ["-c", collect.run!], env);
      expect(assembled.status, assembled.output).toBe(0);
      for (const file of daemonFiles)
        expect(readFileSync(join(temp, "release", file))).toEqual(readFileSync(join(original, file)));
      rmSync(join(temp, "reused"), { recursive: true });
      writeFileSync(join(original, daemonFiles[0]!), "tampered");
      expect(run().status).not.toBe(0);
    },
  );
});

test("publication rejects other refs, a different revision and corrupt artifacts", () => {
  expect(publishStep.env?.KITSHN_SHA).toBe("${{ needs.check.outputs.sha }}");
  sandbox(
    `echo "$*" >> "$WORK/calls"
    case "$*" in
      "release view edge") [[ -n "$EXISTING" ]] ;;
      "release view "*) exit 1 ;;
      "api --method PATCH "*) [[ "$EXISTING" != stale ]] ;;
      "api "*) echo "$TAG_SHA" ;;
    esac`,
    (dir) => {
      bundle(join(dir, "release"), "fixture");
      const file = join(dir, "release/kitshn.mjs");
      function run(env: Record<string, string>) {
        return shell(dir, ["-c", publishStep.run!], {
          ...deliveryEnv,
          WORK: dir,
          EXISTING: "",
          TAG_SHA: sha,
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
      expect(readFileSync(join(dir, worker))).toEqual(readFileSync(join(dir, "release", worker)));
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

function install(dir: string, env: Record<string, string> = {}) {
  mkdirSync(join(dir, "packages/edge/public"), { recursive: true });
  writeFileSync(
    join(dir, "packages/edge/public/install"),
    `
    set -e
    test -z "$GH_TOKEN"
    test "$CLOUDFLARE_API_TOKEN" = fixture
    test "$KITSHN_OWNER_EMAILS" = fixture
    echo install >> calls
    cp "$KITSHN_BUNDLE" installed
    test -z "$FAIL_INSTALL"
  `,
  );
  writeFileSync(
    join(dir, "curl"),
    `#!/bin/bash
case "$2" in
  */join/version) tar -xOf installed ./daemon-version ;;
  */deploy/version) tar -xOf installed ./version ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "sleep"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  return shell(dir, ["-c", deployStep.run!], {
    ...deliveryEnv,
    WORK: dir,
    GH_TOKEN: "read-only",
    CLOUDFLARE_API_TOKEN: "fixture",
    KITSHN_HOST: "fixture.invalid",
    KITSHN_OWNER_EMAILS: "fixture",
    ...env,
  });
}

const immutableTransport = `echo "$*" >> "$WORK/calls"
  case "$*" in
    "release view edge") [[ "$ROLLING" == yes ]] ;;
    "release view edge-"*) exit 0 ;;
    "release download edge-"*)
      [[ "$4" == --dir ]]
      mkdir "$5"
      cp "$WORK/original"/kitshn* "$WORK/original/release.json" "$WORK/original/SHA256SUMS" "$5/" ;;
    "release upload edge "*|"release create edge "*)
      shift 3
      while [[ "$1" != --* ]]; do cp "$1" "$WORK/rolling/"; shift; done ;;
    "api --method PATCH "*|"release edit edge "*) exit 0 ;;
    "api repos/fixtures/example/git/ref/tags/edge-"*)
      if [[ -e "$WORK/published" && -n "\${AFTER_DOWNLOAD:-}" ]]; then echo "$AFTER_DOWNLOAD"; else echo "$TAG_SHA"; fi ;;
    "api repos/fixtures/example/git/ref/tags/edge "*) echo "$KITSHN_SHA" ;;
    *) exit 1 ;;
  esac`;

test("the rolling release and deployment use the verified immutable files even after a different rebuild", () => {
  const upload = publish.steps.find((step) => step.id === "worker")!;
  expect(upload.uses).toStartWith("actions/upload-artifact@");
  expect(upload.with?.path).toBe(worker);
  expect(publish.outputs?.worker).toBe("${{ steps.worker.outputs.artifact-id }}");
  const download = deploy.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"))!;
  expect(download.with?.["artifact-ids"]).toBe("${{ needs.publish.outputs.worker || 'missing' }}");
  for (const rolling of ["yes", "no"]) {
    sandbox(immutableTransport, (dir) => {
      bundle(join(dir, "release"), "rebuild");
      bundle(join(dir, "original"), "original", sha, other);
      mkdirSync(join(dir, "rolling"));
      const result = shell(dir, ["-c", publishStep.run!], {
        ...deliveryEnv,
        WORK: dir,
        ROLLING: rolling,
        TAG_SHA: sha,
      });
      expect(result.status, result.output).toBe(0);
      expect(result.calls).toContain("release download edge-" + sha.slice(0, 12));
      for (const name of [worker, "kitshn.mjs", "release.json", "SHA256SUMS"])
        expect(readFileSync(join(dir, "rolling", name))).toEqual(readFileSync(join(dir, "original", name)));
      const deployed = install(dir, { TAG_SHA: sha });
      expect(deployed.status, deployed.output).toBe(0);
      expect(readFileSync(join(dir, "installed"))).toEqual(readFileSync(join(dir, "original", worker)));
    });
  }
});

test("an invalid immutable release stops before any rolling change", () => {
  for (const fault of ["tag", "moved", "version", "corrupt", "missing"]) {
    sandbox(immutableTransport, (dir) => {
      bundle(join(dir, "release"), "rebuild");
      const original = join(dir, "original");
      bundle(original, "original", fault === "version" ? other : sha);
      if (fault === "corrupt") writeFileSync(join(original, "kitshn.mjs"), "tampered");
      if (fault === "missing") rmSync(join(original, worker));
      const result = shell(dir, ["-c", publishStep.run!], {
        ...deliveryEnv,
        WORK: dir,
        ROLLING: "yes",
        TAG_SHA: fault === "tag" ? other : sha,
        AFTER_DOWNLOAD: fault === "moved" ? other : "",
      });
      expect(result.status, fault).not.toBe(0);
      expect(result.calls).not.toContain("PATCH");
      expect(result.calls).not.toContain("release upload");
      expect(existsSync(join(dir, worker))).toBe(false);
    });
  }
});

test("deploy-only retries recheck both tags immediately before each installation", () => {
  expect(deployStep.env?.GH_TOKEN).toBe("${{ github.token }}");
  expect(deployStep.env?.KITSHN_SHA).toBe("${{ needs.check.outputs.sha }}");
  for (const fault of ["version", "rolling", "unavailable", "between attempts"]) {
    sandbox(
      `
      test "$GH_TOKEN" = read-only
      test -z "\${CLOUDFLARE_API_TOKEN:-}\${KITSHN_OWNER_EMAILS:-}"
      case "$*" in
        "api repos/fixtures/example/git/ref/tags/edge-${sha.slice(0, 12)} --jq .object.sha")
          echo version >> calls
          if [[ "$FAULT" == version ]]; then echo "$OTHER"; else echo "$KITSHN_SHA"; fi ;;
        "api repos/fixtures/example/git/ref/tags/edge --jq .object.sha")
          echo rolling >> calls
          [[ "$FAULT" != unavailable ]] || exit 1
          if [[ "$FAULT" == rolling || -e installed ]]; then echo "$OTHER"; else echo "$KITSHN_SHA"; fi ;;
        *) exit 1 ;;
      esac`,
      (dir) => {
        writeFileSync(join(dir, worker), "candidate");
        const result = install(dir, { OTHER: other, FAULT: fault, FAIL_INSTALL: "yes" });
        expect(result.status, fault).not.toBe(0);
        const calls = fault === "version" ? "version\n" : "version\nrolling\n";
        expect(result.calls).toBe(fault === "between attempts" ? calls + "install\n" + calls : calls);
      },
    );
  }
});

test("production guide waits for bootstrap publication while PR previews and cleanup remain independent", () => {
  const jobs = workflow("kitshn-site").jobs;
  const release = "https://github.com/Yarden-zamir/kitshn/releases/download/edge";
  const guide = readFileSync(join(root, "site/install/index.html"), "utf8");
  const build = readFileSync(join(root, ".github/workflows/edge.yml"), "utf8");
  for (const name of ["kitshn-install.sh", "kitshn-install.ps1"]) {
    expect(guide).toContain(release + "/" + name);
    expect(build).toContain("$out/" + name);
  }
  expect(readFileSync(join(root, "packages/edge/public/install"), "utf8")).toContain(release + "/" + worker);
  expect(jobs.bootstrap).toMatchObject({
    if: "github.event_name != 'pull_request'",
    permissions: { contents: "read" },
  });
  expect(jobs.deploy).toMatchObject({
    needs: "bootstrap",
    if: "!cancelled() && (github.event_name == 'pull_request' || needs.bootstrap.result == 'success')",
    uses: "./.github/workflows/kitshn-deploy.yml",
  });
});

test("the guide requires both installers and the bundle from one matching release", () => {
  const check = workflow("kitshn-site").jobs.bootstrap!.steps.find((step) => step.id === "downloads")!.run!;
  sandbox("exit 1", (dir) => {
    const installer = "kitshn-install.sh";
    const source = join(dir, "packages/edge/public");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "install"), "guided");
    writeFileSync(join(source, "install.ps1"), "windows");
    const release = join(dir, "published");
    mkdirSync(release);
    const publish = (script: string, bundle: string) => {
      writeFileSync(join(release, "kitshn-install.ps1"), "windows");
      writeFileSync(join(release, installer), script);
      writeFileSync(join(release, worker), bundle);
      const sums = shell(release, ["-c", "sha256sum kitshn* > SHA256SUMS"], {});
      expect(sums.status, sums.output).toBe(0);
    };
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/bash
set -eu
url=\${!#}
case "$url" in
  https://github.com/Yarden-zamir/kitshn/releases/download/edge/*) ;;
  *) exit 1 ;;
esac
cat "$FIXTURE/published/\${url##*/}"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(dir, "sleep"),
      `#!/bin/bash
echo wait >> "$FIXTURE/calls"
if [[ -f "$FIXTURE/next" ]]; then
  mv "$FIXTURE/next" "$FIXTURE/published/kitshn-edge.tar.gz"
else
  exit 1
fi
`,
      { mode: 0o755 },
    );
    const run = () => shell(dir, ["-c", check], { FIXTURE: dir });
    publish("old", "before");
    expect(run().status).not.toBe(0);
    publish("guided", "current");
    writeFileSync(join(release, "kitshn-install.ps1"), "old");
    expect(run().status).not.toBe(0);
    publish("guided", "current");
    writeFileSync(join(release, installer), "old");
    expect(run().status).not.toBe(0);
    publish("guided", "current");
    writeFileSync(join(release, worker), "before");
    expect(run().status).not.toBe(0);
    writeFileSync(join(dir, "next"), "current");
    const recovered = run();
    expect(recovered.status, recovered.output).toBe(0);
    expect(existsSync(join(dir, "next"))).toBe(false);
    const ready = run();
    expect(ready.status, ready.output).toBe(0);
    expect(ready.calls).toBe(recovered.calls);
    rmSync(join(release, worker));
    expect(run().status).not.toBe(0);
    publish("guided", "current");
    rmSync(join(release, "SHA256SUMS"));
    expect(run().status).not.toBe(0);
  });
});

const retryStep = workflow("edge-retry").jobs.retry!.steps[0]!;

test("a stopped release retries network steps and never a test", () => {
  // GitHub names a step without a name after its action or the first line of its command.
  const names = Object.values(edge.jobs).flatMap((job) =>
    job.steps.map((step) => step.name ?? "Run " + (step.uses ?? step.run!.trim().split("\n")[0])),
  );
  const network = new RegExp(retryStep.env!.NETWORK!);
  const commands = names.filter((name) => network.test(name) && !/^Run [\w-]+\/[\w-]+@/.test(name));
  expect([...new Set(commands)].sort()).toEqual([
    "Build the daemon of this platform (K-601)",
    "Deploy v3 Worker via bootstrap",
    "Publish edge-<version> and the rolling edge release, or pr-<n>-<version>",
    "Reuse the original daemon downloads",
    "Run pnpm --filter @kitshn/ui exec playwright install --only-shell chromium",
    "Run pnpm install --frozen-lockfile",
  ]);
  expect(edge.jobs.daemon!.strategy!["fail-fast"]).toBe(false);
});

describe("the retry of a stopped release", () => {
  let id = 0;
  const failed = (name: string, ...steps: string[]) => ({
    id: ++id,
    name,
    conclusion: "failure",
    steps: [
      { name: "Set up job", conclusion: "success" },
      ...steps.map((step) => ({ name: step, conclusion: "failure" })),
    ],
  });
  /** `why`: the annotation that GitHub puts on a job that never started. */
  const cancelled = (name: string, why: string) => ({
    id: ++id,
    name,
    conclusion: "cancelled",
    steps: [],
    why,
  });
  const upload = failed("daemon darwin-x64", "Run actions/upload-artifact@v7");
  const gate = failed("kitshn v3 checks", "Require every check");
  const suite = failed("tests", "Run pnpm run test");
  const noMachine = cancelled(
    "daemon darwin-arm64",
    "The job was not acquired by Runner of type hosted even after multiple attempts",
  );
  /** `tries`: the jobs of each attempt; after the last one the run ends as `end`. `heads`: main at each look. */
  const run = (tries: object[][], { end = "success", heads = [sha], state = "" } = {}) =>
    sandbox(
      `next() { n=$(cat "$1" 2>/dev/null || echo 0); echo $((n + 1)) > "$1"; echo "$n"; }
       all="$*"
       case "$*" in
         *attempts/*/jobs*) n="\${all#*attempts/}"; jq -c --argjson n "\${n%%/*}" '.[$n - 1][]' <<< "$TRIES" ;;
         *check-runs/*) n="\${all#*check-runs/}"
           jq -r --argjson id "\${n%%/*}" '.[][] | select(.id == $id).why' <<< "$TRIES" ;;
         *commits/main*) jq -r --argjson n "$(next looks)" '.[$n] // .[-1]' <<< "$HEADS" ;;
         "run rerun"*) echo "$*" >> calls ;;
         *) n=$(($(grep -c rerun calls 2>/dev/null || true) + 1))
           if [[ -n "$STATE" ]]; then echo "$STATE"
           elif ((n > $(jq length <<< "$TRIES"))); then echo "$n completed $END"
           else echo "$n completed failure"; fi ;;
       esac`,
      (dir) => {
        writeFileSync(join(dir, "sleep"), '#!/bin/bash\necho "sleep $1" >> calls\n', { mode: 0o755 });
        const result = shell(dir, ["-c", retryStep.run!], {
          ...retryStep.env,
          RUN: "7",
          BRANCH: "main",
          SHA: sha,
          TRIES: JSON.stringify(tries),
          HEADS: JSON.stringify(heads),
          END: end,
          STATE: state,
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
        });
        expect(result.status, result.output).toBe(0);
        return { calls: result.calls.trim().split("\n").filter(Boolean), output: result.output };
      },
    );
  const again = "run rerun 7 --failed";

  test("starts at once after a network step, and only once", () => {
    for (const jobs of [[upload], [upload, failed("static", "Run pnpm/action-setup@v6"), gate]]) {
      const result = run([jobs]);
      expect(result.calls, result.output).toEqual([again]);
      expect(result.output).toContain("daemon darwin-x64 stopped at Run actions/upload-artifact@v7");
      expect(result.output).toContain("Try 2: ended as success");
    }
    const twice = run([[upload], [upload]]);
    expect(twice.calls).toEqual([again]);
    expect(twice.output).toContain("a network step failed twice");
  });

  test("spreads its tries while GitHub has no free machine, and gives up after the last", () => {
    expect(run([[noMachine]]).calls).toEqual(["sleep 15m", again]);
    const busy = run([[noMachine], [noMachine], [noMachine], [noMachine]]);
    expect(busy.calls).toEqual(["sleep 15m", again, "sleep 30m", again, "sleep 60m", again]);
    expect(busy.output).toContain("no free machine after 4 tries");
    // Each cause keeps its own limit.
    expect(run([[noMachine], [upload]]).calls).toEqual(["sleep 15m", again, again]);
  });

  test("never retries a test, a job that was cancelled for another reason or a run that deployed", () => {
    for (const jobs of [
      [suite, gate],
      [upload, suite, gate],
      [noMachine, suite],
      [failed("build-release", "Run node scripts/check-app-skill-package.ts")],
      [failed("daemon linux-x64")],
      [{ ...upload, conclusion: "cancelled", why: "" }],
      [cancelled("daemon darwin-arm64", "The run was canceled by @someone.")],
      [upload, { id: ++id, name: "deploy", conclusion: "success", steps: [] }],
    ])
      expect(run([jobs]).calls, JSON.stringify(jobs)).toEqual([]);
  });

  test("leaves the release to a newer commit, and a run that somebody continued to them", () => {
    expect(run([[upload]], { heads: [other] }).calls).toEqual([]);
    expect(run([[noMachine]], { heads: [sha, other] }).calls).toEqual(["sleep 15m"]);
    for (const state of ["2 in_progress null", "2 completed cancelled"])
      expect(run([[noMachine]], { state }).calls).toEqual(["sleep 15m"]);
    expect(run([[upload]], { end: "cancelled" }).output).toContain("Try 2: ended as cancelled");
  });
});
