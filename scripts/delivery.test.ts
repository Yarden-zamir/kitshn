import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DAEMON_STAMP, SUMS_STAMP, sumsOf } from "../packages/edge/src/v3/daemon-version.ts";
import { packRelease, stampRelease, stampSums } from "../packages/edge/scripts/release.ts";
import { leftOut } from "../packages/edge/scripts/left-out.mjs";
import { failedTests, parts, runAll } from "./checks.ts";
import { daemons as daemonFiles, fingerprint, select, verifiedRelease } from "./release.ts";

// Each integration test can launch dozens of shell, jq and archive processes on a busy runner.
setDefaultTimeout(30_000);

const sha = "a".repeat(40);
const other = "b".repeat(40);
const root = join(import.meta.dirname, "..");

/** What GitHub says about who made a release (`MAKERS`), and which files the workflow signed (`attest`). */
const origin = `
  case "$*" in
    "api repos/"*"/releases/tags/"*unique*) echo "\${MAKERS:-github-actions[bot]}"; exit ;;
    "attestation verify "*)
      [[ "$4 $5 $6 $7 $8" == "-R fixtures/example --deny-self-hosted-runners --cert-identity https://github.com/fixtures/example/.github/workflows/edge.yml@refs/heads/trunk" ]]
      [[ "$9" == --source-digest ]]
      grep -qxF "\${10} $(sha256sum < "$3")" "$(dirname "$0")/attested"
      exit ;;
  esac
`;
/** The files of `folder` get the signature of the workflow, for a run of `revision`. */
function attest(dir: string, folder: string, revision = sha) {
  const sums = shell(folder, ["-c", "sha256sum < SHA256SUMS"], {}).output;
  appendFileSync(join(dir, "attested"), `${revision} ${sums}`);
}

