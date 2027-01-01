import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST,
  appId,
  aud,
  checkKey,
  policyId,
  pageInfo,
  ok,
  freshMfa,
  existingApp,
  freshRoutes,
  latestVersion,
  ENROLLED,
  MIGRATED_SECRETS,
  migratedRoutes,
} from "./install.fixture.ts";
import { stampSums } from "../../scripts/release.ts";
import { buildRelease, releaseFolder } from "./local-cloudflare.fixture.ts";

const installPath = join(import.meta.dirname, "../../public/install");

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}
interface Binding {
  readonly type: string;
  readonly name: string;
  readonly text?: string;
}

/**
 * A fake `curl` on the PATH. It logs each call, answers from routes.json ("METHOD path?query", else "METHOD path"), and
 * makes the result of a new application, policy or login page from the request body as Cloudflare does.
 */
const FAKE_CURL = `#!/bin/sh
if [ -n "$REAL_PATH" ]; then
  printf '%s\\n' "curl $*" >>"$FAKE_DIR/programs"
  PATH=$REAL_PATH
fi
out="" code="" url="" method=GET body=""
while [ $# -gt 0 ]; do
  case "$1" in
  -o) out=$2; shift ;;
  -w) code=$2; shift ;;
  -X) method=$2; shift ;;
  -H) shift ;;
  -K) cat "$2" >>"$FAKE_DIR/headers"; shift ;;
  -d) body=$2; shift ;;
  --data-binary) body=$(cat "\${2#@}"); shift ;;
  -F) case "$2" in
      worker.js=@*) if [ -n "$CAPTURE_WORKER" ]; then file=\${2#worker.js=@}; cp "\${file%%;*}" "$CAPTURE_WORKER"; fi ;;
      metadata=@*) file=\${2#metadata=@}; body=$(cat "\${file%%;*}") ;; esac; shift ;;
  https://*) url=$1 ;;
  esac
  shift
done
full=\${url#https://api.cloudflare.com/client/v4}
path=\${full%%\\?*}
jq -nc --arg method "$method" --arg path "$path" --arg body "$body" '{$method, $path, $body}' >>"$FAKE_DIR/calls"
ok() { jq -c '{success: true, errors: [], result: .}'; }
id='gsub("[^a-z0-9]"; "-")'
answer=$(jq -c --arg full "$method $full" --arg key "$method $path" '.[$full] // .[$key] // empty' "$FAKE_DIR/routes.json")
case "$answer" in
  *'"afterAppUpdate"'*)
    if grep -q '"method":"PUT","path":"/accounts/acc/access/apps/' "$FAKE_DIR/calls"; then
      answer=$(printf '%s' "$answer" | jq -c '.afterAppUpdate')
    fi ;;
  *'"afterAssets"'*)
    if grep -q '/assets-upload-session' "$FAKE_DIR/calls"; then
      answer=$(printf '%s' "$answer" | jq -c '.afterAssets')
    fi ;;
  *'"onRefresh"'*)
    if grep -Fxq "$method $full" "$FAKE_DIR/read-again" 2>/dev/null; then
      answer=$(printf '%s' "$answer" | jq -c '.onRefresh')
    else
      echo "$method $full" >> "$FAKE_DIR/read-again"
    fi ;;
esac
if [ -z "$answer" ]; then
  case "$method $path" in
  "POST /accounts/acc/access/apps" | "PUT /accounts/acc/access/apps/"*)
    answer=$(printf '%s' "$body" | jq -c "{id: (\\"app-\\" + (.domain | $id)), aud: (\\"aud-\\" + (.domain | $id))} + ." | ok) ;;
  "POST /accounts/acc/access/policies") answer=$(printf '%s' "$body" | jq -c "{id: (\\"policy-\\" + (.name | $id))} + ." | ok) ;;
  "POST https://"*"/deploy/passkeys") answer='${JSON.stringify(ENROLLED)}' ;;
  "POST /accounts/acc/access/custom_pages") answer=$(printf '%s' "$body" | jq -c '{uid: ("page-" + .name)}' | ok) ;;
  *) answer=$(echo '{}' | ok) ;;
  esac
fi
if [ -n "$out" ]; then printf '%s' "$answer" >"$out"; else printf '%s' "$answer"; fi
[ -z "$code" ] || printf '%s' "$(printf '%s' "$answer" | jq -r '.httpStatus // 200')"
`;

/** Stands for each other program on the PATH: it writes down its arguments, then becomes the real one. */
const LOGGED_PROGRAM = `#!/bin/sh
printf '%s\\n' "\${0##*/} $*" >>"$FAKE_DIR/programs"
PATH=$REAL_PATH
exec "\${0##*/}" "$@"
`;
/** A folder with a `LOGGED_PROGRAM` for every program that this computer has, so no new one gets past the log. */
function loggedPrograms(dir: string, path: string) {
  const folder = join(dir, "programs-of-the-path");
  mkdirSync(folder);
  const program = join(dir, "logged");
  writeFileSync(program, LOGGED_PROGRAM, { mode: 0o755 });
  const names = new Set(path.split(":").flatMap((each) => (existsSync(each) ? readdirSync(each) : [])));
  names.delete("curl");
  for (const name of names) symlinkSync(program, join(folder, name));
  symlinkSync(join(dir, "curl"), join(folder, "curl"));
  return folder;
}

