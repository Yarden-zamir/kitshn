// What the fake Cloudflare of the installer tests answers: an empty account, and one with an installation.

export const HOST = "kit.example.com";

/** The ids that the fake Cloudflare gives a new application or policy; fixtures of existing ones use the same. */
export const slug = (text: string) => text.replaceAll(/[^a-z0-9]/g, "-");
export const appId = (domain: string) => `app-${slug(domain)}`;
export const aud = (domain: string) => `aud-${slug(domain)}`;
export const policyId = (name: string) => `policy-${slug(name)}`;

export const pageInfo = (count: number, page = 1, total = count, size = 50) => ({
  count,
  page,
  total_count: total,
  per_page: size,
  total_pages: Math.ceil(total / size),
});
export const ok = (result: unknown) => ({
  success: true,
  errors: [],
  result,
  ...(Array.isArray(result) ? { result_info: pageInfo(result.length) } : {}),
});

/** The programs `sleep` and `date` of a run in which only its own waits take time: `sleep` sets the clock in the file $CLOCK. */
export const CLOCK_PROGRAMS = {
  sleep: `#!/bin/sh\necho $(($(cat "$CLOCK") + $1)) >"$CLOCK.$$"\nmv "$CLOCK.$$" "$CLOCK"\n`,
  date: `#!/bin/sh\ncat "$CLOCK"\n`,
};

/** The version of the Worker that was uploaded last, with these secrets. The next upload keeps them. */
export const latestVersion = (secrets: readonly string[]) => ({
  "GET /accounts/acc/workers/scripts/kitshn/versions": ok({ items: [{ id: "latest" }, { id: "earlier" }] }),
  "GET /accounts/acc/workers/scripts/kitshn/versions/latest": ok({
    id: "latest",
    resources: { bindings: secrets.map((name) => ({ type: "secret_text", name })) },
  }),
});

/** What a kitshn answers at the end of an installation, whatever its address: its owner can register a passkey. */
export const ENROLLED = { launcher: "opens", error: null, refused: false };

/** The routes that both accounts answer the same. */
export const commonRoutes = {
  "GET /user/tokens/verify": ok({ status: "active" }),
  "GET /accounts": ok([{ id: "acc", name: "Account" }]),
  "GET /zones": ok([{ id: "zone", name: "example.com" }]),
  "GET /zones/zone/dns_records": ok([]),
  "GET /zones/zone/workers/routes": ok([]),
  "GET /accounts/acc/access/organizations": ok({ auth_domain: "team.cloudflareaccess.com" }),
  "GET /accounts/acc/access/identity_providers": ok([{ id: "pin", type: "onetimepin" }]),
  "POST /accounts/acc/workers/scripts/kitshn/assets-upload-session": ok({ jwt: "jwt", buckets: [] }),
  "GET /accounts/acc/workers/scripts/kitshn/schedules": ok({ schedules: [] }),
};

export const freshMfa = { allowed_authenticators: ["security_key", "biometrics"], session_duration: "10m" };
export const existingApp = (
  domain: string,
  name: string,
  policies: string[],
  custom_pages: string[] = [],
) => ({
  id: appId(domain),
  aud: aud(domain),
  uid: appId(domain),
  name,
  domain,
  type: "self_hosted",
  session_duration: name === "kitshn passkey" ? "10m" : "24h",
  custom_pages,
  policies: policies.map((policy, index) => ({
    id: policyId(policy),
    precedence: index + 1,
    name: policy,
    decision: "allow",
  })),
});

export const freshRoutes = {
  ...commonRoutes,
  "GET /accounts/acc/access/apps": ok([]),
  "GET /accounts/acc/access/policies": ok([]),
  "GET /accounts/acc/access/custom_pages": ok([]),
  "GET /accounts/acc/workers/scripts/kitshn/settings": {
    success: false,
    errors: [{ code: 10007, message: "not found" }],
  },
  "GET /accounts/acc/r2/buckets": ok({ buckets: [] }),
  "GET /accounts/acc/r2/buckets/kitshn/lifecycle": ok({ rules: [] }),
  "GET /accounts/acc/workers/scripts": ok([]),
  "GET /accounts/acc/workers/domains": ok([]),
};