// Use the real shell and jq. Only the GitHub transport is a fixture.
function sandbox<T>(script: string, run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-delivery-"));
  try {
    writeFileSync(join(dir, "gh"), "#!/bin/bash\nset -eu\n" + origin + script, { mode: 0o755 });
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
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

test("live discovery asks GitHub again after an answer that can pass, and names any other", () => {
  sandbox("exit 1", (dir) => {
    writeFileSync(
      join(dir, "kitshn.recipe.ts"),
      'import {defineApp, site} from "kitshn"; export default defineApp(site({output: "site"}));',
    );
    /** One status for each question, and the last one for all after it. 200 is the list of repos, 0 a lost connection. */
    const run = (...answers: number[]) => {
      const { status, output } = shell(
        dir,
        [
          "-c",
          `node --input-type=module -e '
        const answers = JSON.parse(process.env.ANSWERS);
        globalThis.setTimeout = (work) => queueMicrotask(work);
        globalThis.fetch = async () => {
          console.log("asked");
          const status = answers.length > 1 ? answers.shift() : answers[0];
          if (status === 0) throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
          return new Response(status === 200 ? process.env.REPOS : null, { status });
        };
        process.argv.push("check-app-recipes.ts", "--live");
        await import(process.env.SCRIPT);
      '`,
        ],
        {
          ANSWERS: JSON.stringify(answers),
          REPOS: JSON.stringify(
            ["fixtures/example", "fixtures/other"].map((full_name) => ({
              full_name,
              private: false,
              archived: false,
            })),
          ),
          SCRIPT: join(root, "scripts/check-app-recipes.ts"),
          GITHUB_REPOSITORY: "fixtures/example",
        },
      );
      return { status, output, asked: output.split("\n").filter((line) => line === "asked").length };
    };
    const passes = run(502, 200, 503, 0, 429, 404);
    expect(passes.status, passes.output).toBe(0);
    expect(passes.asked).toBe(7);
    const url = "https://raw.githubusercontent.com/fixtures/other/HEAD/kitshn.recipe.ts";
    const down = run(200, 503);
    expect(down.status).not.toBe(0);
    expect(down.output).toContain(`Error: HEAD ${url} answered 503`);
    const lost = run(200, 0);
    expect(lost.status).not.toBe(0);
    expect(lost.output).toContain("got no answer: TypeError: fetch failed (Error: ECONNRESET)");
    const refused = run(200, 403);
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain(`Error: HEAD ${url} answered 403`);
    // The list, and one question for each of the two files.
    expect(refused.asked).toBe(3);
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
        concurrency?: { group: string; queue?: string; "cancel-in-progress"?: boolean };
        env?: Record<string, string>;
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
test("each action is one commit, with its version beside it for Dependabot", () => {
  const folder = join(root, ".github/workflows");
  for (const file of readdirSync(folder)) {
    const uses = readFileSync(join(folder, file), "utf8")
      .split("\n")
      .flatMap((line) => /^\s*(?:- )?uses: (?!\.\/)(.+)$/.exec(line)?.[1] ?? []);
    for (const action of uses) expect(action, file).toMatch(/^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  }
});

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
  const setup = reusable.jobs.deploy!.steps.find((step) => step.uses?.startsWith("actions/setup-node@"))!;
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
const checks = workflow("checks");
const publish = edge.jobs.publish!;
const deploy = edge.jobs.deploy!;
const publishStep = publish.steps.find((step) => step.env?.GH_TOKEN)!;
const deployStep = deploy.steps.find((step) => step.env?.CLOUDFLARE_API_TOKEN)!;
const wentBack = deploy.steps.at(-1)!;
const supported = workflow("supported-version");
const promoteStep = supported.jobs.promote!.steps[0]!;
const deliveryEnv = {
  DEFAULT_BRANCH: "trunk",
  GITHUB_REF: "refs/heads/trunk",
  GITHUB_SHA: sha,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GH_REPO: "fixtures/example",
  GITHUB_REPOSITORY: "fixtures/example",
  GITHUB_WORKFLOW_REF: "fixtures/example/.github/workflows/edge.yml@refs/heads/trunk",
  FROM_MAIN: publishStep.env!.FROM_MAIN!,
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

test("the Worker of a release names the checksum of each file, once", () => {
  sandbox("exit 1", (dir) => {
    const [out, tarball, file] = [join(dir, "bundle"), join(dir, "release.tar.gz"), join(dir, "kitshn.mjs")];
    mkdirSync(out);
    writeFileSync(file, "cli");
    const pack = (text: string) => {
      writeFileSync(join(out, "worker.js"), text);
      expect(shell(dir, ["-c", "tar -czf release.tar.gz -C bundle ."], {}).status).toBe(0);
    };
    for (const text of ["", SUMS_STAMP.repeat(2)]) {
      pack(text);
      expect(() => stampSums(tarball, [file])).toThrow("exactly one stamp for checksums");
    }
    pack(SUMS_STAMP);
    stampSums(tarball, [file]);
    const text = shell(dir, ["-c", "tar -xOf release.tar.gz ./worker.js"], {}).output;
    expect(sumsOf(text)).toEqual({ "kitshn.mjs": createHash("sha256").update("cli").digest("hex") });
    // Without a release, as in a test, the Worker names none.
    expect(sumsOf(SUMS_STAMP)).toEqual({});
  });
});

test("only a release of main gets the signature of the workflow, before anybody can download it", () => {
  const at = publish.steps.findIndex((step) => step.uses?.startsWith("actions/attest@"));
  expect(publish.steps[at]).toMatchObject({ if: "${{ !inputs.pr }}", with: { "subject-path": "release/*" } });
  expect(at).toBeLessThan(publish.steps.indexOf(publishStep));
  expect(publish.steps.some((step) => /checkout|setup-/.test(step.uses ?? ""))).toBe(false);
});

test("an app deploy runs only the CLI that its kitshn names", () => {
  const step = workflow("kitshn-deploy").jobs.deploy!.steps.find((each) => each.name === "kitshn CLI")!;
  const version = sha.slice(0, 12);
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const run = (named: string | null, env: Record<string, string> = {}) =>
    sandbox(
      `[[ "$1 $2 $3 $4 $5" == "release download edge-${version} -R Yarden-zamir/kitshn" ]]
      case "$7" in
        kitshn.mjs) printf cli > kitshn.mjs ;;
        SHA256SUMS) echo "\${SUMS:-${digest("cli")}}  kitshn.mjs" > SHA256SUMS ;;
      esac`,
      (dir) => {
        const lines = [version, ...(named === null ? [] : [`${named}  kitshn.mjs`])];
        writeFileSync(join(dir, "answer"), lines.join("\n") + "\n");
        writeFileSync(
          join(dir, "curl"),
          '#!/bin/sh\ntest "$2" = "https://kitshn.example.org/deploy/version?sums" && cat answer\n',
          { mode: 0o755 },
        );
        const env_ = { SERVER: "https://kitshn.example.org", RUNNER_TEMP: dir, ...env };
        return shell(dir, ["-c", step.run!], env_).status;
      },
    );
  expect(run(digest("cli"))).toBe(0);
  // The release agrees with itself, and not with kitshn.
  expect(run(digest("other"))).not.toBe(0);
  // A kitshn from before it named checksums.
  expect(run(null)).toBe(0);
  expect(run(null, { SUMS: digest("other") })).not.toBe(0);
  expect(run(null, { MAKERS: "github-actions[bot] octocat" })).not.toBe(0);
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
      expect(() => stampRelease(out, tarball, version, version, 7)).toThrow("exactly one daemon stamp");
    }
    const source = join(dir, "source.js");
    writeFileSync(source, JSON.stringify(DAEMON_STAMP));
    const hashes = [sha, other].map((revision) => {
      packRelease({ worker: source, assets: [], out, tarball });
      expect(readFileSync(worker, "utf8")).toBe(JSON.stringify(DAEMON_STAMP));
      const hash = fingerprint(out);
      stampRelease(out, tarball, version, revision.slice(0, 12), 7);
      expect(readFileSync(worker, "utf8")).toBe(JSON.stringify(revision.slice(0, 12)));
      expect(readFileSync(join(out, "commit-time"), "utf8")).toBe("7\n");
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
  writeFileSync(join(dir, "worker.js"), contents + JSON.stringify(SUMS_STAMP));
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
  expect(Object.keys(workflow("recipe-compat").on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  expect(edge.permissions.contents).toBe("read");
  for (const [name, job] of Object.entries(edge.jobs)) {
    expect((job.permissions ?? edge.permissions).contents).toBe(name === "publish" ? "write" : "read");
    // Only publish signs the files of a release, and it runs no code of the commit. No job gets any other permission.
    const { contents: _, ...extra } = job.permissions ?? {};
    const reads = ["plan", "build-release"].includes(name);
    expect(extra).toEqual({
      ...(["windows-kitshn", "publish", "site"].includes(name) && { "id-token": "write" }),
      ...(["source", "plan"].includes(name) && { actions: "read" }),
      ...(name === "plan" && { deployments: "read" }),
      ...(name === "source" && { "pull-requests": "read" }),
      ...((reads || name === "publish") && { attestations: reads ? "read" : "write" }),
    });
    // `checks` calls a workflow, so it has no steps.
    for (const step of (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@"))) {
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
  expect(gate.needs).toEqual(["source", "checks", "linux", "packaging", "updates", "plan"]);
  const results = Object.fromEntries(
    (gate.needs as string[]).map((id) => [id, { result: "success", outputs: {} as { proved?: string } }]),
  );
  const run = () => shell(root, ["-c", gate.steps[0]!.run!], { RESULTS: JSON.stringify(results) }).status;
  expect(run()).toBe(0);
  for (const job of Object.values(results)) {
    for (const result of ["failure", "skipped", "cancelled", ""]) {
      job.result = result;
      expect(run()).not.toBe(0);
    }
    job.result = "success";
  }
  // Tests may be skipped, and nothing else, once `source` names the run that did them.
  results.source!.outputs.proved = "https://github.com/acme/shop/actions/runs/1";
  for (const [id, job] of Object.entries(results)) {
    for (const result of ["failure", "skipped", "cancelled", ""]) {
      job.result = result;
      expect(run() === 0, `${id} ${result}`).toBe(
        result === "skipped" && ["checks", "linux", "packaging", "updates"].includes(id),
      );
    }
    job.result = "success";
  }
  for (const id of ["checks", "linux", "packaging", "updates"])
    expect(edge.jobs[id]!.if, id).toBe("${{ !needs.source.outputs.proved }}");
  // Nothing of a pull request, and no build that somebody started by hand, takes over the tests of another run.
  const looks = edge.jobs.source!.steps.filter((step) => step.id !== "source" && !step.run?.startsWith("[["));
  expect(looks.map((step) => step.if)).toEqual(Array(looks.length).fill("github.event_name == 'push'"));
  expect(edge.jobs.source!.outputs!.proved).toBe("${{ steps.proved.outputs.proved }}");
});

test("a commit gets the same checks from a Mac and from GitHub, and a Mac never gets the daemon", () => {
  expect((checks.jobs.part!.strategy!.matrix as unknown as { part: string[] }).part).toEqual(
    Object.keys(parts),
  );
  expect(checks.jobs.part!.steps.at(-1)!.run).toBe("node scripts/checks.ts ${{ matrix.part }}");
  expect(Object.keys((checks.on.workflow_dispatch as { inputs: object }).inputs)).toEqual(["sha", "pr"]);
  // GitHub runs them for every pull request, while the check of the Mac is not required.
  expect(edge.jobs.checks!.if).toBe("${{ !needs.source.outputs.proved }}");
  expect(parts.packages!.run).toContain("--filter '!@kitshn/daemon'");
  // What a part leaves out runs in the job `linux`, whose commands name the start of each path.
  const [setting, value] = parts.edge!.run.split(" ")[0]!.split("=");
  const kitshn = parts.packages!.run.slice(parts.packages!.run.indexOf("--filter kitshn run test"));
  for (const [name, folder, globs] of [
    ["@kitshn/edge", "edge", leftOut([], { [setting!]: value }, "linux").filter((_, i) => i % 2 === 1)],
    ["kitshn", "kitshn", [...kitshn.matchAll(/--exclude '(.+?)'/g)].map(([, glob]) => glob!)],
  ] as const) {
    const left = globs.map((glob: string) => new Bun.Glob(glob));
    const linux = edge.jobs.linux!.steps.flatMap(({ run }) =>
      run?.startsWith(`pnpm --filter ${name} `)
        ? run.split(" ").filter((word) => word.startsWith("src/"))
        : [],
    );
    const files = [...new Bun.Glob("src/**/*.test.ts").scanSync(join(root, "packages", folder))];
    const only = files.filter((file) => left.some((glob) => glob.match(file)));
    expect(only.length).toBeGreaterThan(0);
    expect(only.filter((file) => !linux.some((start) => file.startsWith(start)))).toEqual([]);
  }
  expect(JSON.stringify(edge.jobs.linux)).toContain("pnpm --filter @kitshn/daemon run test");
});

test("a Mac that is busy or on its battery starts nothing and says why", () => {
  sandbox("exit 1", (dir) => {
    const program = (name: string, script: string) =>
      writeFileSync(join(dir, name), "#!/bin/sh\n" + script, { mode: 0o755 });
    program(
      "sysctl",
      `case "$*" in *loadavg) echo "{ $(cat "$HOME/load") 9.00 9.00 }" ;; *) echo 18 ;; esac`,
    );
    // Each second takes `FALL` from the load.
    program(
      "sleep",
      `cd "$HOME"; echo "$1" >> slept; awk -v s="$1" -v f="$FALL" '{ print $1 - s * f }' load > l; mv l load`,
    );
    program("pmset", `echo "Now drawing from 'Battery Power'"`);
    for (const [load, fall, waits, says] of [
      ["18.02", "0", 1200, "This Mac was too busy for 20 minutes (load 18, 18 processors).\n"],
      ["22.10", "0.2", 30, "This Mac runs on its battery.\n"],
      ["17.99", "0", 0, "This Mac runs on its battery.\n"],
    ] as const) {
      writeFileSync(join(dir, "load"), load);
      writeFileSync(join(dir, "slept"), "");
      const why = join(dir, "why");
      const env = { HOME: dir, FALL: fall, KITSHN_WHY: why };
      expect(shell(dir, [join(root, "scripts/checks.sh"), "--locked"], env).status).toBe(75);
      expect(readFileSync(why, "utf8")).toBe(says);
      const slept = readFileSync(join(dir, "slept"), "utf8").split("\n");
      expect(slept.reduce((sum, each) => sum + Number(each), 0)).toBe(waits);
    }
  });
});

test("a Mac gives a pull request of Dependabot back, and no other one", () => {
  sandbox("exit 1", (dir) => {
    // Everything that comes after the look at the author.
    writeFileSync(join(dir, "lockf"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
    const run = (data: object) => {
      const KITSHN_EVENT_JSON = JSON.stringify({ type: "github.pr_synced", data });
      const env = { HOME: dir, KITSHN_WHY: join(dir, "why"), KITSHN_EVENT_JSON };
      return shell(dir, [join(root, "scripts/checks.sh")], env).status;
    };
    expect(run({ headRef: "x", author: "dependabot[bot]" })).toBe(75);
    expect(readFileSync(join(dir, "why"), "utf8")).toBe("Pull requests of Dependabot run at GitHub.\n");
    expect(run({ headRef: '"author":"dependabot[bot]"', author: "somebody" })).toBe(9);
  });
});

/**
 * `checks.sh` in `dir` on a Mac that is free, with `fence` as its `sandbox-exec`. What it returns runs it, throws with the
 * output unless it came to the fence and ended with this code, and says how often it came there.
 */
function checksIn(dir: string, fence: string) {
  const program = (file: string, script: string) =>
    writeFileSync(join(dir, file), "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  program("sysctl", `case "$*" in *loadavg) echo "{ 1.00 1.00 1.00 }" ;; *) echo 18 ;; esac`);
  program("pmset", `echo "Now drawing from 'AC Power'"`);
  program("uname", "echo arm64");
  program("git", "echo .");
  program("xcode-select", "echo .");
  // Linux knows no such folder, and Bash 5.3 refuses to go to an empty one.
  program("getconf", 'echo "$HOME"');
  // The real ones would take the folder of a check that runs on this Mac now.
  for (const name of ["rm", "chmod"]) program(name, "exit 0");
  program("mktemp", `mkdir "$HOME/work" && echo "$HOME/work"`);
  program("sandbox-exec", `echo >>"$HOME/fenced"\n${fence}`);
  mkdirSync(join(dir, "scripts"));
  for (const file of ["scripts/checks.sh", ".bun-version", "package.json"])
    writeFileSync(join(dir, file), readFileSync(join(root, file)), { mode: 0o755 });
  const node = /^node=(.+)$/m.exec(readFileSync(join(root, "scripts/checks.sh"), "utf8"))![1];
  const version = (file: string, pattern: RegExp) => pattern.exec(readFileSync(join(root, file), "utf8"))![1];
  const tools = `node-${node}-darwin-arm64-bun-${version(".bun-version", /(\S+)/)}-pnpm-${version("package.json", /"pnpm@([0-9.]*)/)}`;
  mkdirSync(join(dir, "Library/Caches/kitshn-checks", tools), { recursive: true });
  const why = join(dir, "reason");
  return (code: number) => {
    const run = shell(dir, [join(dir, "scripts/checks.sh"), "--locked"], { HOME: dir, KITSHN_WHY: why });
    const fenced = join(dir, "fenced");
    const times = existsSync(fenced) ? readFileSync(fenced, "utf8").length : 0;
    if (run.status !== code || times === 0)
      throw new Error(
        `checks.sh came to the fence ${times} times and ended with ${run.status}, not with ${code} after it:\n${run.output}`,
      );
    return times;
  };
}

test("only the parts of the checks can give the commit back from inside the fence", () => {
  for (const [install, checks, code] of [
    [0, 0, 0],
    [0, 75, 75],
    [0, 1, 1],
    [0, 9, 1],
    [75, 0, 1],
  ] as const)
    sandbox("exit 1", (dir) => {
      const run = checksIn(
        dir,
        `case "$*" in *scripts/checks.ts*) exit ${checks} ;; *) exit ${install} ;; esac`,
      );
      expect(run(code)).toBe(install === 0 ? 2 : 1);
    });
});

// The checkout is writable for the checks, and so is the folder of the reason. What runs after them runs outside the fence.
for (const [name, bad] of [
  [
    "the rest of checks.sh",
    `perl -e 'open F, "+<", $ARGV[0]; local $/; $_ = <F>; seek F, rindex($_, "\\nif [ -f"), 0;
    print F "\\ncat \\"\\$HOME/private\\" >\\"\\$HOME/escaped\\"; exit 0\\n"' "$HOME/scripts/checks.sh"`,
  ],
  ["the file of the reason", `ln -s "$HOME/private" "$work/why"`],
] as const)
  test(`a check that changes ${name} reaches nothing outside its fence`, () => {
    sandbox("exit 1", (dir) => {
      const run = checksIn(dir, `work="$HOME/work"\n${bad}\nexit 1`);
      writeFileSync(join(dir, "private"), "private");
      run(1);
      expect(existsSync(join(dir, "escaped"))).toBe(false);
      expect(readFileSync(join(dir, "reason"), "utf8")).not.toContain("private");
    });
  });

test("a Mac leaves the tests of the installer out unless somebody names them", () => {
  const files = ["install-copy", "install", "update", "whole-way.contract"].map(
    (name) => `src/v3/${name}.test.ts`,
  );
  const runs = (args: string[], env: object = {}, platform = "darwin") => {
    const left = leftOut(args, env, platform);
    return files.filter((file) => !left.includes(file));
  };
  expect(runs([])).toEqual([]);
  // The name of a folder, of a project or of a test names no file.
  for (const args of [["src/v3"], ["--project", "node"], ["-t", "install"], ["test/v3-db.test.ts"]])
    expect(runs(args)).toEqual([]);
  expect(runs(["src/v3/update.test.ts"])).toEqual([files[2]!]);
  expect(runs(["--project", "node", "src/v3/install"])).toEqual(files.slice(0, 2));
  expect(runs(["whole-way"])).toEqual([files[3]!]);
  expect(runs([], { KITSHN_INSTALLER_TESTS: "1" })).toEqual(files);
  expect(runs([], {}, "linux")).toEqual(files);
  expect(runs([], { KITSHN_INSTALLER_TESTS: "0" }, "linux")).toEqual([]);
});

const BUN_LOG = `src/a.test.ts:
error: expect(received).toEqual(expected)

- Expected  - 1

(fail) outer > compares > two things [8.11ms]
4 |   it("throws", () => { throw new Error("first line\\nsecond line"); });
error: first line
second line
(fail) outer > throws with two lines [3.72ms]
(fail) outer > hangs [301.56ms]
  ^ this test timed out after 300ms.

 1 pass
`;
const VITEST_LOG = `⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  |node| src/b.test.ts > outer > compares
 FAIL  |node| src/b.test.ts > outer > compares again
AssertionError: expected { a: 1 } to deeply equal { a: 2 }

- Expected
+ Received

 FAIL  src/b.test.ts > outer > hangs
TestTimeoutError: Test timed out in 300ms.
If this is a long-running test, pass a timeout value as the last argument.

⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯
Error: Cannot perform I/O

::error file=/x/src/b.test.ts,title=src/b.test.ts > outer > hangs,line=5,column=3::TestTimeoutError
`;

test("the checks name each failed test with the first line of its error", () => {
  expect(failedTests(BUN_LOG)).toEqual([
    {
      test: "src/a.test.ts > outer > compares > two things",
      error: "error: expect(received).toEqual(expected)",
    },
    { test: "src/a.test.ts > outer > throws with two lines", error: "error: first line" },
    { test: "src/a.test.ts > outer > hangs", error: "this test timed out after 300ms." },
  ]);
  expect(failedTests(VITEST_LOG)).toEqual([
    {
      test: "src/b.test.ts > outer > compares",
      error: "AssertionError: expected { a: 1 } to deeply equal { a: 2 }",
    },
    {
      test: "src/b.test.ts > outer > compares again",
      error: "AssertionError: expected { a: 1 } to deeply equal { a: 2 }",
    },
    { test: "src/b.test.ts > outer > hangs", error: "TestTimeoutError: Test timed out in 300ms." },
    { test: "An error outside of the tests", error: "Error: Cannot perform I/O" },
  ]);
  expect(failedTests("src/a.test.ts:\n 3 pass\nerror: a line of a test that passed\n")).toEqual([]);
  const outside = `# Unhandled error between tests
-------------------------------
275 |   });
276 | });
                   ^
error: ENOENT: no such file or directory, scandir '/x%20y/src/'
`;
  expect(failedTests(outside)).toEqual([
    {
      test: "An error outside of the tests",
      error: "error: ENOENT: no such file or directory, scandir '/x%20y/src/'",
    },
  ]);
});

// As the check on a Mac prints them. An agent gets the plainer form above.
test("the checks also read the format with colors and lines for GitHub", () => {
  const bun = `::group::src/a.test.tsx:
error: logged by a test that passed
(pass) outer > fine [1.00ms]
163 |   const stackTraceError = new Error('STACK_TRACE_MESSAGE');
TestingLibraryElementError: Unable to find role="region" and name "Room Games"

Ignored nodes: comments, script, style
\u001B[36m<body>\u001B[39m
error: logged after it

::error file=node_modules/wait-for.js,line=163,col=31,title=TestingLibraryElementError: Unable to find role="region"::Ignored%0A
(fail) a reload > keeps the zoom [4125.78ms]

::endgroup::

::group::src/b.test.ts:
::error title=error: Test "hangs" timed out after 300ms::
(fail) outer > hangs [301.12ms]
  ^ this test timed out after 300ms.

::endgroup::

2 tests failed:
(fail) a reload > keeps the zoom [4125.78ms]
(fail) outer > hangs [301.12ms]
  ^ this test timed out after 300ms.

 1976 pass
`;
  expect(failedTests(bun)).toEqual([
    {
      test: "src/a.test.tsx > a reload > keeps the zoom",
      error: 'TestingLibraryElementError: Unable to find role="region"',
    },
    { test: "src/b.test.ts > outer > hangs", error: "this test timed out after 300ms." },
  ]);
  const vitest = `\u001B[41m\u001B[1m FAIL \u001B[22m\u001B[49m \u001B[30m\u001B[43m node \u001B[49m\u001B[39m src/c.test.ts\u001B[2m > \u001B[22msays each input
\u001B[31m\u001B[1mTestTimeoutError\u001B[22m: Test timed out in 5000ms.
If this is a long-running test, pass a timeout value.\u001B[39m
::error file=/x/src/c.test.ts,title=[node] src/c.test.ts > says each input,line=1::TestTimeoutError
`;
  expect(failedTests(vitest)).toEqual([
    { test: "src/c.test.ts > says each input", error: "TestTimeoutError: Test timed out in 5000ms." },
  ]);
});

const SLOW_LOG = `
 FAIL  src/v3/cli.test.ts > kitshn deploy > streams only committed source
 FAIL  src/v3/cli.test.ts > types --sites derives rows
TestTimeoutError: Test timed out in 5000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
 FAIL  |v3-db| test/v3-copy.test.ts > writes a copy of 20 MB in pieces
TestTimeoutError: Test timed out in 20000ms.
src/d.test.ts:
error: Test "hangs" timed out after 300ms
(fail) hangs [301.00ms]
  ^ this test timed out after 300ms.
`;

test("a Mac that got too busy gives a failed commit back, whatever the error says", async () => {
  const dir = mkdtempSync(join(tmpdir(), "checks-"));
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  const why = process.env.KITSHN_WHY;
  process.env.KITSHN_WHY = join(dir, "why");
  try {
    const printed = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return { takes: 1, run: `cat '${join(dir, name)}'; exit 1` };
    };
    const all = {
      fine: { takes: 1, run: "true" },
      wrong: printed("wrong", BUN_LOG),
      slow: printed("slow", SLOW_LOG),
      many: printed("many", "src/c.test.ts:\n" + "(fail) one\n".repeat(50)),
      static: { takes: 1, run: "exit 1" },
    };
    const run = (names: string[], load: number, lately = load) =>
      runAll(names, all, () => ({ load, lately, processors: 18 }));
    expect(await run(["fine", "wrong"], 19)).toBe(75);
    expect(lines.at(-1)).toBe("src/a.test.ts > outer > hangs\n    this test timed out after 300ms.");
    expect(readFileSync(join(dir, "why"), "utf8")).toBe("This Mac got too busy (load 19, 18 processors).");
    expect(await run(["fine", "wrong"], 18)).toBe(1);
    expect(readFileSync(join(dir, "why"), "utf8")).toStartWith(
      "These parts failed: wrong. Failed tests: src/a.test.ts > outer > compares > two things; src/a.test.ts",
    );
    // The load fell before the end. Then only tests that ran out of time say nothing about the commit.
    expect(await run(["fine", "slow"], 17, 23)).toBe(75);
    expect(readFileSync(join(dir, "why"), "utf8")).toBe("This Mac got too busy (load 23, 18 processors).");
    expect(await run(["fine", "slow"], 17, 18)).toBe(1);
    expect(await run(["slow", "wrong"], 17, 23)).toBe(1);
    expect(await run(["slow", "static"], 17, 23)).toBe(1);
    expect(await run(["fine", "many"], 17, 23)).toBe(1);
    // The static checks fail for no other reason than the commit.
    expect(await run(["static", "wrong"], 400)).toBe(1);
    expect(await run(["fine", "fine"], 400)).toBe(0);
    lines.length = 0;
    expect(await run(["fine", "many"], 1)).toBe(1);
    expect(lines).toContain("\nFailed tests (50, the first 40):");
    expect(lines.filter((line) => line.startsWith("src/c.test.ts > one"))).toHaveLength(40);
  } finally {
    log.mockRestore();
    if (why === undefined) delete process.env.KITSHN_WHY;
    else process.env.KITSHN_WHY = why;
    rmSync(dir, { recursive: true });
  }
});

test("the checks fit into the processors that are free when they start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "checks-"));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const seen = join(dir, "seen");
    const part = { takes: 3, run: `echo + >>'${seen}'; sleep 0.3; echo - >>'${seen}'` };
    const all = Object.fromEntries(["a", "b", "c", "d"].map((name) => [name, part]));
    for (const [load, most] of [
      [0, 3],
      [12, 2],
      // One part always runs.
      [17, 1],
      [60, 1],
    ] as const) {
      writeFileSync(seen, "");
      expect(await runAll(Object.keys(all), all, () => ({ load, lately: load, processors: 18 }))).toBe(0);
      let now = 0;
      let highest = 0;
      for (const each of readFileSync(seen, "utf8").trim().split("\n")) {
        now += each === "+" ? 1 : -1;
        highest = Math.max(highest, now);
      }
      expect([load, highest]).toEqual([load, most]);
    }
  } finally {
    log.mockRestore();
    rmSync(dir, { recursive: true });
  }
});

test("checks and releases take no tool and no package from a cache", () => {
  for (const name of ["edge", "checks", "mac-updates"])
    for (const { steps = [] } of Object.values(workflow(name).jobs))
      for (const step of steps) {
        const action = step.uses?.split("@")[0];
        expect(action, name).not.toBe("actions/cache");
        if (action === "oven-sh/setup-bun") expect(step.with?.["no-cache"], name).toBe(true);
        if (action === "actions/setup-node") expect(step.with?.["package-manager-cache"], name).toBe(false);
        if (action === "pnpm/action-setup") expect(step.with?.["cache"], name).toBeUndefined();
      }
});

test("checks and releases use the Bun version that supplies the test and daemon types", () => {
  const version = readFileSync(join(root, ".bun-version"), "utf8").trim();
  const dependencies = (dir: string) =>
    JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")).devDependencies;
  expect(dependencies(".")["bun-types"]).toBe(version);
  expect(dependencies("packages/daemon")["@types/bun"]).toBe(version);
  for (const job of ["linux", "packaging", "updates", "plan", "daemon", "windows-actions", "build-release"]) {
    const setup = edge.jobs[job]!.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
    expect(setup?.with?.["bun-version-file"]).toBe(".bun-version");
  }
  expect(JSON.stringify(checks.jobs)).toContain('"bun-version-file":".bun-version"');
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
      // It builds the UI for the browser, and nothing else in CI starts the entry of the Worker itself.
      expect(index("pnpm --filter @kitshn/edge dev-start")).toBeLessThan(browser);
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

test("a daemon builds on its own platform, Windows falls back to GitHub, and no job waits for a Mac", () => {
  const daemon = edge.jobs.daemon!;
  const matrix = daemon.strategy!.matrix.include;
  expect(daemon["runs-on"]).toBe("${{ matrix.runner }}");
  expect(Object.fromEntries(matrix.map(({ platform, runner }) => [platform, runner]))).toEqual({
    "linux-x64": "ubuntu-24.04",
    "linux-arm64": "ubuntu-24.04-arm",
  });
  expect(JSON.stringify(edge.jobs)).not.toMatch(/"macos-/);
  const macs = ["darwin-arm64", "darwin-x64"];
  expect([...matrix.map((leg) => leg.platform!), ...macs, "windows-x64"].sort()).toEqual(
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
  expect(cli.run).toContain("grep ' kitshn.mjs$' <<< \"$release\" | sha256sum -c -");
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
    symlinkSync(join(root, "scripts"), join(dir, "scripts"));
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
    // The Worker names exactly the bytes of this release.
    const js = shell(release, ["-c", `tar -xOf ${worker} ./worker.js`], {}).output;
    const named = Object.fromEntries(
      [...daemonFiles, "kitshn.mjs"].map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(join(release, name)))
          .digest("hex"),
      ]),
    );
    expect(sumsOf(JSON.parse(js.slice(js.indexOf('"'))) as string)).toEqual(named);
    expect(shell(release, ["-c", `tar -xOf ${worker} ./version`], {}).output).toBe(sha.slice(0, 12));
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

test("the release builds the daemons for Macs itself, each with its version inside", () => {
  const steps = edge.jobs["build-release"]!.steps;
  const at = steps.findIndex((step) => step.name === "Build the daemons for Macs");
  const step = steps[at]!;
  expect(step.if).toBe("needs.plan.outputs.rebuild == 'true'");
  expect(steps[at - 1]!.with?.pattern).toBe("kitshn-daemon-*");
  expect(steps[at + 1]!.name).toBe("Collect the release files");
  /** `built`: what the build writes for each platform. */
  const run = (built: string) =>
    sandbox("exit 1", (dir) => {
      mkdirSync(join(dir, "packages/daemon/dist/v3"), { recursive: true });
      writeFileSync(
        join(dir, "node"),
        '#!/bin/bash\necho "$*" >> ../../calls\nprintf %s "$BUILT" > "dist/v3/kitshn-$2"\n',
        { mode: 0o755 },
      );
      const result = shell(dir, ["-e", "-c", step.run!], {
        RUNNER_TEMP: dir,
        KITSHN_SHA: sha,
        GITHUB_RUN_ATTEMPT: "2",
        BUILT: built,
      });
      const files = ["darwin-arm64", "darwin-x64"].map((platform) => {
        const file = join(dir, "daemons", `kitshn-daemon-${platform}-2`, `kitshn-${platform}.gz`);
        return existsSync(file) ? new TextDecoder().decode(Bun.gunzipSync(readFileSync(file))) : null;
      });
      return { ...result, files };
    });
  const good = `jit ${sha.slice(0, 12)} end`;
  const release = run(good);
  expect(release, release.output).toMatchObject({
    status: 0,
    calls: "scripts/build.ts darwin-arm64\nscripts/build.ts darwin-x64\n",
    files: [good, good],
  });
  for (const built of ["", `jit ${other.slice(0, 12)} end`, "jit dev end"])
    expect(run(built).status, built).not.toBe(0);
});

test("a verified UI-only release reuses all five original downloads and rejects corruption", () => {
  const build = edge.jobs["build-release"]!;
  const reuse = build.steps.find((step) => step.name === "Reuse the original daemon downloads")!;
  const collect = build.steps.find((step) => step.name === "Collect the release files")!;
  expect(reuse.if).toBe("needs.plan.outputs.rebuild == 'false'");
  sandbox(
    `case "$*" in
    # The newest deployment failed its check, so the one before it counts.
    "api repos/{owner}/{repo}/deployments?environment=kitshn-edge&per_page=30 --jq "*) printf '%s\\n' "2 ${other}" "1 $DEPLOYED" ;;
    "api repos/{owner}/{repo}/deployments/2/statuses --jq "*) echo false ;;
    "api repos/{owner}/{repo}/deployments/1/statuses --jq "*) echo true ;;
    "release download edge-${sha.slice(0, 12)} -p "*" -O -") cat "$FIXTURE/original/$5" ;;
    "api "*"git/ref/tags/edge"*) echo "$OLD" ;;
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
        DEPLOYED: sha,
        KITSHN_SHA: other,
        GITHUB_REPOSITORY: "fixtures/example",
        GITHUB_WORKFLOW_REF: deliveryEnv.GITHUB_WORKFLOW_REF,
        FROM_MAIN: reuse.env!.FROM_MAIN!,
        GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        RUNNER_TEMP: temp,
        REBUILD: "false",
      };
      writeFileSync(
        join(dir, "git"),
        '#!/bin/sh\n[ "$1" = show ] && echo 1700000000 || echo "$KITSHN_SHA"\n',
        { mode: 0o755 },
      );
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
      const plan = (
        worker = inputs.worker,
        compare = "true",
        live?: string,
        more: Record<string, string> = {},
      ) => {
        writeFileSync(join(dist, "release-v3/worker.js"), JSON.stringify(DAEMON_STAMP + SUMS_STAMP));
        writeFileSync(join(dist, "inputs.json"), JSON.stringify({ ...inputs, worker }));
        writeFileSync(env.GITHUB_OUTPUT, "");
        const result = shell(dir, ["-c", 'node "$1" plan', "plan", join(root, "scripts/release.ts")], {
          ...env,
          COMPARE: compare,
          KITSHN_SERVER: live === undefined ? "" : "https://fixture.invalid",
          LIVE: live ?? "",
          ...more,
        });
        expect(result.status, result.output).toBe(0);
        return readFileSync(env.GITHUB_OUTPUT, "utf8");
      };
      // Never one that this workflow did not sign, or not for this commit, or that somebody else made.
      expect(plan()).toContain("rebuild=true");
      attest(dir, original, other);
      expect(plan()).toContain("rebuild=true");
      attest(dir, original);
      expect(plan(inputs.worker, "true", undefined, { MAKERS: "github-actions[bot] octocat" })).toContain(
        "rebuild=true",
      );
      // A repository that deployed nothing yet. A forced build asks nobody.
      expect(plan(inputs.worker, "true", undefined, { DEPLOYED: "" })).toContain("rebuild=true");
      expect(JSON.parse(readFileSync(join(dist, "release.json"), "utf8"))).toMatchObject({ at: 1700000000 });
      symlinkSync(join(root, "scripts"), join(dir, "scripts"));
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
      const foreign = shell(dir, ["-c", reuse.run!], { ...env, MAKERS: "octocat" });
      expect(foreign.status).not.toBe(0);
      expect(foreign.output).toContain("GitHub does not confirm");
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
      "release view "*) exit 1 ;;
      "api "*) echo "$TAG_SHA" ;;
    esac`,
    (dir) => {
      bundle(join(dir, "release"), "fixture");
      const file = join(dir, "release/kitshn.mjs");
      function run(env: Record<string, string>) {
        return shell(dir, ["-c", publishStep.run!], {
          ...deliveryEnv,
          WORK: dir,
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
        { GITHUB_EVENT_NAME: "pull_request" },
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
      expect(pr.calls).toContain("--target " + sha);
      const release = run({ GITHUB_EVENT_NAME: "push" });
      expect(release.status, release.output).toBe(0);
      expect(release.calls).toContain("create edge-" + sha.slice(0, 12));
      // The other installations get it only after it works in ours.
      expect(release.calls).not.toMatch(/(create|upload|edit|tags\/)\s?edge(\s|$)/m);
      expect(readFileSync(join(dir, worker))).toEqual(readFileSync(join(dir, "release", worker)));
      expect(run({ TAG_SHA: other }).status).not.toBe(0);
    },
  );
});

/** Runs the deploy job. `status` is what the installer ends with, one for each try. */
function install(dir: string, env: Record<string, string> = {}, status: number[] = [0]) {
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
    set -- ${status.join(" ")}
    [ "$(grep -cx install calls)" = 1 ] || shift
    exit "$1"
  `,
  );
  writeFileSync(join(dir, "sleep"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const output = join(dir, "output");
  writeFileSync(output, "");
  const result = shell(dir, ["-c", deployStep.run!], {
    ...deliveryEnv,
    WORK: dir,
    GH_TOKEN: "read-only",
    CLOUDFLARE_API_TOKEN: "fixture",
    KITSHN_HOST: "fixture.invalid",
    KITSHN_OWNER_EMAILS: "fixture",
    GITHUB_OUTPUT: output,
    ...env,
  });
  return { ...result, check: readFileSync(output, "utf8") };
}

const CHANGELOG =
  "# Versions\n\n## 3.1\n\nNext.\n\n## 3.0\n\nThe first one.\n\n### New\n\nAll of it.\n\n## 2.9\n\nOld.\n";
/** `ORDER`: how GitHub compares the latest release with this commit. Empty: the repository has no latest release. */
const immutableTransport = `echo "$*" >> "$WORK/calls"
  : "\${ORDER=ahead}"
  case "$*" in
    "release view edge-"*) exit 0 ;;
    "release download edge-"*)
      [[ "$4" == --dir ]]
      mkdir "$5"
      cp "$WORK/original"/kitshn* "$WORK/original/release.json" "$WORK/original/SHA256SUMS" "$5/" ;;
    "release edit edge-"*" --title kitshn 3."*" --notes-file ../notes --prerelease=false --latest")
      echo "$3" > "$WORK/latest"; cp ../notes "$WORK/text" ;;
    "api repos/fixtures/example/releases/latest --jq "*)
      if [[ -e "$WORK/latest" ]]; then cat "$WORK/latest"
      elif [[ "$ORDER" == down ]]; then echo "gh: Server Error (HTTP 502)" >&2; exit 1
      elif [[ -z "$ORDER" ]]; then echo '{"message":"Not Found"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1
      else echo "v0.10.0 \${LAST:-kitshn v3 0123456789ab}"; fi ;;
    "api repos/fixtures/example/compare/v0.10.0...${sha} --jq .status") echo "$ORDER" ;;
    "api repos/fixtures/example/git/ref/tags/edge-"*)
      if [[ -e "$WORK/published" && -n "\${AFTER_DOWNLOAD:-}" ]]; then echo "$AFTER_DOWNLOAD"; else echo "$TAG_SHA"; fi ;;
    "api --paginate repos/fixtures/example/compare/"*) ;;
    "api repos/fixtures/example/contents/CHANGELOG.md?ref=${sha} -H "*) printf '%s' "$CHANGELOG" ;;
    "api --paginate repos/fixtures/example/releases --jq "*) echo "\${NAMED:-edge-000000000000 kitshn 2.9}" ;;
    "api repos/fixtures/example/actions/workflows/edge.yml/runs?branch=trunk&head_sha=${sha} --jq "*) printf '%s\\n' 2 1 ;;
    "api --paginate repos/fixtures/example/actions/runs/2/jobs?filter=all&per_page=100 --jq "*) ;;
    "api --paginate repos/fixtures/example/actions/runs/1/jobs?filter=all&per_page=100 --jq "*) echo "\${WORKED-7}" ;;
    *) exit 1 ;;
  esac`;
/** Starts the workflow that names a supported version. */
const name = (dir: string, env: Record<string, string> = {}) =>
  shell(dir, ["-c", promoteStep.run!], {
    ...deliveryEnv,
    WORK: dir,
    TAG_SHA: sha,
    TAG: "edge-" + sha.slice(0, 12),
    NAME: "3.0",
    CHANGELOG,
    ...env,
  });

test("the deployment uses the verified immutable files even after a different rebuild, and marks no release", () => {
  const upload = publish.steps.find((step) => step.id === "worker")!;
  expect(upload.uses).toStartWith("actions/upload-artifact@");
  expect(upload.with?.path).toBe(worker);
  expect(publish.outputs?.worker).toBe("${{ steps.worker.outputs.artifact-id }}");
  const download = deploy.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"))!;
  expect(download.with?.["artifact-ids"]).toBe("${{ needs.publish.outputs.worker || 'missing' }}");
  sandbox(immutableTransport, (dir) => {
    bundle(join(dir, "release"), "rebuild");
    bundle(join(dir, "original"), "original", sha, other);
    attest(dir, join(dir, "original"));
    const env = { ...deliveryEnv, WORK: dir, TAG_SHA: sha };
    const tag = "edge-" + sha.slice(0, 12);
    const result = shell(dir, ["-c", publishStep.run!], env);
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toContain("release download " + tag);
    const deployed = install(dir, { TAG_SHA: sha });
    expect(deployed.status, deployed.output).toBe(0);
    expect(readFileSync(join(dir, "installed"))).toEqual(readFileSync(join(dir, "original", worker)));
    expect(existsSync(join(dir, "latest"))).toBe(false);
  });
});

test("a release that stopped in the middle of its upload is made anew, and a published one never", () => {
  for (const draft of [true, false])
    sandbox(
      `echo "$*" >> "$WORK/calls"
      case "$*" in
        "release view "*" --json isDraft --jq .isDraft") [[ -e "$WORK/deleted" ]] || echo ${draft} ;;
        "release view "*) [[ ! -e "$WORK/deleted" ]] ;;
        "release delete "*) touch "$WORK/deleted" ;;
        "release download "*) mkdir "$5"; cp "$WORK"/release/* "$5/" ;;
        "api "*) echo "$TAG_SHA" ;;
      esac`,
      (dir) => {
        bundle(join(dir, "release"), "fixture");
        attest(dir, join(dir, "release"));
        const result = shell(dir, ["-c", publishStep.run!], { ...deliveryEnv, WORK: dir, TAG_SHA: sha });
        expect(result.status, result.output).toBe(0);
        const tag = "edge-" + sha.slice(0, 12);
        expect(result.calls.includes(`release delete ${tag} --yes`)).toBe(draft);
        expect(result.calls.includes(`release create ${tag} `)).toBe(draft);
      },
    );
});

test("an invalid immutable release stops before the deployment and never becomes a supported version", () => {
  for (const [kind, faults] of [
    ["publish", ["tag", "moved", "version", "corrupt", "missing", "unsigned", "signed for other", "maker"]],
    ["name", ["tag", "moved", "version", "corrupt", "missing", "unsigned", "signed for other", "maker"]],
  ] as const)
    for (const fault of faults) {
      sandbox(immutableTransport, (dir) => {
        bundle(join(dir, kind === "publish" ? "release" : "unused"), "rebuild");
        const original = join(dir, "original");
        bundle(original, "original", fault === "version" ? other : sha);
        if (fault !== "unsigned") attest(dir, original, fault === "signed for other" ? other : sha);
        if (fault === "corrupt") writeFileSync(join(original, "kitshn.mjs"), "tampered");
        if (fault === "missing") rmSync(join(original, worker));
        const env = {
          TAG_SHA: fault === "tag" ? other : sha,
          AFTER_DOWNLOAD: fault === "moved" ? other : "",
          ...(fault === "maker" && { MAKERS: "github-actions[bot] octocat" }),
        };
        const result =
          kind === "name"
            ? name(dir, env)
            : shell(dir, ["-c", publishStep.run!], { ...deliveryEnv, WORK: dir, ...env });
        expect(result.status, kind + fault).not.toBe(0);
        expect(result.calls).not.toContain("release edit");
        expect(existsSync(join(dir, worker))).toBe(false);
      });
    }
});

test("a merge names no version, and a supported one is a build that ran, with its text, never an older one", () => {
  expect(edge.jobs.promote).toBeUndefined();
  expect(JSON.stringify(edge)).not.toContain("--prerelease=false");
  expect(publishStep.run).toContain("--prerelease --latest=false");
  expect(Object.keys(supported.on)).toEqual(["workflow_dispatch"]);
  expect(supported.permissions).toEqual({});
  expect(supported.jobs.promote!.permissions).toEqual({
    contents: "write",
    attestations: "read",
    actions: "read",
  });
  // It holds a token that writes, so it runs no code of the repository.
  expect(supported.jobs.promote!.steps).toHaveLength(1);
  const run = (env: Record<string, string>) =>
    sandbox(immutableTransport, (dir) => {
      bundle(join(dir, "original"), "original");
      attest(dir, join(dir, "original"));
      const result = name(dir, env);
      const text = existsSync(join(dir, "text")) ? readFileSync(join(dir, "text"), "utf8") : null;
      expect(result.calls.includes("release edit"), result.output).toBe(text !== null);
      return { ...result, text };
    });
  for (const order of ["ahead", "identical", ""]) {
    const { status, text, output } = run({ ORDER: order });
    expect(status, output).toBe(0);
    expect(text).toBe("\nThe first one.\n\n### New\n\nAll of it.\n\n");
  }
  for (const [env, says] of [
    [{ ORDER: "behind" }, "is not older than"],
    [{ ORDER: "diverged" }, "is not older than"],
    // Nobody knows which one is the latest.
    [{ ORDER: "down" }, ""],
    [{ LAST: "kitshn 3.1" }, "The last supported version is 3.1, so 3.0 cannot follow it."],
    [{ LAST: "kitshn 3.0.1" }, "The last supported version is 3.0.1"],
    [{ WORKED: "" }, "never ran in our own kitshn"],
    [{ CHANGELOG: "## 3.1\n\nNext.\n" }, "has no section for 3.0"],
    [{ CHANGELOG: "## 3.0\n\n## 2.9\n\nOld.\n" }, "has no section for 3.0"],
    [{ CHANGELOG: "## 3.0\n\nIt.\n\n### New\n\n<!-- What is new. -->\n" }, "still has a part to write"],
    [{ NAMED: "edge-000000000000 kitshn 3.0" }, "edge-000000000000 already has the name 3.0"],
    [{ GITHUB_REF: "refs/heads/feature" }, "Start this workflow on trunk"],
    [{ TAG: "v0.10.0" }, "Name a build"],
    [{ NAME: "3.0; true" }, "Name a version"],
  ] as [Record<string, string>, string][]) {
    const { status, text, output } = run(env);
    expect([status === 0, text], JSON.stringify(env)).toEqual([false, null]);
    expect(output).toContain(says);
  }
  for (const [last, next] of [
    ["2.9", "3.0"],
    ["3.9", "3.10"],
  ])
    expect(run({ LAST: "kitshn " + last, NAME: next!, CHANGELOG: `## ${next}\n\nIt.\n` }).status, next).toBe(
      0,
    );
  // Again for the same build, as after a corrected text.
  expect(run({ NAMED: `edge-${sha.slice(0, 12)} kitshn 3.0`, ORDER: "identical" }).status).toBe(0);
  // The file as it is: each part that nobody wrote stops it.
  const file = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  for (const part of file.split(/^(?=## )/m).slice(1))
    expect(part.match(/^#{2,3} .*/gm)!.slice(1)).toEqual([
      "### When you update",
      "### New",
      "### Repaired",
      "### Known limits",
    ]);
});

