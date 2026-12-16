// Downloaded by the owner after passkey confirmation. The map appends a non-secret,
// short-lived plan. Never send the local credential, code or provider errors to the map.
import { isDeepStrictEqual } from "node:util";

export async function repair(plan, token, send = fetch, report = console.log) {
  const { account, previous, host, operation, expires } = plan;
  const ensure = (ok, message = "The installation changed. Check again in Infrastructure.") => {
    if (!ok) throw new Error(message);
  };
  ensure(token, "Use a local CLOUDFLARE_API_TOKEN with Workers Scripts Edit for this account.");
  ensure(/^[a-f0-9]{32}$/.test(account) && /^[a-f0-9-]{32,36}$/.test(previous));
  const script = "/workers/scripts/kitshn";
  const versions = "/workers/workers/kitshn/versions/";
  const tag = "kitshn storage " + operation;
  async function call(path, method = "GET", body) {
    if (method !== "GET") ensure(Date.now() < expires, "Repair expired. Check again in Infrastructure.");
    let response;
    try {
      response = await send("https://api.cloudflare.com/client/v4/accounts/" + account + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": method === "PATCH" ? "application/merge-patch+json" : "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("Cloudflare did not answer. Run this repair again to check what landed.");
    }
    const data = await response.json().catch(() => null);
    ensure(
      response.ok && data?.success === true,
      response.status === 403
        ? "Check Workers Scripts Edit for this account."
        : "Cloudflare did not confirm the operation. Check Infrastructure before retrying.",
    );
    return data.result;
  }
  const active = async () => {
    const versions = (await call(script + "/deployments")).deployments[0].versions;
    ensure(versions.length === 1 && versions[0].percentage === 100);
    return versions[0].version_id;
  };
  const latest = async () => (await call(script + "/versions")).items[0].id;
  const read = (id) => call(versions + id + "?include=modules,sourcemaps");
  const expected = { type: "r2_bucket", bucket_name: "kitshn" };
  const current = await active();
  const before = await read(current);
  ensure(
    Number.isSafeInteger(before.number) &&
      before.id === current &&
      before.env.KITSHN_HOST?.text === host &&
      before.env.CLOUDFLARE_ACCOUNT_ID?.text === account &&
      before.env.KITSHN?.class_name === "Kitshn" &&
      before.env.SITE_DO?.class_name === "SiteDO" &&
      before.env.ASSETS?.type === "assets" &&
      before.env.CLOUDFLARE_API_TOKEN?.type === "secret_text" &&
      before.main_module &&
      before.modules?.length,
  );
  if (isDeepStrictEqual(before.env.BUCKET, expected)) {
    report("BUCKET already points to kitshn. No changes.");
    return;
  }
  ensure(current === previous && !before.env.BUCKET);
  report("Rollback version " + previous + " · Cloudflare → kitshn → Deployments");
  let candidate = await latest();
  if (candidate === previous) {
    ensure((await active()) === previous);
    const staged = await call(versions + "latest", "PATCH", {
      env: { BUCKET: expected },
      annotations: { "workers/message": tag },
    });
    candidate = staged.id;
  }
  ensure(/^[a-f0-9-]{32,36}$/.test(candidate) && candidate !== previous);
  const after = await read(candidate);
  ensure(
    after.id === candidate &&
      after.number === before.number + 1 &&
      after.annotations?.["workers/message"] === tag,
  );
  function settings(version) {
    // Version identity and deployment metadata can change. Compare everything else,
    // including module bytes, static asset configuration, exports and secret names.
    const ignored = new Set([
      "id",
      "created_on",
      "number",
      "urls",
      "author_id",
      "author_email",
      "annotations",
      "bindings",
      "migration_tag",
      "exports_reconciliation",
      "source",
    ]);
    return Object.fromEntries(Object.entries(version).filter(([key]) => !ignored.has(key)));
  }
  ensure(
    isDeepStrictEqual(settings(after), { ...settings(before), env: { ...before.env, BUCKET: expected } }),
    "The staged version changed other settings. Left the previous deployment in place.",
  );
  ensure((await latest()) === candidate && (await active()) === previous);
  await call(script + "/deployments", "POST", {
    strategy: "percentage",
    versions: [{ version_id: candidate, percentage: 100 }],
    annotations: { "workers/message": tag },
  });
  ensure((await active()) === candidate);
  report("Storage binding deployed. Return to Infrastructure to test an upload.");
}

export async function run(plan) {
  try {
    await repair(plan, process.env.CLOUDFLARE_API_TOKEN);
  } catch (error) {
    console.error(
      error?.constructor === Error
        ? error.message
        : "Could not verify the installation. Check Infrastructure.",
    );
    process.exitCode = 1;
  }
}