/** Runs the whole bootstrap against the fake Cloudflare and a minimal bundle. */
function bootstrap(
  routes: object,
  env: Record<string, string> = {},
  terminal?: string,
  mode = "--interactive",
  /** Writes the arguments of every program down, for the result `programs`. */
  logged = false,
) {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-install-"));
  try {
    writeFileSync(join(dir, "curl"), FAKE_CURL);
    chmodSync(join(dir, "curl"), 0o755);
    writeFileSync(join(dir, "routes.json"), JSON.stringify(routes));
    for (const log of ["calls", "headers", "programs"]) writeFileSync(join(dir, log), "");
    const bundle = join(dir, "bundle");
    mkdirSync(bundle);
    writeFileSync(join(bundle, "version"), "test-version");
    writeFileSync(join(bundle, "assets.json"), "{}");
    writeFileSync(join(bundle, "worker.js"), "export default {};//deploy/passkeys");
    spawnSync("tar", ["-czf", join(dir, "bundle.tar.gz"), "-C", bundle, "."]);
    const path = process.env["PATH"] ?? "";
    const args = [installPath];
    if (terminal !== undefined) {
      // Keep stdin for the piped script. Replace only the terminal device and record echo changes.
      writeFileSync(join(dir, "tty"), terminal);
      writeFileSync(join(dir, "stty"), '#!/bin/sh\necho "$1" >>"$FAKE_DIR/modes"\necho saved\n', {
        mode: 0o755,
      });
      args.splice(0, 1, "-s", "--", mode);
      writeFileSync(join(dir, "modes"), "");
    }
    // The shell by its own path, because a logged one would go on with the real programs.
    const run = spawnSync("/bin/sh", args, {
      input:
        terminal === undefined
          ? undefined
          : readFileSync(installPath, "utf8").replaceAll("/dev/tty", '"$FAKE_DIR/tty"'),
      encoding: "utf8",
      env: {
        ...(logged ? { PATH: loggedPrograms(dir, path), REAL_PATH: path } : { PATH: `${dir}:${path}` }),
        FAKE_DIR: dir,
        // Nothing listens there, so a real curl reaches nobody.
        HTTPS_PROXY: "http://127.0.0.1:9",
        CLOUDFLARE_API_TOKEN: "token",
        KITSHN_HOST: HOST,
        KITSHN_OWNER_EMAILS: "owner@example.com",
        KITSHN_BUNDLE: join(dir, "bundle.tar.gz"),
        ...env,
      },
    });
    const calls = readFileSync(join(dir, "calls"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Call);
    const upload = calls.find(
      ({ method, path }) => method === "PUT" && path === "/accounts/acc/workers/scripts/kitshn",
    );
    const metadata = JSON.parse(upload?.body ?? "{}") as { bindings?: Binding[]; migrations?: unknown };
    const plain = new Map(
      (metadata.bindings ?? [])
        .filter(({ type }) => type === "plain_text")
        .map(({ name, text }) => [name, text]),
    );
    // Code, variables and secrets become one version of the Worker.
    expect(calls.filter(({ method, path }) => method !== "GET" && path.endsWith("/secrets"))).toEqual([]);
    const secrets = (metadata.bindings ?? []).filter(({ type }) => type === "secret_text");
    const bodies = (method: string, path: string) =>
      calls
        .filter((call) => call.method === method && call.path === path)
        .map(({ body }) => JSON.parse(body) as unknown);
    const [headers = "", programs = ""] = ["headers", "programs"].map((log) =>
      readFileSync(join(dir, log), "utf8"),
    );
    const modes = terminal === undefined ? "" : readFileSync(join(dir, "modes"), "utf8");
    return { run, calls, metadata, plain, secrets, bodies, modes, headers, programs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const DEAD_V2_BINDINGS = [
  "KITSHN_HELP_PAGES",
  "OWNER_DEVICES",
  "KITSHN_LOGIN_PAGES",
  "KITSHN_IMPORT_AT",
  "ACCESS_FRESH_AUD",
];

describe("guided setup (K-1201)", { timeout: 30_000 }, () => {
  const guidedHost = "kitshn.example.com";
  const answers = "Example.com\nme+site@example.com\nsynthetic-token\n";
  const owners = "First@example.com, Me+Site@example.com";
  const policy = {
    name: "kitshn fresh passkey",
    id: "fresh",
    mfa_config: freshMfa,
    decision: "allow",
    include: [{ email: { email: "me+site@example.com" } }],
    require: [],
    exclude: [],
  };
  const apps = "GET /accounts/acc/access/apps";
  const policies = "GET /accounts/acc/access/policies";
  const second = "?per_page=50&page=2";
  const firstPage = { ...ok([]), result_info: { total_pages: 2 } };
  const rerun = {
    ...migratedRoutes,
    "GET /accounts/acc/workers/scripts/kitshn/settings": ok({
      bindings: [
        { type: "durable_object_namespace", class_name: "Kitshn" },
        { name: "KITSHN_HOST", text: HOST.toUpperCase() },
        checkKey,
        { name: "OWNER_EMAILS", text: owners },
      ],
    }),
    ...latestVersion([]),
    [apps]: { ...ok([]), result_info: { total_count: 51, per_page: 0 } },
    [apps + second]: migratedRoutes[apps],
    [policies]: firstPage,
    [policies + second]: ok([
      ...["kitshn circle Owner", "kitshn fresh passkey"].map((name) => ({
        ...policy,
        name,
        id: policyId(name),
        include: [...policy.include, { email: { email: "first@example.com" } }],
      })),
      ...["kitshn machines", "kitshn public paths"].map((name) => ({ name, id: policyId(name) })),
    ]),
  };
  const scripts = "GET /accounts/acc/workers/scripts";
  const settings = `${scripts}/kitshn/settings` as const;
  const worker = { id: "kitshn", tag: "original", etag: "one", migration_tag: "v1" };
  it.each([
    ["created", [], [worker]],
    ["deleted", [worker], []],
    ["replaced", [worker], [{ ...worker, tag: "replacement" }]],
    ["redeployed", [worker], [{ ...worker, etag: "two" }]],
    ["migrated", [worker], [{ ...worker, migration_tag: "v2" }]],
  ] as const)(
    "Worker preflight stops before writes when the script is %s during confirmation",
    (_, before, after) => {
      const { run, calls } = bootstrap(
        { ...(before.length ? rerun : freshRoutes), [scripts]: { ...ok(before), onRefresh: ok(after) } },
        {},
        answers + "y\n",
      );
      expect(run.stderr).toContain("Continue with this account?");
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("Worker kitshn changed");
      expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
    },
  );
  it("Worker preflight refuses changed settings even when the script is unchanged", () => {
    const { run, calls } = bootstrap(
      {
        ...rerun,
        [settings]: {
          ...rerun[settings],
          onRefresh: ok({
            bindings: [
              { type: "durable_object_namespace", class_name: "Kitshn" },
              { name: "OWNER_EMAILS", text: "private-owner@example.com" },
              { name: "KITSHN_HOST", text: HOST.toUpperCase() },
              checkKey,
            ],
          }),
        },
      },
      {},
      answers + "y\n",
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Worker kitshn changed");
    expect(run.stderr + run.stdout).not.toContain("private-owner");
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });
  it("Worker preflight checks again after staging assets before the upload", () => {
    const { run, calls } = bootstrap({
      ...migratedRoutes,
      [scripts]: { ...ok([worker]), afterAssets: ok([{ ...worker, tag: "new" }]) },
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Worker kitshn changed");
    expect(calls.some((c) => c.path.endsWith("/assets-upload-session"))).toBe(true);
    expect(calls.filter((c) => c.method === "PUT" && c.path.includes("/workers/scripts/"))).toEqual([]);
  });
  it("Worker preflight ignores unrelated Workers and binding order", () => {
    const saved = rerun[settings].result as { bindings: unknown[] };
    const { run, plain } = bootstrap(
      {
        ...rerun,
        [scripts]: { ...ok([worker]), onRefresh: ok([{ id: "other" }, worker]) },
        [settings]: { ...ok(saved), onRefresh: ok({ bindings: saved.bindings.toReversed() }) },
      },
      {},
      answers + "y\n",
    );
    expect(run.status, run.stderr).toBe(0);
    expect(plain.get("KITSHN_HOST")).toBe(HOST);
  });
  const people = { ...policy, name: "kitshn admin people", id: policyId("kitshn admin people") };
  const machines = { name: "kitshn machines", id: policyId("kitshn machines"), decision: "non_identity" };
  const admin = existingApp(HOST, "kitshn admin", [people.name, machines.name]);
  it.each([
    { policies: [people], app: existingApp(HOST, "kitshn admin", [machines.name]) },
    { policies: [people], app: { ...admin, policies: [] } },
    { policies: [{ ...people, include: [{ email: { email: "first@example.com" } }] }], app: admin },
    { policies: [{ ...people, exclude: people.include }], app: admin },
    { policies: [{ ...people, decision: "deny" }], app: admin },
  ])(
    "admin admission requires an attached policy allowing the entered owner %#",
    ({ policies: list, app }) => {
      const { run, calls } = bootstrap(
        {
          ...rerun,
          [apps + second]: ok([app]),
          [policies + second]: ok([...list, machines]),
        },
        {},
        answers + "n\n",
      );
      expect(run.stderr).toContain("Cannot verify owner sign-in to kitshn admin");
      expect(run.stderr).not.toContain("jq: error");
      expect(run.stderr).not.toContain("Continue with this account?");
      expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
    },
  );
  it("checks graph-managed admin admission again after confirmation", () => {
    const { run, calls } = bootstrap(
      {
        ...rerun,
        [apps + second]: { ...ok([admin]), onRefresh: ok([{ ...admin, policies: [] }]) },
        [policies + second]: ok([people, machines]),
      },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("Continue with this account?");
    expect(run.stderr).toContain("kitshn admin");
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });
  it.each([true, false])(
    "keeps graph-managed passkey participants only on the existing application (%s)",
    (attached) => {
      const fresh = {
        ...policy,
        id: attached ? policyId(policy.name) : "unattached",
        include: [
          ...policy.include,
          // The other original owner was removed from the graph.
          { email: { email: "participant@example.com" } },
        ],
      };
      const { run } = bootstrap(
        {
          ...rerun,
          [apps + second]: ok([admin, passkeyApp]),
          [policies + second]: ok([fresh, people, machines]),
        },
        {},
        answers + "n\n",
      );
      expect(run.stderr).toContain(attached ? "setup cancelled" : "different owner rules");
    },
  );
  const passkeyApp = existingApp(HOST + "/op/passkey", "kitshn passkey", [policy.name]);
  const attached = { ...policy, id: policyId(policy.name) };
  it.each([
    { policies: [] },
    { policies: [...passkeyApp.policies, { id: "email-only" }] },
    { policies: [{ id: "email-only" }] },
    { session_duration: "24h" },
    { name: "kitshn other" },
  ])("passkey preflight rejects an unsafe application %#", (change) => {
    const { run, calls } = bootstrap(
      { ...rerun, [apps + second]: ok([{ ...passkeyApp, ...change }]) },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("passkey");
    expect(run.stderr).not.toContain("Continue with this account?");
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });
  it.each([
    undefined,
    { ...freshMfa, allowed_authenticators: [] },
    { ...freshMfa, allowed_authenticators: ["security_key", "totp"] },
    { ...freshMfa, session_duration: "24h" },
  ])("passkey preflight rejects missing or weak MFA %#", (mfa_config) => {
    const { run, calls } = bootstrap(
      { ...rerun, [policies + second]: ok([{ ...attached, mfa_config }]) },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("passkey");
    expect(run.stderr).not.toContain("Continue with this account?");
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });
  it("passkey preflight covers the previous host during an unattended move", () => {
    const old = "old.example.com";
    const { run, calls } = bootstrap(
      {
        ...migratedRoutes,
        [apps]: ok([passkeyApp, existingApp(old + "/op/passkey", "kitshn passkey", ["kitshn circle Owner"])]),
      },
      { KITSHN_OLD_HOST: old },
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Check kitshn passkey");
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });
  it("passkey preflight rechecks attachment after confirmation", () => {
    const { run, calls } = bootstrap(
      {
        ...rerun,
        [apps + second]: { ...ok([passkeyApp]), onRefresh: ok([{ ...passkeyApp, policies: [] }]) },
      },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("Continue with this account?");
    expect(run.stderr).toContain("passkey");
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });
  it("refuses an original owner missing from the current passkey policy", () => {
    const fresh = {
      ...policy,
      id: policyId(policy.name),
      include: [{ email: { email: "first@example.com" } }],
    };
    const { run } = bootstrap({ ...rerun, [policies + second]: ok([fresh]) }, {}, answers + "n\n");
    expect(run.stderr).toContain("different owner rules");
  });
  it("confirms the saved host and owners and reuses later pages", () => {
    const { run, plain, calls } = bootstrap(rerun, {}, answers + "y\n");
    expect(run.status, run.stderr).toBe(0);
    expect(plain.get("KITSHN_HOST")).toBe(HOST);
    expect(plain.get("OWNER_EMAILS")).toBe(owners);
    for (const resource of [apps, policies]) {
      expect(calls.filter((c) => "GET " + c.path === resource).map((c) => c.method)).toEqual([
        "GET",
        "GET",
        "GET",
        "GET",
      ]);
    }
  });
  it.each(["no", "wrong owner"])("leaves the saved map untouched on %s", (reason) => {
    const { run, calls } = bootstrap(
      rerun,
      {},
      reason === "no" ? answers + "n\n" : answers.replace("me+site", "site") + "y\n",
    );
    expect(run.status).not.toBe(0);
    if (reason === "no") {
      expect(run.stdout).toContain(owners);
      expect(run.stdout).toContain("https://" + HOST);
      expect(run.stderr).toContain("setup cancelled");
    } else {
      expect(run.stderr).toContain("owner email");
      expect(run.stdout).not.toContain(owners);
      expect(run.stderr).not.toContain("Continue with this account?");
    }
    expect(calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/telemetry/query"))).toEqual([]);
  });
  it.each([
    { decision: "bypass" },
    { require: [{ everyone: {} }] },
    { exclude: policy.include },
    { include: [{ everyone: {} }] },
    { include: [{ ...policy.include[0], everyone: {} }] },
    { include: [] },
  ])("refuses changed rules on the last policy page %#", (change) => {
    const { run } = bootstrap(
      { ...freshRoutes, [policies]: firstPage, [policies + second]: ok([{ ...policy, ...change }]) },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("different owner rules");
    expect(run.stderr).not.toContain("Continue with this account?");
  });
  it.each([
    [apps, existingApp("*.example.com", "Other", []), "another Access application"],
    [policies, { ...policy, name: "kitshn circle Owner", decision: "deny" }, "different owner rules"],
  ] as const)("rechecks %s after confirmation before writing", (route, conflict, reason) => {
    const { run, calls } = bootstrap(
      { ...freshRoutes, [route]: firstPage, [route + second]: { ...ok([]), onRefresh: ok([conflict]) } },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("Continue with this account?");
    expect(run.stderr).toContain(reason);
    expect(calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/telemetry/query"))).toEqual([]);
  });
  it("refuses a conflicting app on the last page", () => {
    const { run } = bootstrap(
      { ...rerun, [apps + second]: ok([existingApp(HOST, "Other", [])]) },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("another Access application");
    expect(run.stderr).not.toContain("Continue with this account?");
  });
  it.each([true, false])("checks wildcard DNS with exact name present = %s", (exact) => {
    const { run } = bootstrap(
      {
        ...freshRoutes,
        "GET /zones/zone/dns_records?name=*.example.com&per_page=50&page=1": ok([{ type: "A" }]),
        ["GET /zones/zone/dns_records?name=" + guidedHost + "&per_page=50&page=1"]: ok(
          exact ? [{ type: "TXT" }] : [],
        ),
      },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain((exact ? "pages.example.com" : guidedHost) + " already has a DNS record");
    expect(run.stderr).not.toContain("Continue with this account?");
  });
  it.each(["A", "AAAA", "CNAME"])("checks the closest wildcard for a nested custom host (%s)", (type) => {
    const { run } = bootstrap(
      {
        ...rerun,
        "GET /accounts/acc/workers/scripts/kitshn/settings": ok({
          bindings: [
            { type: "durable_object_namespace", class_name: "Kitshn" },
            { name: "KITSHN_HOST", text: "map.home.example.com" },
            checkKey,
            { name: "OWNER_EMAILS", text: owners },
          ],
        }),
        "GET /zones/zone/dns_records?name=*.home.example.com&per_page=50&page=1": ok([{ type }]),
      },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("map.home.example.com already has a DNS record");
    expect(run.stderr).not.toContain("Continue with this account?");
  });
  const accountHost = "kitshn.studio.workers.dev";
  const subdomain = "GET /accounts/acc/workers/subdomain";
  const freeRoutes = { ...freshRoutes, [subdomain]: ok({ subdomain: "studio" }) };
  const freeInput = "\nme+site@example.com\nsynthetic-token\ny\n";

  it("installs a workers.dev map with separate Access audiences and no DNS zone", () => {
    const { run, plain, calls, bodies } = bootstrap(freeRoutes, {}, freeInput);
    expect(run.status, run.stderr).toBe(0);
    expect(plain.get("KITSHN_HOST")).toBe(accountHost);
    expect(plain.get("KITSHN_ZONE")).toBe("");
    expect(plain.get("CLOUDFLARE_ZONE_ID")).toBe("");
    expect(plain.get("ACCESS_ADMIN_AUD")).toBe(aud(accountHost));
    expect(plain.get("ACCESS_PASSKEY_AUD")).toBe(aud(accountHost + "/op/passkey"));
    expect(calls.some((c) => c.path.startsWith("/zones") || c.path.endsWith("/workers/domains"))).toBe(false);
    expect(bodies("POST", "/accounts/acc/workers/scripts/kitshn/subdomain")).toEqual([
      { enabled: true, previews_enabled: false },
    ]);
    expect(bodies("PUT", "/accounts/acc/workers/scripts/kitshn/schedules")).toEqual([
      [{ cron: "5 0 * * *" }],
    ]);
    expect(
      bodies("POST", "/accounts/acc/access/apps").every(
        (app) => (app as { domain: string }).domain.split("/")[0] === accountHost,
      ),
    ).toBe(true);
    expect(run.stdout).toContain("https://" + accountHost);
    expect(run.stdout).not.toContain("/install/#deploy");
    expect(run.stdout + run.stderr).not.toContain("synthetic-token");
  });

  it.each([
    { [subdomain]: ok({}) },
    { [subdomain]: ok({ subdomain: "wrong.host" }) },
    { [subdomain]: { ...ok({ subdomain: "studio" }), onRefresh: ok({ subdomain: "changed" }) } },
    { [apps]: ok([existingApp(accountHost + "/op", "Other", [])]) },
  ])("refuses an unavailable, changed or conflicting workers.dev map before writes %#", (routes) => {
    const { run, calls } = bootstrap({ ...freeRoutes, ...routes }, {}, freeInput);
    expect(run.status).not.toBe(0);
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });

  it("points an existing map back to its own domain before looking up workers.dev", () => {
    const { run, calls } = bootstrap(rerun, {}, freeInput);
    expect(run.stderr).toContain("already uses " + HOST);
    expect(calls.some((c) => c.path.endsWith("/workers/subdomain"))).toBe(false);
  });

  const schedules = "GET /accounts/acc/workers/scripts/kitshn/schedules";
  const written = (bodies: ReturnType<typeof bootstrap>["bodies"]) =>
    bodies("PUT", "/accounts/acc/workers/scripts/kitshn/schedules");
  it("keeps other timed triggers of the Worker, and its own one", () => {
    const install = (...crons: string[]) =>
      bootstrap(
        { ...freeRoutes, [schedules]: ok({ schedules: crons.map((cron) => ({ cron, created_on: "x" })) }) },
        {},
        freeInput,
      );
    expect(written(install("0 6 * * *").bodies)).toEqual([[{ cron: "0 6 * * *" }, { cron: "5 0 * * *" }]]);
    expect(written(install("5 0 * * *").bodies)).toEqual([]);
  });

  const strange = [
    { success: false, errors: [{ code: 10072, message: "too many" }] },
    ok([]),
    ok({ schedules: null }),
    ok({ schedules: "none" }),
    ok({ schedules: [{ created_on: "x" }] }),
    ok({ schedules: ["5 0 * * *"] }),
    ok({ id: "made" }),
    ok(null),
  ];
  it("installs also when the daily wake-up cannot be set, and says so", () => {
    const [refused, list] = strange;
    for (const routes of [
      { [schedules]: refused },
      { [schedules]: list },
      { "PUT /accounts/acc/workers/scripts/kitshn/schedules": refused },
    ]) {
      const { run } = bootstrap({ ...freeRoutes, ...routes }, {}, freeInput);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("kitshn may sleep on after a day at the free-plan limit");
    }
  });

  it.each(["sh", "bash"])(
    "writes no trigger after an answer that it cannot read, and goes on (%s)",
    (shell) => {
      const script = readFileSync(join(import.meta.dirname, "../../public/install"), "utf8");
      const part = /^daily_wake\(\) \{\n[\s\S]*?^\}\n/m.exec(script)![0];
      const wake = (answer: unknown) =>
        spawnSync(
          shell,
          [
            "-c",
            `set -eu; WORK=$1; try() { printf '%s' "$ANSWER" >"$WORK/out"; [ "$(jq -r .success "$WORK/out")" = true ]; }
api() { printf 'PUT %s\\n' "$3" >"$WORK/put"; }; kept() { echo kept; }; changed() { echo changed; }
rm -f "$WORK/put"; ${part}
daily_wake /x || echo note; echo end; cat "$WORK/put" 2>/dev/null || true`,
            shell,
            mkdtempSync(join(tmpdir(), "wake-")),
          ],
          { encoding: "utf8", env: { PATH: process.env["PATH"], ANSWER: JSON.stringify(answer) } },
        ).stdout;
      for (const answer of [...strange, "<html>"])
        expect(wake(answer), JSON.stringify(answer)).toBe("note\nend\n");
      expect(wake(ok({ schedules: [] }))).toBe('changed\nend\nPUT [{"cron":"5 0 * * *"}]\n');
      expect(wake(ok({ schedules: [{ cron: "5 0 * * *" }] }))).toBe("kept\nend\n");
    },
  );

  it("names the Workers permission if the subdomain recheck is refused", () => {
    const { run } = bootstrap(
      {
        ...freeRoutes,
        [subdomain]: {
          ...ok({ subdomain: "studio" }),
          onRefresh: { success: false, httpStatus: 403, errors: [] },
        },
      },
      {},
      freeInput,
    );
    expect(run.stderr).toContain("Account > Workers Scripts > Edit");
  });

  it.each(["n", "y"])("reviews adding publishing without moving the map (answer %s)", (answer) => {
    const { run, plain, bodies, secrets } = bootstrap(
      {
        ...freeRoutes,
        [scripts]: ok([worker]),
        ...latestVersion(["CLOUDFLARE_API_TOKEN"]),
        [settings]: ok({
          bindings: [
            { type: "durable_object_namespace", class_name: "Kitshn" },
            { name: "KITSHN_HOST", text: accountHost },
            checkKey,
            { name: "OWNER_EMAILS", text: "me+site@example.com" },
            { name: "CLOUDFLARE_API_TOKEN", type: "secret_text" },
          ],
        }),
      },
      {},
      answers + answer + "\n",
    );
    expect(run.stdout + run.stderr).toContain("replaces the Worker's stored token");
    if (answer === "n") {
      expect(run.status).not.toBe(0);
      expect(secrets).toEqual([]);
      return;
    }
    expect(run.status, run.stderr).toBe(0);
    expect(plain.get("KITSHN_HOST")).toBe(accountHost);
    expect(plain.get("KITSHN_ZONE")).toBe("example.com");
    expect(secrets.filter(({ name }) => name === "CLOUDFLARE_API_TOKEN").map(({ text }) => text)).toEqual([
      "synthetic-token",
    ]);
    expect(
      bodies("PUT", "/accounts/acc/workers/domains").map((x) => (x as { hostname: string }).hostname),
    ).toEqual(["pages.example.com", "files.example.com"]);
  });
  it("uses the reviewed address and owner, hides the token and restores the terminal", () => {
    const { run, plain, modes, secrets } = bootstrap(
      {
        ...freshRoutes,
        "GET /accounts/acc/access/policies": ok([
          {
            name: "kitshn circle Owner",
            id: "owner",
            decision: "allow",
            require: [],
            exclude: [],
            include: [{ email: { email: "Me+site@Example.com" } }],
          },
        ]),
        "GET /accounts/acc/workers/domains": ok([{ hostname: guidedHost, service: "kitshn" }]),
        [`GET /zones/zone/dns_records?name=${guidedHost}&per_page=50&page=1`]: ok([{ type: "AAAA" }]),
      },
      {},
      "Example.com\nMe+Site@Example.com\n  synthetic-token  \ny\n",
    );
    expect(run.status, run.stderr).toBe(0);
    expect(plain.get("KITSHN_HOST")).toBe("kitshn.example.com");
    expect(plain.get("OWNER_EMAILS")).toBe("me+site@example.com");
    expect(secrets.find(({ name }) => name === "CLOUDFLARE_API_TOKEN")?.text).toBe("synthetic-token");
    expect(run.stdout + run.stderr).not.toContain("synthetic-token");
    expect(modes).toBe("-g\n-echo\nsaved\n");
    expect(run.stdout).toContain("https://kitshn.com/install/#deploy");
  });
  it.each([
    "https://example.com\n",
    "example.com\nwrong\n",
    "example.com\n\n",
    answers + "\n",
    answers + "no\n",
    answers,
  ])("makes no changes on invalid input or cancellation %#", (input) => {
    const { run, calls } = bootstrap(freshRoutes, {}, input);
    expect(run.status).not.toBe(0);
    expect(
      calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/telemetry/query")),
    ).toEqual([]);
  });
  it("restores echo when input ends during token entry", () => {
    const { modes, run, calls } = bootstrap(freshRoutes, {}, "example.com\nme@example.com\n");
    expect(run.status).not.toBe(0);
    expect(modes).toBe("-g\n-echo\nsaved\n");
    expect(calls).toEqual([]);
  });
  it("stops before writes for a conflicting host", () => {
    const { run, calls } = bootstrap(
      {
        ...freshRoutes,
        "GET /accounts/acc/workers/domains": ok([{ hostname: "files.example.com", service: "other" }]),
      },
      {},
      answers + "y\n",
    );
    expect(run.stderr).toContain("files.example.com already serves another Worker");
    expect(calls.some(({ method, path }) => method !== "GET" && !path.endsWith("/telemetry/query"))).toBe(
      false,
    );
  });
  it.each([
    [
      "DNS record",
      "GET /zones/zone/dns_records?name=pages.example.com&per_page=50&page=1",
      [{ type: "CNAME" }],
    ],
    [
      "Workers Route",
      "GET /zones/zone/workers/routes",
      [{ pattern: "https://files.example.com/assets/*", script: "legacy" }],
    ],
    [
      "another Access application",
      "GET /accounts/acc/access/apps",
      [existingApp("*.example.com", "Other", [])],
    ],
    [
      "another Access application",
      "GET /accounts/acc/access/apps",
      [existingApp(`${guidedHost}/join`, "kitshnOther", [])],
    ],
    [
      "different owner rules",
      "GET /accounts/acc/access/policies",
      [{ name: "kitshn fresh passkey", include: [{ email: { email: "other@example.com" } }] }],
    ],
  ] as const)("checks %s before confirmation or writes", (reason, route, results) => {
    const { run, calls } = bootstrap({ ...freshRoutes, [route]: ok(results) }, {}, answers + "y\n");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(reason);
    expect(run.stderr).not.toContain("Continue with this account?");
    expect(
      calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/telemetry/query")),
    ).toEqual([]);
  });
  it.each(["GET /accounts/acc/access/identity_providers", "PUT /accounts/acc/access/organizations"])(
    "names the Access permission for %s after preflight",
    (route) => {
      const { run } = bootstrap(
        { ...freshRoutes, [route]: { success: false, httpStatus: 403, errors: [{ message: "denied" }] } },
        {},
        answers + "y\n",
      );
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        'The token needs "Account > Access: Organizations, Identity Providers, and Groups > Edit"',
      );
    },
  );
  it("does not offer publishing when only the map is installed", () => {
    const { run } = bootstrap({
      ...freshRoutes,
      "GET /accounts/acc/r2/buckets": { success: false, errors: [{ message: "enable R2" }] },
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("To publish a site, enable R2");
    expect(run.stdout).not.toContain("/install/#deploy");
  });
});

describe("the bootstrap on a new account (K-1201)", () => {
  const { run, calls, metadata, plain, secrets, bodies } = bootstrap(freshRoutes);
  const created = bodies("POST", "/accounts/acc/access/apps") as Array<{
    domain: string;
    session_duration: string;
    path_cookie_attribute?: boolean;
    policies?: Array<{ id: string; precedence: number }>;
  }>;
  const createdOn = (domain: string) => created.find((app) => app.domain === domain);

  it("finishes", () => {
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain(`Installed kitshn test-version at https://${HOST}`);
  });

  it("lets the Owner circle and machine service tokens through the admin application", () => {
    expect(createdOn(HOST)?.policies).toEqual([
      { id: policyId("kitshn circle Owner"), precedence: 1 },
      { id: policyId("kitshn machines"), precedence: 2 },
    ]);
  });

  it("puts the passkey application on /op/passkey, for people only", () => {
    expect(createdOn(`${HOST}/op/passkey`)).toMatchObject({
      session_duration: "10m",
      path_cookie_attribute: true,
      policies: [{ id: policyId("kitshn fresh passkey"), precedence: 1 }],
    });
    expect(plain.get("ACCESS_PASSKEY_AUD")).toBe(aud(`${HOST}/op/passkey`));
  });

  it("puts the device application on /device, for service tokens (K-1601)", () => {
    expect(createdOn(`${HOST}/device`)).toMatchObject({
      session_duration: "24h",
      policies: [{ id: policyId("kitshn machines"), precedence: 1 }],
    });
    expect(plain.get("ACCESS_DEVICE_AUD")).toBe(aud(`${HOST}/device`));
  });

  it("makes the v3 applications and none for dead v2 paths", () => {
    expect(created.map(({ domain }) => domain).sort()).toEqual(
      [
        HOST,
        `${HOST}/install`,
        `${HOST}/join`,
        `${HOST}/deploy`,
        `${HOST}/connect`,
        `${HOST}/agent`,
        `${HOST}/device`,
        `${HOST}/op/passkey`,
        "pages.example.com/login",
        "pages.example.com/login/passkey",
        "files.example.com/login",
        "files.example.com/login/passkey",
      ].sort(),
    );
  });

  it("uploads the Worker with the Durable Object migration, the reconciler on, backups off and no v2 bindings", () => {
    expect(metadata.migrations).toEqual({ new_tag: "v2", new_sqlite_classes: ["Kitshn", "SiteDO"] });
    expect(metadata.bindings).toContainEqual({
      type: "durable_object_namespace",
      name: "SITE_DO",
      class_name: "SiteDO",
    });
    expect(plain.get("KITSHN_V3_RECONCILE")).toBe("1");
    expect(plain.get("KITSHN_V3_BACKUP")).toBe("0");
    expect(plain.has("KITSHN_V3_DAEMON_UPGRADE")).toBe(false);
    expect(metadata.bindings).toContainEqual({ type: "r2_bucket", name: "BUCKET", bucket_name: "kitshn" });
    const names = (metadata.bindings ?? []).map(({ name }) => name);
    expect(DEAD_V2_BINDINGS.filter((name) => names.includes(name))).toEqual([]);
  });

  it("stores a new stores key as a secret and never prints it", () => {
    const stores = secrets.filter(({ name }) => name === "KITSHN_STORES_KEY");
    expect(stores).toHaveLength(1);
    expect(stores[0]?.type).toBe("secret_text");
    expect(stores[0]?.text?.length).toBeGreaterThanOrEqual(32);
    expect(run.stdout + run.stderr).not.toContain(stores[0]?.text);
    expect(calls.some(({ body }) => body.includes("/public/help"))).toBe(false);
  });
});

it("an installer that only binds the Worker version keeps a reused daemon current", async () => {
  const release = releaseFolder();
  const { dir, tarball } = release;
  try {
    const version = "bbbbbbbbbbbb";
    const daemon = "aaaaaaaaaaaa";
    buildRelease(release);
    const files = ["kitshn-linux-x64.gz", "kitshn.mjs"].map((name) => join(dir, name));
    for (const file of files) writeFileSync(file, file);
    stampSums(tarball, files);
    const [sum, cli] = files.map((file) => createHash("sha256").update(file).digest("hex"));
    const made = "00000000-0000-4000-8000-000000000001";
    const routes = {
      ...migratedRoutes,
      "PUT /accounts/acc/workers/scripts/kitshn": ok({ deployment_id: made.replaceAll("-", "") }),
      [`GET https://${HOST}/deploy/check`]: {
        worker: made,
        kernel: made,
        map: true,
        files: true,
        alarm: true,
        connected: 0,
        reached: 0,
        reads: 21,
        pages: [],
      },
    };
    const { run, plain } = bootstrap(routes, {
      KITSHN_BUNDLE: tarball,
      CAPTURE_WORKER: join(dir, "uploaded.js"),
    });
    expect(run.status, run.stderr).toBe(0);
    expect(plain.get("KITSHN_VERSION")).toBe(version);
    expect(plain.has("KITSHN_DAEMON_VERSION")).toBe(false);

    // Exercise the uploaded module, including the first wake of a hibernated machine socket.
    const entry = `
      import worker, {ProductionKitshnV3} from "./uploaded.js";
      export { Kitshn } from "./uploaded.js";
      export default { fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname !== "/wake") return worker.fetch(request,env);
        const jobs=[];
        const socket = {
          readyState: WebSocket.OPEN,
          deserializeAttachment: () => ({ phase: "v3", placeId: "machine", version: url.searchParams.get("version") }),
          serializeAttachment() {},
          send: message => jobs.push(JSON.parse(message).command),
        };
        const ctx = {getWebSockets: () => [socket],storage:{sql:{exec:()=>({toArray:()=>[]})}}};
        const prototype = ProductionKitshnV3.prototype;
        prototype.bridge.call({env,ctx,createConnect:prototype.createConnect,events:()=>null});
        return Response.json(jobs);
      }};
    `;
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: "kitshn",
            modules: [
              { type: "ESModule", path: "entry.js", contents: entry },
              {
                type: "ESModule",
                path: "uploaded.js",
                contents: readFileSync(join(dir, "uploaded.js"), "utf8"),
              },
            ],
            compatibilityDate: "2026-10-20",
            compatibilityFlags: ["nodejs_compat"],
            durableObjects: { KITSHN: { className: "Kitshn", useSQLite: true } },
            bindings: Object.fromEntries([...plain].map(([name, value]) => [name, value ?? ""])),
          },
        ],
      }),
    );
    try {
      const get = (path: string) => mf.dispatchFetch("https://" + HOST + path);
      expect(await (await get("/deploy/version")).text()).toBe(version + "\n");
      expect(await (await get("/join/version")).text()).toBe(daemon + "\n");
      // The one line stays for whoever reads the whole answer as the version, such as an older CLI.
      expect(await (await get("/deploy/version?sums")).text()).toBe(`${version}\n${cli}  kitshn.mjs\n`);
      expect(await (await get("/join/version?sums")).text()).toBe(`${daemon}\n${sum}  kitshn-linux-x64.gz\n`);
      expect(await (await get("/wake?version=" + daemon)).json()).toEqual([]);
      expect(await (await get("/wake?version=111111111111")).json()).toEqual([
        { kind: "update", version: daemon, sums: { "kitshn-linux-x64.gz": sum } },
      ]);
    } finally {
      await mf.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

/**
 * Debian 12 and Ubuntu 22.04 bring jq 1.6, and Ubuntu 24.04 brings 1.7. Both take less syntax than a newer one, and an
 * error in one program stops the installer after its first changes. `KITSHN_OLDEST_JQ` is a folder with jq 1.6. It
 * starts slowly, so only whole runs of the installer use it.
 */
describe("the arguments of the programs that the installer starts", { timeout: 120_000 }, () => {
  // Each stands for one secret, so a failure says which one it is.
  const given = {
    CLOUDFLARE_API_TOKEN: "secret-cloudflare-token-0001",
    KITSHN_STORES_KEY: "secret-stores-key-of-32-characters-0003",
  };
  const upload = "secret-upload-jwt-0004";
  const withUpload = <R extends object>(routes: R) => ({
    ...routes,
    "POST /accounts/acc/workers/scripts/kitshn/assets-upload-session": ok({ jwt: upload, buckets: [] }),
  });
  const run = (routes: object, env: Record<string, string>) =>
    bootstrap(withUpload(routes), { ...given, ...env }, undefined, undefined, true);

  it("hold no secret on a new account, and the secrets arrive where they belong", () => {
    const { run: result, programs, headers, metadata, secrets, plain } = run(freshRoutes, {});
    expect(result.status, result.stderr).toBe(0);
    const made = plain.get("KITSHN_CHECK_KEY")!;
    expect(made).toHaveLength(44);
    for (const secret of [...Object.values(given), upload, made]) expect(programs).not.toContain(secret);
    // The log sees every program: those of the script, and curl.
    for (const name of ["jq", "tar", "mktemp", "base64", "curl"])
      expect(programs).toMatch(new RegExp(`^${name} `, "m"));
    expect(headers).toContain(`header = "Authorization: Bearer ${given.CLOUDFLARE_API_TOKEN}"`);
    expect(metadata).toMatchObject({ assets: { jwt: upload } });
    expect(new Map(secrets.map(({ name, text }) => [name, text])).get("KITSHN_STORES_KEY")).toBe(
      given.KITSHN_STORES_KEY,
    );
  });

  it("hold no secret of a new GitHub login", () => {
    const secret = "secret-github-client-0002";
    // The fake account never lists the new login, so the script stops right after it.
    const { programs, bodies } = run(freshRoutes, {
      KITSHN_GITHUB_CLIENT_ID: "client",
      KITSHN_GITHUB_CLIENT_SECRET: secret,
    });
    expect(bodies("POST", "/accounts/acc/access/identity_providers")).toContainEqual(
      expect.objectContaining({ config: { client_id: "client", client_secret: secret } }),
    );
    expect(programs).not.toContain(secret);
  });

  it("hold no secret in an update, which also asks the version that runs", () => {
    const version = "11111111-2222-3333-4444-555555555555";
    const routes = {
      ...migratedRoutes,
      "GET /accounts/acc/workers/scripts/kitshn/deployments": ok({
        deployments: [{ versions: [{ version_id: version, percentage: 100 }] }],
      }),
      [`GET https://${HOST}/deploy/check`]: {
        worker: version,
        kernel: version,
        map: true,
        files: true,
        alarm: true,
        connected: 0,
        reached: 0,
        reads: 21,
        pages: [],
      },
    };
    const {
      run: result,
      programs,
      headers,
      plain,
    } = run(routes, {
      KITSHN_SET_TOKEN: "1",
      KITSHN_SET_STORES_KEY: "1",
    });
    expect(result.status, result.stderr).toBe(0);
    for (const secret of [...Object.values(given), upload, checkKey.text])
      expect(programs).not.toContain(secret);
    expect(headers).toContain(`header = "x-kitshn-check-key: ${checkKey.text}"`);
    expect(plain.get("KITSHN_CHECK_KEY")).toBe(checkKey.text);
  });
});

describe("a team whose own App Launcher takes every login method", { timeout: 30_000 }, () => {
  const IDPS = "GET /accounts/acc/access/identity_providers";
  const launcher = {
    id: "l",
    name: "App Launcher",
    type: "app_launcher",
    domain: "team.cloudflareaccess.com",
  };
  const more = { ...existingApp("wiki.example.com", "Team\u001b wiki", []), allowed_idps: [] };
  const listed = { ...existingApp("crm.example.com", "CRM", []), allowed_idps: ["cf"] };
  const routes = { ...freshRoutes, "GET /accounts/acc/access/apps": ok([launcher, more, listed]) };
  const cloudflares = { id: "cf", name: "", type: "cloudflare" };

  it("reads the one thing to press, and which applications it is about, before anything changes", () => {
    const { run, calls } = bootstrap({ ...routes, [IDPS]: ok([cloudflares]) }, {});
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('so it would count there too: "App Launcher", "Team wiki".\n');
    expect(run.stderr).toContain("Identity providers, Add new identity provider, One-time PIN.\n");
    expect(run.stderr).not.toContain("CRM");
    expect(calls.every((c) => c.method === "GET" || c.path.endsWith("/telemetry/query"))).toBe(true);
  });
  it("goes on once the owner added it", () => {
    const pin = { id: "pin", name: "", type: "onetimepin" };
    const { run, bodies } = bootstrap({ ...routes, [IDPS]: ok([cloudflares, pin]) }, {});
    expect(run.status, run.stderr).toBe(0);
    expect(bodies("POST", "/accounts/acc/access/identity_providers")).toEqual([]);
  });
  it("has to choose the methods itself before the GitHub login comes", () => {
    const github = { KITSHN_GITHUB_CLIENT_ID: "client", KITSHN_GITHUB_CLIENT_SECRET: "secret-github-0003" };
    const { run, bodies } = bootstrap(routes, github);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('"App Launcher", "Team wiki". Choose the methods of each one in Cloudflare');
    expect(bodies("POST", "/accounts/acc/access/identity_providers")).toEqual([]);
  });
});

describe("where the owner registers the first passkey", { timeout: 30_000 }, () => {
  const end = (routes: object, answer: object) => {
    const { run, bodies } = bootstrap({ ...routes, [`POST https://${HOST}/deploy/passkeys`]: answer }, {});
    // The Worker keeps the App Launcher, and the installer never touches it.
    const made = ["apps", "policies"].flatMap((kind) => bodies("POST", `/accounts/acc/access/${kind}`));
    expect(JSON.stringify(made)).not.toMatch(/app_launcher|passkey enrollment/);
    return run;
  };
  it("says it once the App Launcher is open", () => {
    const { status, stdout, stderr } = end(freshRoutes, { launcher: "opens", error: null });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain("https://team.cloudflareaccess.com/AddMfaDevice");
    expect(stdout).toContain("If that page asks you to contact your administrator, wait a few minutes");
  });
  it("says the one step that is left at an App Launcher of somebody else", () => {
    const { status, stdout, stderr } = end(freshRoutes, { launcher: "foreign", error: null });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain("kitshn does not change it");
    expect(stdout).toContain("People whom no policy of your App Launcher allows cannot register a passkey");
    expect(stdout).toContain('add the policy "kitshn passkey enrollment"');
  });
  it("says an error also where the App Launcher is open", () => {
    const answer = { launcher: "opens", error: "403: no", refused: true };
    const { status, stdout, stderr } = end(migratedRoutes, answer);
    expect(status, stderr).toBe(0);
    expect(stdout).toContain("AddMfaDevice");
    expect(stderr).toContain("somebody with a new share may not be able to");
    expect(stderr).toContain("Cloudflare said: 403: no");
  });
  it("says what Cloudflare refused, and only a new kitshn ends as failed", () => {
    const answer = { launcher: null, error: "403: no", refused: true };
    for (const [routes, code] of [
      [freshRoutes, 5],
      [migratedRoutes, 0],
    ] as const) {
      const { status, stdout, stderr } = end(routes, answer);
      expect(status, stderr).toBe(code);
      expect(stdout).not.toContain("AddMfaDevice");
      expect(stderr).toContain(
        "People whom no policy of an App Launcher of your team allows cannot register",
      );
      expect(stderr).toContain("Cloudflare said: 403: no");
    }
  });
});

describe("the oldest jq that the installer supports", () => {
  const oldest = process.env["KITSHN_OLDEST_JQ"];
  afterEach(() => vi.unstubAllEnvs());
  // CI has to name it.
  it.skipIf(!oldest && !process.env["CI"]).each([
    ["a new account", freshRoutes, [HOST, "pages.example.com", "files.example.com"]],
    ["an installed kitshn", migratedRoutes, []],
    // An earlier run made the Access applications and the bucket, and stopped before the Worker.
    [
      "an account where a run stopped",
      {
        ...migratedRoutes,
        "GET /accounts/acc/workers/domains": freshRoutes["GET /accounts/acc/workers/domains"],
        "GET /accounts/acc/workers/scripts": freshRoutes["GET /accounts/acc/workers/scripts"],
        "GET /accounts/acc/workers/scripts/kitshn/settings":
          freshRoutes["GET /accounts/acc/workers/scripts/kitshn/settings"],
      },
      [HOST, "pages.example.com", "files.example.com"],
    ],
  ])(
    "finishes on %s",
    (_, routes, addresses) => {
      vi.stubEnv("PATH", `${oldest}:${process.env["PATH"]}`);
      expect(spawnSync("jq", ["--version"], { encoding: "utf8" }).stdout).toBe("jq-1.6\n");
      const { run, metadata, bodies } = bootstrap(routes);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).not.toContain("jq: error");
      expect(
        bodies("PUT", "/accounts/acc/workers/domains").map((x) => (x as { hostname: string }).hostname),
      ).toEqual(addresses);
      expect(metadata.bindings).toContainEqual({ type: "plain_text", name: "KITSHN_HOST", text: HOST });
    },
    60_000,
  );
});

describe("a second bootstrap run on a migrated account (K-1205)", () => {
  const { run, calls, metadata, plain, secrets, bodies } = bootstrap(migratedRoutes, {
    KITSHN_V3_RECONCILE: "0",
  });

  it("finishes", () => {
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('changed: gave "kitshn admin" the policy "kitshn machines"');
  });

  it("makes no application and leaves the v2 passkey application alone", () => {
    expect(bodies("POST", "/accounts/acc/access/apps")).toEqual([]);
    expect(calls.filter(({ path }) => path.endsWith(appId(`${HOST}/api/fresh`)))).toEqual([]);
  });

  it("writes no policy: the Worker owns the people of the passkey policy (K-1723)", () => {
    expect(calls.filter(({ method, path }) => method !== "GET" && path.includes("/access/policies"))).toEqual(
      [],
    );
  });

  it("adds the machines policy to the admin application and keeps its policies and login page", () => {
    expect(bodies("PUT", `/accounts/acc/access/apps/${appId(HOST)}`)).toEqual([
      expect.objectContaining({
        name: "kitshn admin",
        custom_pages: ["page-kitshn chef"],
        allowed_idps: ["pin", "existing-google"],
        auto_redirect_to_identity: false,
        policies: [
          { id: policyId("kitshn circle Owner"), precedence: 1 },
          { id: policyId("kitshn machines"), precedence: 2 },
        ],
      }),
    ]);
  });

  it("keeps the Durable Objects, and sends no plain_text binding that clashes with a secret", () => {
    expect(metadata.migrations).toBeUndefined();
    expect(MIGRATED_SECRETS.filter((name) => plain.has(name))).toEqual([]);
    expect(DEAD_V2_BINDINGS.filter((name) => plain.has(name))).toEqual([]);
    expect(plain.get("ACCESS_DEVICE_AUD")).toBe(aud(`${HOST}/device`));
  });

  it("keeps backups on when the Worker has KITSHN_V3_BACKUP=1 and the run does not set it (K-1815)", () => {
    expect(plain.get("KITSHN_V3_BACKUP")).toBe("1");
  });

  it("updates only the secrets that it must, and never rotates the stores key", () => {
    expect(secrets).toEqual([
      { name: "KITSHN_V3_RECONCILE", text: "0", type: "secret_text" },
      { name: "ACCESS_PASSKEY_AUD", text: aud(`${HOST}/op/passkey`), type: "secret_text" },
    ]);
  });
});

it("changes nothing when somebody still asks to turn combined approvals off", { timeout: 30_000 }, () => {
  const { run, calls } = bootstrap(migratedRoutes, { KITSHN_APPROVALS_OFF: "1" });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("Nobody can turn combined approvals off any more.");
  expect(calls).toEqual([]);
});

describe("a new install with KITSHN_V3_BACKUP=1 (K-1815)", () => {
  const { run, plain, secrets } = bootstrap(freshRoutes, { KITSHN_V3_BACKUP: "1" });

  it("turns backups on and makes no backup key without KITSHN_BACKUP_KEY_NOW=1", () => {
    expect(run.status, run.stderr).toBe(0);
    expect(plain.get("KITSHN_V3_BACKUP")).toBe("1");
    expect(secrets.some(({ name }) => name === "KITSHN_BACKUP_KEY")).toBe(false);
    expect(run.stdout).toContain("backups stay off until you run the bootstrap with KITSHN_BACKUP_KEY_NOW=1");
  });
});

describe("a bootstrap on an account with more than 50 zones", () => {
  const others = Array.from({ length: 50 }, (_, index) => ({
    id: `other-${index}`,
    name: `other${index}.com`,
  }));
  const page = (result: unknown, page: number) => ({ ...ok(result), result_info: { page, total_pages: 2 } });
  const { run, plain } = bootstrap({
    ...freshRoutes,
    "GET /zones": page(others, 1),
    "GET /zones?account.id=acc&per_page=50&page=2": page([{ id: "zone", name: "example.com" }], 2),
  });

  it("finds the zone of the host on a later page", () => {
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("zone example.com");
    expect(plain.get("CLOUDFLARE_ZONE_ID")).toBe("zone");
  });
});

describe("a bootstrap where an Access application fails", () => {
  // A foreign application on /connect makes `app` stop; the run must stop too, not deploy an empty ACCESS_CONNECT_AUD.
  const { run, calls } = bootstrap({
    ...freshRoutes,
    "GET /accounts/acc/access/apps": ok([existingApp(`${HOST}/connect`, "Corp SSO", [])]),
  });

  it("stops before it writes the Worker", () => {
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`the Access application "Corp SSO" already covers ${HOST}/connect`);
    expect(
      calls.filter(({ method, path }) => method !== "GET" && path.includes("/workers/scripts/")),
    ).toEqual([]);
  });
});

describe("the bootstrap input check", () => {
  it.each([
    [{ KITSHN_OWNER_DEVICES: "[]" }, "KITSHN_OWNER_DEVICES"],
    [{ KITSHN_V3_RECONCILE: "yes" }, "KITSHN_V3_RECONCILE to 0 or 1"],
    [{ KITSHN_V3_BACKUP: "true" }, "KITSHN_V3_BACKUP to 0 or 1"],
    [{ KITSHN_STORES_KEY: "short" }, "at least 32 characters"],
    [{ KITSHN_SET_STORES_KEY: "1" }, "Set KITSHN_STORES_KEY too"],
  ])("stops before any change for %o", (env, message) => {
    const { run, calls } = bootstrap(freshRoutes, env);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(message);
    expect(calls).toEqual([]);
  });
});

const joinPath = join(import.meta.dirname, "../../public/join");

/** Joins with the real script. `named`: what kitshn says of the daemon; the release at GitHub holds `file`. */
function joinWith(named: (digest: string) => string | null) {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-join-"));
  try {
    const cpu = process.arch === "arm64" ? "arm64" : "x64";
    const name = `kitshn-${process.platform}-${cpu}.gz`;
    const program = '#!/bin/sh\necho ran "$1"\n';
    writeFileSync(join(dir, "daemon"), program);
    const packed = spawnSync("gzip", ["-nc", join(dir, "daemon")]).stdout;
    writeFileSync(join(dir, "file"), packed);
    const line = named(createHash("sha256").update(packed).digest("hex"));
    writeFileSync(join(dir, "version"), `aaaaaaaaaaaa\n${line === null ? "" : `${line}  ${name}\n`}`);
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/sh
case "$*" in
"-fsSL https://kit.example.com/join/version?sums") cat "${dir}/version" ;;
"-fsSL https://github.com/Yarden-zamir/kitshn/releases/download/edge-aaaaaaaaaaaa/${name} -o "*) cp "${dir}/file" "$4" ;;
*) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const run = spawnSync("sh", [joinPath, "code", "https://kit.example.com/"], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env["PATH"]}`, HOME: dir },
    });
    return { ...run, installed: existsSync(join(dir, ".local/bin/kitshn")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the install and join scripts", () => {
  it("joins with the daemon that kitshn names, and with no other", () => {
    const good = joinWith((digest) => digest);
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toContain("ran join");
    for (const named of ["0".repeat(64), null]) {
      const bad = joinWith(() => named);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain(`but https://kit.example.com names ${named ?? "none for it"}.`);
      expect(bad.stdout).not.toContain("ran");
      expect(bad.installed).toBe(false);
    }
  });

  it("asks for the same token permissions on the setup page and in the script (K-1202)", () => {
    const link = (file: string) =>
      /https:\/\/dash\.cloudflare\.com\/\?to=\/:account\/api-tokens[^"']+/
        .exec(readFileSync(join(import.meta.dirname, file), "utf8"))![0]
        .replaceAll("&amp;", "&");
    expect(link("../../../../site/install/index.html")).toBe(link("../../public/install"));
  });

  it.each([installPath, joinPath])("are POSIX sh: %s", (script) => {
    expect(spawnSync("sh", ["-n", script], { encoding: "utf8" }).status).toBe(0);
  });
});

const FAKE_BODIES: Record<string, string> = {
  curl: 'for path do :; done; echo corrupt > "$path"',
  uname: "echo MINGW64_NT-10.0-26100",
};

/**
 * Runs a script with a PATH of one folder: links to the real `tools`, programs named `fakes` (package managers do
 * nothing), and an `id` that answers `uid`.
 */
function runWithTools(script: string, args: string[], tools: string[], fakes: string[], uid = 1000) {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-tools-"));
  try {
    for (const tool of tools) {
      const real = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      symlinkSync(real, join(dir, tool));
    }
    for (const fake of fakes) {
      writeFileSync(join(dir, fake), "#!/bin/sh\n" + (FAKE_BODIES[fake] ?? ""), { mode: 0o755 });
    }
    writeFileSync(join(dir, "id"), `#!/bin/sh\necho ${uid}\n`, { mode: 0o755 });
    return spawnSync("/bin/sh", [script, ...args], { encoding: "utf8", env: { PATH: dir, HOME: dir } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each([[["--interactive"]], [[]]])("sends Git Bash to the PowerShell command of the site (%j)", (args) => {
  const site = readFileSync(join(import.meta.dirname, "../../../../site/install/index.html"), "utf8");
  const command = /<code>&amp; (.*)<\/code>/.exec(site)![1]!;
  const run = runWithTools(installPath, args, [], ["uname"]);
  expect(run.status).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain(`Open PowerShell and run this:\n  & ${command}\n`);
});

describe("a missing tool of the install script", () => {
  it("rejects a corrupt temporary jq before asking for account details", () => {
    const run = runWithTools(
      installPath,
      ["--interactive"],
      ["tar", "base64", "mktemp", "uname", "rm", process.platform === "darwin" ? "shasum" : "sha256sum"],
      ["curl"],
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Could not verify the jq download");
    expect(run.stderr).not.toContain("Cloudflare domain");
  });

  it.each([
    ["apt-get", "sudo apt-get update && sudo apt-get install -y jq coreutils"],
    ["dnf", "sudo dnf install -y jq coreutils"],
    ["yum", "sudo yum install -y jq coreutils"],
    ["pacman", "sudo pacman -S --noconfirm jq coreutils"],
    ["apk", "sudo apk add jq coreutils"],
    ["zypper", "sudo zypper install -y jq coreutils"],
    ["brew", "brew install jq coreutils"],
  ])("names every missing tool and the %s command", (manager, command) => {
    const run = runWithTools(installPath, [], ["curl", "tar"], [manager]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("this script needs jq, base64. Install them, then run the script again:");
    expect(run.stderr).toContain(`\n  ${command}\n`);
  });

  it("drops sudo for root and names the packages when it knows no package manager", () => {
    expect(runWithTools(installPath, [], ["curl", "tar", "base64"], ["apk"], 0).stderr).toContain(
      "\n  apk add jq\n",
    );
    expect(runWithTools(installPath, [], ["curl", "tar", "base64"], []).stderr).toContain(
      "\n  with the package manager of this system: jq\n",
    );
  });
});

describe("a missing tool of the join script", () => {
  it.each([
    ["apt-get", "sudo apt-get update && sudo apt-get install -y curl gzip"],
    ["pacman", "sudo pacman -S --noconfirm curl gzip"],
    ["brew", "brew install curl gzip"],
  ])("stops before any download with the %s command", (manager, command) => {
    const run = runWithTools(joinPath, ["code", "https://kit.example.com"], [], [manager]);
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      `kitshn: joining needs curl, gzip. Install them, then run the join command again:\n  ${command}\n`,
    );
  });
});

describe("a token that sees several accounts", { timeout: 30_000 }, () => {
  const { bindings } = migratedRoutes["GET /accounts/acc/workers/scripts/kitshn/settings"].result as {
    readonly bindings: readonly Binding[];
  };
  const other = (host: string) => ({
    "GET /accounts/other/workers/scripts": ok([{ id: "blog" }, { id: "kitshn" }]),
    "GET /accounts/other/workers/scripts/kitshn/settings": ok({
      bindings: bindings.map((each) => (each.name === "KITSHN_HOST" ? { ...each, text: host } : each)),
    }),
  });
  const two = {
    "GET /accounts": ok([
      { id: "other", name: "Second" },
      { id: "acc", name: "First" },
    ]),
  };
  const noWorker = { "GET /accounts/other/workers/scripts": ok([]) };
  const refused = {
    success: false,
    httpStatus: 403,
    errors: [{ code: 10000, message: "Authentication error" }],
  };
  const takes = `account acc of the 2 that the token sees, because it has the kitshn of ${HOST}`;
  const asks = "the token sees 2 accounts. Set KITSHN_ACCOUNT_ID to one of: other (Second), acc (First)";
  const writes = (calls: readonly Call[]) =>
    calls.filter(({ method, path }) => method !== "GET" && !path.endsWith("/telemetry/query"));
  const run = (more: object, env: Record<string, string> = {}, routes: object = migratedRoutes) =>
    bootstrap({ ...routes, ...two, ...more }, env);

  it.each([
    ["the other one has no Worker", noWorker],
    ["the other one has a kitshn with another address", other("kit.example.org")],
    [
      "the other one has a Worker of that name which is not kitshn",
      { ...other(HOST), "GET /accounts/other/workers/scripts/kitshn/settings": ok({ bindings: [] }) },
    ],
  ])("updates the one whose kitshn has the address: %s", (_, more) => {
    const { run: done, calls } = run(more);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain(takes);
    expect(writes(calls).length).toBeGreaterThan(0);
    expect(writes(calls).filter(({ path }) => path.startsWith("/accounts/other"))).toEqual([]);
  });

  it.each([
    ["both have it", other(HOST), {}],
    ["none has it", noWorker, { "GET /accounts/acc/workers/scripts": ok([]) }],
    ["each has another address", other("kit.example.org"), { "GET /accounts/acc/workers/scripts": ok([]) }],
    ["the Workers of one cannot be read", { "GET /accounts/other/workers/scripts": refused }, {}],
    [
      "the settings of one cannot be read",
      { ...other(HOST), "GET /accounts/other/workers/scripts/kitshn/settings": refused },
      {},
    ],
    ["an answer makes no sense", { "GET /accounts/other/workers/scripts": ok({}) }, {}],
  ])("asks and writes nothing when %s", (name, more, mine) => {
    const { run: done, calls } = run({ ...more, ...mine });
    expect(done.status).toBe(1);
    expect(done.stderr).toContain(asks);
    expect(done.stderr.includes("It could not look for your kitshn in: other")).toBe(
      /cannot be read|no sense/.test(name),
    );
    expect(writes(calls)).toEqual([]);
  });

  it("asks for a copy that comes back, which can be meant for the other account", () => {
    const copy = join(mkdtempSync(join(tmpdir(), "kitshn-copy-")), "kitshn.json");
    const text = {
      form: 2,
      schema: 22,
      combinedApprovals: true,
      account: "acc",
      at: "2026-12-30T00:00:00.000Z",
      seal: "a".repeat(64),
    };
    writeFileSync(copy, JSON.stringify(text));
    const { run: done, calls } = run(noWorker, { KITSHN_IMPORT: copy, KITSHN_IMPORT_WITHOUT_KEY: "1" });
    expect(done.stderr).toContain(asks);
    expect(writes(calls)).toEqual([]);
  });

  it("takes KITSHN_ACCOUNT_ID without a look, and the only account as before", () => {
    const named = run(other(HOST), { KITSHN_ACCOUNT_ID: "acc" });
    expect(named.run.status, named.run.stderr).toBe(0);
    expect(named.calls.filter(({ path }) => path === "/accounts" || path.includes("/other/"))).toEqual([]);
    const only = bootstrap(migratedRoutes);
    expect(only.run.status, only.run.stderr).toBe(0);
    expect(only.run.stdout).not.toContain("that the token sees");
  });

  it("finds it for the Google login too", () => {
    const { run: done } = bootstrap(
      { ...migratedRoutes, ...two, ...noWorker },
      { KITSHN_HOST: HOST },
      "\n",
      "--google-login",
    );
    expect(done.stdout).toContain(takes);
    expect(done.stderr).not.toContain("the token sees");
  });
});

describe("without login pages of its own (K-1130)", { timeout: 60000 }, () => {
  const path = "/accounts/acc/access/custom_pages";
  const refusal = (code: number, message: string) => ({ success: false, errors: [{ code, message }] });
  const install = (routes: object) => {
    const { run, bodies } = bootstrap({ ...freshRoutes, ...routes });
    expect(run.status, run.stderr).toBe(0);
    const apps = bodies("POST", "/accounts/acc/access/apps");
    expect(apps.length).toBeGreaterThan(0);
    for (const app of apps) expect(app).not.toHaveProperty("custom_pages");
    return { output: run.stdout + run.stderr, tries: bodies("POST", path).length };
  };

  it("says once that the plan allows none", () => {
    const { output, tries } = install({
      [`POST ${path}`]: refusal(12133, "account does not have permission for custom pages"),
    });
    expect(output.match(/Free plan of Zero Trust/g)).toHaveLength(1);
    expect(output).not.toMatch(/Cloudflare refused|12133/);
    expect(tries).toBe(1);
  });

  it("never blames the plan for another refusal", () => {
    const { output, tries } = install({ [`POST ${path}`]: refusal(10000, "Authentication error") });
    expect(output).toContain('Cloudflare refused the login page "kitshn chef": 10000: Authentication error');
    expect(output).not.toContain("Free plan of Zero Trust");
    expect(tries).toBe(3);
  });

  it("names the right that the token lacks", () => {
    const { output } = install({ [`GET ${path}`]: refusal(10000, "Authentication error") });
    expect(output).toContain('the token has no "Account > Access: Custom Pages > Edit"');
    expect(output).not.toContain("Free plan of Zero Trust");
  });
});

describe("Google login through Access", { timeout: 30000 }, () => {
  const apps = "/accounts/acc/access/apps";
  const providers = "GET /accounts/acc/access/identity_providers";
  const owner = "owner@example.com";
  const admin = {
    ...existingApp(HOST, "kitshn admin", ["kitshn circle Owner"]),
    allowed_idps: ["pin", "gh"],
    auto_redirect_to_identity: false,
  };
  const passkey = {
    ...existingApp(HOST + "/op/passkey", "kitshn passkey", ["kitshn fresh passkey"]),
    allowed_idps: ["pin", "gh"],
    path_cookie_attribute: true,
  };
  const enabledPasskey = { ...passkey, allowed_idps: ["pin", "gh", "g2"] };
  const trial = {
    ...existingApp(HOST + "/kitshn-google-check", "kitshn Google check", ["kitshn fresh passkey"]),
    allowed_idps: ["g2"],
    path_cookie_attribute: true,
    session_duration: "10m",
  };
  const pin = { id: "pin", type: "onetimepin" };
  const github = { id: "gh", type: "github" };
  const google = {
    id: "g2",
    type: "google",
    name: "Personal Google",
    config: { client_secret: "must-stay-private" },
  };
  const routes: Record<string, unknown> = {
    ...migratedRoutes,
    "GET /accounts/acc/workers/scripts/kitshn/settings": ok({
      bindings: [
        { name: "KITSHN", type: "durable_object_namespace", class_name: "Kitshn" },
        { name: "KITSHN_HOST", text: HOST },
        { name: "OWNER_EMAILS", text: owner },
        { name: "ACCESS_ADMIN_AUD", text: admin.aud },
        { name: "ACCESS_PASSKEY_AUD", text: passkey.aud },
        { name: "ACCESS_TEAM_DOMAIN", text: "team.cloudflareaccess.com" },
      ],
    }),
    [providers]: { ...ok([pin, github]), result_info: pageInfo(2, 1, 4, 2) },
    [providers + "?per_page=50&page=2"]: {
      ...ok([{ id: "g1", type: "google" }, google]),
      result_info: pageInfo(2, 2, 4, 2),
    },
    ["GET " + apps]: ok([admin, passkey]),
    ["GET " + apps + "/" + admin.id]: {
      ...ok(admin),
      onRefresh: ok({ ...admin, allowed_idps: ["pin", "gh", "g2"] }),
    },
    ["GET " + apps + "/" + trial.id]: ok(trial),
    ["GET " + apps + "/" + passkey.id]: { ...ok(passkey), onRefresh: ok(enabledPasskey) },
    "GET /accounts/acc/access/policies": ok(
      ["kitshn fresh passkey", "kitshn circle Owner"].map((name) => ({
        id: policyId(name),
        name,
        decision: "allow",
        include: [{ email: { email: owner } }],
        require: [],
        exclude: [],
        mfa_config: freshMfa,
      })),
    ),
  };
  const setup = (changes: object = {}, answers = "g2\n" + owner + "\n") =>
    bootstrap({ ...routes, ...changes }, {}, answers, "--google-login");
  it("adds GitHub to pinned map and passkey selections on rerun", () => {
    const map = {
      ...existingApp(HOST, "kitshn admin", ["kitshn circle Owner", "kitshn machines"]),
      allowed_idps: ["pin"],
    };
    const proof = { ...passkey, allowed_idps: ["pin"] };
    const { run, bodies } = bootstrap(
      {
        ...migratedRoutes,
        [providers]: ok([pin, github]),
        ["GET " + apps]: ok([map, proof]),
        ...Object.fromEntries(
          [map, proof].map((item) => [
            "GET " + apps + "/" + item.id,
            { ...ok(item), onRefresh: ok({ ...item, allowed_idps: ["pin", "gh"] }) },
          ]),
        ),
      },
      { KITSHN_GITHUB_CLIENT_ID: "fixture", KITSHN_GITHUB_CLIENT_SECRET: "fixture" },
    );
    expect(run.status, run.stderr).toBe(0);
    for (const item of [map, proof])
      expect(bodies("PUT", apps + "/" + item.id)).toMatchObject([{ allowed_idps: ["pin", "gh"] }]);
  });
  it("names every login method on new applications, also Google on page two", () => {
    const { run, bodies } = bootstrap({
      ...freshRoutes,
      [providers]: routes[providers],
      [providers + "?per_page=50&page=2"]: routes[providers + "?per_page=50&page=2"],
    });
    expect(run.status, run.stderr).toBe(0);
    const created = bodies("POST", apps);
    expect(created.length).toBeGreaterThan(0);
    for (const app of created) expect(app).toMatchObject({ allowed_idps: ["pin", "gh", "g1", "g2"] });
  });
  it("tests the selected provider alone, removes the trial, then enables the passkey path before admin", () => {
    const { run, calls, bodies } = setup();
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout + run.stderr).not.toContain("must-stay-private");
    expect(calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path])).toEqual([
      ["POST", apps],
      ["DELETE", apps + "/" + trial.id],
      ["PUT", apps + "/" + passkey.id],
      ["PUT", apps + "/" + admin.id],
    ]);
    expect(bodies("POST", apps)).toMatchObject([
      {
        allowed_idps: ["g2"],
        policies: [{ id: policyId("kitshn fresh passkey") }],
        path_cookie_attribute: true,
      },
    ]);
    expect(bodies("PUT", apps + "/" + passkey.id)).toMatchObject([
      {
        allowed_idps: enabledPasskey.allowed_idps,
        session_duration: "10m",
        path_cookie_attribute: true,
        policies: [{ id: policyId("kitshn fresh passkey") }],
      },
    ]);
    expect(bodies("PUT", apps + "/" + admin.id)).toMatchObject([
      { allowed_idps: ["pin", "gh", "g2"], policies: [{ id: policyId("kitshn circle Owner") }] },
    ]);
  });
  it("resumes an interrupted trial and cancels on wrong account without touching admin", () => {
    const { run, calls } = setup({ ["GET " + apps]: ok([admin, passkey, trial]) }, "g2\nwrong@example.com\n");
    expect(run.stderr).toContain("Cancelled");
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.method)).toEqual(["DELETE"]);
  });
  it("rechecks the provider after the test", () => {
    const { run, calls } = setup({
      [providers]: { ...ok([pin, github, google]), onRefresh: ok([pin, github]) },
    });
    expect(run.stderr).toContain("Access changed");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });
  it("reconciles a lost activation response without another write", () => {
    const lost = setup({ ["PUT " + apps + "/" + admin.id]: { success: false, httpStatus: 503 } });
    expect(lost.run.status).not.toBe(0);
    expect(lost.bodies("PUT", apps + "/" + admin.id)).toHaveLength(1);
    const { run, calls } = setup({
      ["GET " + apps]: ok([{ ...admin, allowed_idps: ["pin", "gh", "g2"] }, enabledPasskey]),
    });
    expect(run.stdout).toContain("already allows");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
  it("recognizes the installed passkey route when a migrated Worker masks its audience", () => {
    const { run, calls } = setup({
      "GET /accounts/acc/workers/scripts/kitshn/settings": ok({
        bindings: [
          { name: "KITSHN", type: "durable_object_namespace", class_name: "Kitshn" },
          { name: "KITSHN_HOST", text: HOST },
          { name: "OWNER_EMAILS", text: owner },
          { name: "ACCESS_ADMIN_AUD", text: admin.aud },
          { name: "ACCESS_TEAM_DOMAIN", text: "team.cloudflareaccess.com" },
          { name: "ACCESS_PASSKEY_AUD", type: "secret_text" },
        ],
      }),
      ["GET " + apps]: ok([{ ...admin, allowed_idps: ["pin", "g2"] }, enabledPasskey]),
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("already allows");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
  it("resumes a partial activation without writing the passkey application again", () => {
    const { run, bodies } = setup({ ["GET " + apps]: ok([admin, enabledPasskey]) });
    expect(run.status, run.stderr).toBe(0);
    expect(bodies("PUT", apps + "/" + passkey.id)).toHaveLength(0);
    expect(bodies("PUT", apps + "/" + admin.id)).toHaveLength(1);
  });
  it("refuses an unrelated inheritor on the last page", () => {
    const { run, calls } = setup({
      [providers]: ok([pin, github]),
      ["GET " + apps]: { ...ok([admin, passkey]), result_info: pageInfo(2, 1, 3, 2) },
      ["GET " + apps + "?per_page=50&page=2"]: {
        ...ok([existingApp("elsewhere.example.org", "Not ours", [])]),
        result_info: pageInfo(1, 2, 3, 2),
      },
    });
    expect(run.stderr).toContain("inherits all providers");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
  it("aborts before pinning if another inheritor appears during confirmation", () => {
    const inherited = { ...admin, allowed_idps: [] };
    const { run, calls } = setup(
      {
        [providers]: ok([pin, github]),
        ["GET " + apps]: {
          ...ok([inherited, passkey]),
          onRefresh: ok([inherited, passkey, existingApp("elsewhere.example.org", "Corp", [])]),
        },
        ["GET " + apps + "/" + admin.id]: ok(inherited),
      },
      "pin\n",
    );
    expect(run.stderr).toContain("Access changed before pinning");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
  it("normalizes the login input and accepts an explicit false redirect default", () => {
    const { run, bodies } = bootstrap(
      {
        ...routes,
        ["GET " + apps + "/" + passkey.id]: {
          ...ok(passkey),
          onRefresh: ok({ ...enabledPasskey, auto_redirect_to_identity: false }),
        },
      },
      { KITSHN_HOST: " " + HOST.toUpperCase() + " ", KITSHN_OWNER_EMAILS: " Owner@Example.com " },
      "g2\nOWNER@EXAMPLE.COM\n",
      "--google-login",
    );
    expect(run.status, run.stderr).toBe(0);
    expect(bodies("PUT", apps + "/" + admin.id)).toHaveLength(1);
  });
  it("pins an inherited admin selection before giving external setup instructions", () => {
    const inherited = { ...admin, allowed_idps: [] };
    const { run, bodies } = setup(
      {
        [providers]: ok([pin, github]),
        ["GET " + apps]: { ...ok([inherited, passkey]), afterAppUpdate: ok([admin, passkey]) },
        ["GET " + apps + "/" + admin.id]: { ...ok(inherited), onRefresh: ok(admin) },
      },
      "pin\n",
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("https://team.cloudflareaccess.com/cdn-cgi/access/callback");
    expect(bodies("PUT", apps + "/" + admin.id)).toMatchObject([{ allowed_idps: ["pin", "gh"] }]);
  });
  it.each([
    { [providers]: { success: false, httpStatus: 403, errors: [{ message: "must-stay-private" }] } },
    { [providers]: { ...ok([pin, google]), result_info: pageInfo(2, 2) } },
    { ["GET " + apps]: ok([admin]) },
    { ["GET " + apps]: ok([admin, { ...passkey, path_cookie_attribute: false }]) },
    { ["GET " + apps]: ok([admin, { ...passkey, allow_authenticate_via_warp: true }]) },
    {
      "GET /accounts/acc/access/policies": ok(
        ["kitshn fresh passkey", "kitshn circle Owner"].map((name) => ({
          id: policyId(name),
          name,
          decision: "allow",
          include: [{ email: { email: owner } }, { everyone: {} }],
          require: [],
          exclude: [],
          mfa_config: freshMfa,
        })),
      ),
    },
    { ["GET " + apps]: ok([admin, { ...passkey, aud: "unknown" }]) },
    { ["GET " + apps]: ok([{ ...admin, name: "foreign" }, passkey]) },
    { ["GET " + apps]: ok([{ ...admin, destinations: [{ uri: "outside.example.com" }] }, passkey]) },
    { ["GET " + apps]: ok([{ ...admin, aud: "foreign-aud" }, passkey]) },
    { ["GET " + apps]: ok([{ ...admin, allowed_idps: ["gh"] }, passkey]) },
    {
      ["GET " + apps]: ok([admin, passkey, trial]),
      ["GET " + apps + "/" + trial.id]: ok({ ...trial, name: "foreign" }),
    },
  ])("stops before unsafe writes on bad permission, inventory, ownership or fallback %#", (changes) => {
    const { run, calls } = setup(changes);
    expect(run.status).not.toBe(0);
    expect(run.stdout + run.stderr).not.toContain("must-stay-private");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("the settings of the account that every application shares", { timeout: 30_000 }, () => {
  const path = "/accounts/acc/access/organizations";
  const own = { allowed_authenticators: ["biometrics", "security_key"], session_duration: "24h" };
  const team = { auth_domain: "team.cloudflareaccess.com" };
  const settled = { ...team, user_seat_expiration_inactive_time: "730h", mfa_config: own };
  const run = (organization: object) => {
    const { run: result, calls } = bootstrap({ ...freshRoutes, [`GET ${path}`]: ok(organization) });
    expect(result.status, result.stderr).toBe(0);
    const puts = calls.filter((call) => call.method === "PUT" && call.path === path);
    return { out: result.stdout, puts: puts.map(({ body }) => JSON.parse(body) as typeof settled) };
  };

  it("writes nothing when all is there", () => {
    expect(run(settled).puts).toEqual([]);
  });
  it.each([
    ["required_aaguids", "2fc0579f-8113-47ea-b116-bb5a8db9202a"],
    ["amr_matching_session_duration", "12h"],
    ["amr_matching_enabled", false],
    ["a_field_of_tomorrow", { some: ["thing"] }],
  ])("keeps %s of the MFA block, whether it writes or not", (field, value) => {
    const mfa_config = { ...own, [field]: value };
    expect(run({ ...settled, mfa_config }).puts).toEqual([]);
    const { puts } = run({ ...team, mfa_config: { [field]: value } });
    expect(puts).toEqual([{ ...settled, mfa_config }]);
  });
  it("writes nothing for an empty field or another order", () => {
    const allowed_authenticators = ["totp", "security_key", "biometrics"];
    const mfa_config = { ...own, allowed_authenticators, required_aaguids: null, amr_session_duration: "" };
    expect(run({ ...settled, mfa_config }).puts).toEqual([]);
  });
  it("sends no empty field back, and fills an empty duration", () => {
    const mfa_config = { required_aaguids: null, amr_session_duration: "", session_duration: "" };
    expect(run({ ...team, mfa_config }).puts).toEqual([settled]);
  });
  it("keeps what an owner chose, and adds only what is missing", () => {
    const { puts, out } = run({
      ...team,
      name: "Team",
      mfa_required_for_all_apps: true,
      user_seat_expiration_inactive_time: "1460h",
      mfa_config: { allowed_authenticators: ["totp"], session_duration: "1h" },
    });
    expect(puts).toEqual([
      {
        ...team,
        name: "Team",
        mfa_required_for_all_apps: true,
        user_seat_expiration_inactive_time: "1460h",
        mfa_config: {
          allowed_authenticators: ["totp", "biometrics", "security_key"],
          session_duration: "1h",
        },
      },
    ]);
    expect(out).toContain("seats without a login expire after 1460h (your own value stays)");
  });
  it.each([
    [{ amr_matching_session_duration: "12h" }, true],
    [{ amr_matching_enabled: true }, true],
    [{ amr_matching_enabled: false, amr_session_duration: "24h" }, false],
    [{}, false],
  ])("says of %j whether a sign-in provider can stand in for the passkey", (more, warns) => {
    const { out } = run({ ...settled, mfa_config: { ...own, ...more } });
    expect(out.includes("so kitshn takes no passkey")).toBe(warns);
    expect(out.includes("Zero Trust, Access controls, Access settings")).toBe(warns);
  });
});