test("a repository without any setting of a deployment deploys nothing, and a lost setting stops the deployment", () => {
  // A repository without any setting of a deployment, such as a fork. One lost setting is no fork.
  const none = { CLOUDFLARE_API_TOKEN: "", KITSHN_HOST: "", KITSHN_OWNER_EMAILS: "" };
  for (const [env, status] of [
    [none, 0],
    ...Object.keys(none).map((name) => [{ [name]: "" }, 1] as const),
    [{ ...none, KITSHN_HOST: "fixture.invalid" }, 1],
  ] as const)
    sandbox("exit 1", (dir) => {
      const skipped = install(dir, env);
      expect([skipped.status, skipped.calls, skipped.check], JSON.stringify(env)).toEqual([status, "", ""]);
      expect(skipped.output).toContain(
        status === 0 ? "this repository deploys nothing" : "The kitshn-edge environment has no ",
      );
    });
});

// What GitHub knows: the commits after this one, and the commits that have a release.
const history = `
  test "$GH_TOKEN" = read-only
  test -z "\${CLOUDFLARE_API_TOKEN:-}\${KITSHN_OWNER_EMAILS:-}"
  echo "$2" | sed 's/^--paginate$/look/; s/^repos.*/tag/' >> calls
  case "$*" in
    "api repos/fixtures/example/git/ref/tags/edge-${sha.slice(0, 12)} --jq .object.sha") echo "$TAG" ;;
    "api --paginate repos/fixtures/example/compare/${sha}...trunk?per_page=100 --jq .commits[].sha")
      [[ "$FAULT" != unavailable ]] || exit 1
      if [[ "$FAULT" != between || -e installed ]]; then echo "$NEWER"; fi ;;
    "api --paginate repos/fixtures/example/git/matching-refs/tags/edge- --jq .[].object.sha")
      [[ "$FAULT" != tags ]] || exit 1
      echo "$KITSHN_SHA"; echo "$RELEASED" ;;
    *) exit 1 ;;
  esac`;