/** The secrets of an upgraded Worker. An operator may set some variables as secrets. */
export const MIGRATED_SECRETS = [
  "CLOUDFLARE_API_TOKEN",
  "KITSHN_V3_RECONCILE",
  "KITSHN_V3_DAEMON_UPGRADE",
  "ACCESS_PASSKEY_AUD",
  "KITSHN_STORES_KEY",
];

/** Each kitshn that was updated since 22 December 2026 has it. */
export const checkKey = {
  type: "plain_text",
  name: "KITSHN_CHECK_KEY",
  text: "a-key-of-the-check-that-no-log-may-show-0001",
};
export const migratedRoutes = {
  ...commonRoutes,
  "GET /accounts/acc/access/apps": ok([
    {
      ...existingApp(HOST, "kitshn admin", ["kitshn circle Owner"], ["page-kitshn chef"]),
      allowed_idps: ["pin", "existing-google"],
      auto_redirect_to_identity: false,
    },
    existingApp(`${HOST}/install`, "kitshn install (public)", ["kitshn public paths"]),
    existingApp(`${HOST}/join`, "kitshn join (public)", ["kitshn public paths"]),
    existingApp(`${HOST}/deploy`, "kitshn deploy (public)", ["kitshn public paths"]),
    existingApp(`${HOST}/connect`, "kitshn connect", ["kitshn machines"]),
    existingApp(`${HOST}/agent`, "kitshn agent keys", ["kitshn machines"]),
    existingApp(`${HOST}/device`, "kitshn devices", ["kitshn machines"]),
    existingApp(`${HOST}/api/fresh`, "kitshn fresh passkey", ["kitshn fresh passkey"]),
    existingApp(`${HOST}/op/passkey`, "kitshn passkey", ["kitshn fresh passkey"]),
    existingApp("pages.example.com/login", "kitshn pages login", ["kitshn machines"]),
    existingApp("pages.example.com/login/passkey", "kitshn pages login (passkey)", []),
    existingApp("files.example.com/login", "kitshn files login", ["kitshn machines"]),
    existingApp("files.example.com/login/passkey", "kitshn files login (passkey)", []),
  ]),
  "GET /accounts/acc/access/policies": ok(
    ["kitshn circle Owner", "kitshn public paths", "kitshn machines", "kitshn fresh passkey"].map((name) => ({
      id: policyId(name),
      name,
      ...(name === "kitshn fresh passkey" ? { mfa_config: freshMfa, decision: "allow" } : {}),
    })),
  ),
  // Without the custom pages permission the applications keep their pages as they are.
  "GET /accounts/acc/access/custom_pages": {
    success: false,
    errors: [{ code: 10000, message: "Authentication error" }],
  },
  "GET /accounts/acc/workers/scripts/kitshn/settings": ok({
    bindings: [
      { type: "durable_object_namespace", name: "KITSHN", class_name: "Kitshn" },
      { type: "plain_text", name: "KITSHN_HOST", text: HOST },
      checkKey,
      { type: "plain_text", name: "KITSHN_V3_BACKUP", text: "1" },
      ...MIGRATED_SECRETS.map((name) => ({ type: "secret_text", name })),
    ],
  }),
  "GET /accounts/acc/r2/buckets": ok({ buckets: [{ name: "kitshn" }] }),
  "GET /accounts/acc/r2/buckets/kitshn/lifecycle": ok({ rules: [{ id: "kitshn deploys" }] }),
  "GET /accounts/acc/workers/scripts": ok([{ id: "kitshn", migration_tag: "v2" }]),
  ...latestVersion(MIGRATED_SECRETS),
  "GET /accounts/acc/workers/domains": ok(
    [HOST, "pages.example.com", "files.example.com"].map((hostname) => ({ hostname, service: "kitshn" })),
  ),
};