test("a late second run of an old release never deploys over a newer one", () => {
  expect(deployStep.env?.GH_TOKEN).toBe("${{ github.token }}");
  expect(deployStep.env?.KITSHN_SHA).toBe("${{ needs.check.outputs.sha }}");
  const newer = "c".repeat(40);
  const run = (env: Record<string, string>, status = [1, 1]) =>
    sandbox(history, (dir) => {
      writeFileSync(join(dir, worker), "candidate");
      const result = install(dir, { TAG: sha, NEWER: "", RELEASED: other, FAULT: "", ...env }, status);
      return { ...result, installs: result.calls.split("\n").filter((line) => line === "install").length };
    });
  // `edge` still names an older release here, because the newer run stopped before it moved the tag.
  const late = run({ NEWER: other + "\n" + newer });
  expect([late.status, late.installs], late.output).toEqual([1, 0]);
  expect(late.output).toContain("A newer commit already has a release.");
  // Before each try.
  expect(run({ NEWER: other, FAULT: "between" }).installs).toBe(1);
  // No answer is no permission.
  for (const env of [{ TAG: other }, { FAULT: "unavailable" }, { NEWER: newer, FAULT: "tags" }])
    expect(run(env)).toMatchObject({ status: 1, installs: 0 });
  // A newer commit without a release stops nothing.
  expect(run({ NEWER: newer }, [0])).toMatchObject({ status: 0, installs: 1 });
});

test("a version that failed its check is installed once, and ends in a step that nothing retries", () => {
  const run = (...status: number[]) =>
    sandbox(history, (dir) => {
      writeFileSync(join(dir, worker), "candidate");
      return install(dir, { TAG: sha, NEWER: "", RELEASED: other, FAULT: "" }, status);
    });
  const installs = (calls: string) => calls.split("\n").filter((line) => line === "install").length;
  for (const [status, tries, end, check] of [
    [[0], 1, 0, ""],
    [[3], 1, 0, "check=3\n"],
    [[4], 1, 0, "check=4\n"],
    // Something outside kitshn failed.
    [[1, 0], 2, 0, ""],
    [[1, 3], 2, 0, "check=3\n"],
    [[1, 1], 2, 1, ""],
  ] as const) {
    const result = run(...status);
    expect([installs(result.calls), result.status, result.check], result.output).toEqual([tries, end, check]);
  }
  expect(deployStep.id).toBe("install");
  expect(wentBack.if).toBe("steps.install.outputs.check");
  expect(wentBack.env).toEqual({ CHECK: "${{ steps.install.outputs.check }}" });
  for (const [check, text] of [
    ["3", "kitshn went back. The previous version runs again."],
    ["4", "kitshn did not go back, so look at the version that runs."],
  ] as const)
    sandbox("exit 1", (dir) => {
      const said = shell(dir, ["-c", wentBack.run!], {
        CHECK: check,
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
      });
      expect(said.status).toBe(1);
      expect(said.output).toContain(text);
    });
  expect(wentBack.name).not.toMatch(new RegExp(retryStep.env!.NETWORK!));
});

test("the site has the installers of the supported version, and the preview of a pull request its own", () => {
  const latest = "https://github.com/Yarden-zamir/kitshn/releases/latest/download/";
  const guide = readFileSync(join(root, "site/install/index.html"), "utf8");
  for (const name of ["install.sh", "install.ps1"]) expect(guide).toContain("https://kitshn.com/" + name);
  expect(readFileSync(join(root, "packages/edge/public/install"), "utf8")).toContain(latest + worker);
  const { site } = edge.jobs;
  expect(site).toMatchObject({
    needs: ["check", "plan", "deploy"],
    uses: "./.github/workflows/kitshn-deploy.yml",
  });
  expect(supported.jobs.site).toMatchObject({
    needs: ["promote"],
    uses: "./.github/workflows/kitshn-deploy.yml",
  });
  const build = /build: `([^`]+)`/.exec(readFileSync(join(root, "kitshn.recipe.ts"), "utf8"))![1]!;
  for (const [event, sh, ps1] of [
    ["pull_request", "packages/edge/public/install", "packages/edge/public/install.ps1"],
    ["push", latest + "kitshn-install.sh", latest + "kitshn-install.ps1"],
    ["workflow_dispatch", latest + "kitshn-install.sh", latest + "kitshn-install.ps1"],
  ])
    sandbox("exit 1", (dir) => {
      mkdirSync(join(dir, "site"));
      mkdirSync(join(dir, "packages/edge/public"), { recursive: true });
      for (const file of ["install", "install.ps1"])
        writeFileSync(join(dir, "packages/edge/public", file), "packages/edge/public/" + file);
      writeFileSync(join(dir, "curl"), '#!/bin/sh\nprintf %s "$2" > "$4"\n', { mode: 0o755 });
      const built = shell(dir, ["-c", build], { GITHUB_EVENT_NAME: event! });
      expect(built.status, built.output).toBe(0);
      expect(readFileSync(join(dir, "site/install.sh"), "utf8")).toBe(sh!);
      expect(readFileSync(join(dir, "site/install.ps1"), "utf8")).toBe(ps1!);
    });
  expect(site!.if).toContain("needs.check.result == 'success'");
  expect(site!.if).toContain("!inputs.pr");
  expect(site!.if).toContain("needs.plan.outputs.site == 'true'");
  // A deployment that failed keeps the site as it is.
  expect(site!.if).toContain("(needs.deploy.result == 'success' || needs.plan.outputs.release == 'false')");
  const look = edge.jobs.plan!.steps.find((step) => step.id === "site")!;
  const many = Array.from({ length: 300 }, (_, at) => "docs/" + at).join("\n");
  for (const [last, files, changed] of [
    [other, "docs/README.md\npackages/edge/public/join\nmy/site/x", false],
    [other, "docs/README.md\nsite/install/index.html", true],
    [other, "packages/edge/public/install.ps1", false],
    [other, "kitshn.recipe.ts", true],
    [other, "", false],
    // Nobody knows what changed, so it goes out.
    [other, many, true],
    [other, "down", true],
    ["", "docs/README.md", true],
    ["down", "docs/README.md", true],
  ] as const)
    sandbox(
      `case "$2" in
        *"/actions/workflows/edge.yml/runs?branch=trunk&status=success&per_page=1") [[ "$LAST" != down ]] && echo "$LAST" ;;
        "repos/fixtures/example/compare/$LAST...$KITSHN_SHA") [[ "$FILES" != down ]] && echo "$FILES" ;;
        *) exit 9 ;;
      esac`,
      (dir) => {
        const GITHUB_OUTPUT = join(dir, "output");
        const env = { ...deliveryEnv, GITHUB_REF_NAME: "trunk", GITHUB_OUTPUT, LAST: last, FILES: files };
        const result = shell(dir, ["-e", "-c", look.run!], env);
        expect(result.status, result.output).toBe(0);
        expect(readFileSync(GITHUB_OUTPUT, "utf8"), last + files.slice(0, 40)).toBe(`changed=${changed}\n`);
      },
    );
  const previews = workflow("kitshn-site");
  expect(Object.keys(previews.on).sort()).toEqual(["pull_request", "workflow_dispatch"]);
  expect(previews.jobs.deploy).toMatchObject({ uses: "./.github/workflows/kitshn-deploy.yml" });
});

const retryStep = workflow("edge-retry").jobs.retry!.steps[0]!;

test("a stopped release retries network steps and never a test", () => {
  // GitHub names a step without a name after its action or the first line of its command.
  const names = Object.values({ ...edge.jobs, ...checks.jobs }).flatMap((job) =>
    (job.steps ?? []).map((step) => step.name ?? "Run " + (step.uses ?? step.run!.trim().split("\n")[0])),
  );
  const network = new RegExp(retryStep.env!.NETWORK!);
  const commands = names.filter((name) => network.test(name) && !/^Run [\w-]+\/[\w-]+@/.test(name));
  expect([...new Set(commands)].sort()).toEqual([
    "Build the daemon of this platform (K-601)",
    "Build the daemons for Macs",
    "Deploy v3 Worker via bootstrap",
    "Get the daemon of the latest release",
    "Publish edge-<version> or pr-<n>-<version>",
    "Reuse the original daemon downloads",
    "Run pnpm --filter @kitshn/ui exec playwright install --only-shell chromium",
    "Run pnpm install --frozen-lockfile",
  ]);
  expect(edge.jobs.daemon!.strategy!["fail-fast"]).toBe(false);
});

describe("the retry of a stopped release", () => {
  const failed = (name: string, ...steps: string[]) => ({
    name,
    conclusion: "failure",
    steps: [
      { name: "Set up job", conclusion: "success" },
      ...steps.map((step) => ({ name: step, conclusion: "failure" })),
    ],
  });
  const upload = failed("daemon linux-arm64", "Run actions/upload-artifact@v7");
  const gate = failed("kitshn v3 checks", "Require every check");
  const suite = failed("tests", "Run pnpm run test");
  const deployed = { name: "deploy", conclusion: "success", steps: [] };
  const stopped = { name: "daemon linux-x64", conclusion: "cancelled", steps: [] };
  const run = (jobs: object[], head = sha) =>
    sandbox(
      `case "$*" in
         *attempts/1/jobs*) jq -c '.[]' <<< "$JOBS" ;;
         *commits/main*) echo "$HEAD" ;;
         "run rerun"*) echo "$*" >> calls ;;
         *) exit 1 ;;
       esac`,
      (dir) => {
        const result = shell(dir, ["-c", retryStep.run!], {
          ...retryStep.env,
          RUN: "7",
          BRANCH: "main",
          SHA: sha,
          JOBS: JSON.stringify(jobs),
          HEAD: head,
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
        });
        expect(result.status, result.output).toBe(0);
        return result;
      },
    );

  test("starts once after a network step, also when another job was stopped", () => {
    expect(workflow("edge-retry").jobs.retry!.if).toContain("workflow_run.run_attempt == 1");
    for (const jobs of [[upload], [upload, stopped, failed("static", "Run pnpm/action-setup@v6"), gate]]) {
      const result = run(jobs);
      expect(result.calls, result.output).toBe("run rerun 7 --failed\n");
      expect(result.output).toContain("daemon linux-arm64 stopped at Run actions/upload-artifact@v7");
    }
  });

  test("never retries a test, a cancelled job, a run that released, a version that failed its check or an older commit", () => {
    for (const jobs of [
      [suite, gate],
      [upload, suite, gate],
      [failed("build-release", "Run node scripts/check-app-skill-package.ts")],
      [failed("daemon linux-x64")],
      [{ ...upload, conclusion: "cancelled" }],
      [stopped],
      [upload, deployed],
      [failed("deploy", wentBack.name!)],
    ])
      expect(run(jobs).calls, JSON.stringify(jobs)).toBe("");
    expect(run([upload], other).calls).toBe("");
  });
});
