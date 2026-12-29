// A Cloudflare account as `domains.*` and `storage.*` read it. No test reaches the real one.
import { vi } from "vitest";

export const ACCOUNT = "a".repeat(32);
export const GARDEN = { name: "garden.example", id: "b".repeat(32), status: "active" };

/** Answers every call to Cloudflare. Any other address goes to the mock that is there already. */
export function fakeAccount(host: string, version: string | undefined) {
  const status = {
    account: ACCOUNT,
    zones: [GARDEN] as { name: string; id: string; status: string }[],
    exists: false,
    bound: false,
    /** The status and the text of an error for each call about the bucket. */
    error: 0,
    loss: false,
    creates: 0,
    requests: 0,
    redirect: false,
    routes: [] as string[],
    pending: false,
    zoneError: 0,
    partial: false,
    /** Runs before each answer. */
    on: undefined as ((url: string) => void) | undefined,
  };
  const deployed = crypto.randomUUID();
  const before = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.cloudflare.com/client/v4/")) return before(input, init);
    // Construct a real workerd Request before simulating the Cloudflare API response.
    const request = new Request(input, init);
    if (request.redirect !== "manual") throw new Error("Unexpected redirect policy");
    status.requests++;
    status.on?.(url);
    if (status.redirect) return Response.redirect("https://other.example/synthetic", 307);
    const ok = (result: unknown) => Response.json({ success: true, result });
    const fail = (code: number, message: string) =>
      Response.json({ success: false, errors: [{ code: 0, message }] }, { status: code });
    if (url.endsWith("/settings"))
      return ok({
        bindings: [
          { name: "KITSHN_HOST", text: host },
          { name: "KITSHN_VERSION", text: version },
          { name: "CLOUDFLARE_ACCOUNT_ID", text: ACCOUNT },
          { name: "KITSHN", class_name: "Kitshn" },
          { name: "SITE_DO", class_name: "SiteDO" },
          { name: "ASSETS", type: "assets" },
          ...(status.bound ? [{ name: "BUCKET", type: "r2_bucket", bucket_name: "kitshn" }] : []),
        ],
      });
    if (url.endsWith("/versions"))
      return ok({ items: [{ id: status.pending ? crypto.randomUUID() : deployed }] });
    if (url.endsWith("/deployments"))
      return ok({ deployments: [{ versions: [{ percentage: 100, version_id: deployed }] }] });
    if (url.endsWith("/r2/buckets/kitshn")) {
      if (status.error)
        return fail(status.error, status.error === 400 ? "Please enable R2" : "synthetic private diagnostic");
      return status.exists ? ok({ name: "kitshn" }) : fail(404, "bucket does not exist");
    }
    if (url.endsWith("/r2/buckets") && init?.method === "POST") {
      status.exists = true;
      status.creates++;
      if (status.loss) throw new Error("lost reply");
      return ok({});
    }
    const zones = status.zones.map((zone) => ({ ...zone, account: { id: status.account } }));
    if (url.includes("/zones?")) {
      if (status.zoneError) return fail(status.zoneError, "synthetic");
      // `partial`: the first page names none of them.
      const first = new URL(url).searchParams.get("page") === "1";
      return status.partial
        ? Response.json({ success: true, result: first ? [] : zones, result_info: { total_pages: 2 } })
        : ok(zones);
    }
    const one = zones.find(({ id }) => url.endsWith("/zones/" + id));
    if (one) return ok(one);
    if (url.endsWith("/workers/routes")) return ok(status.routes);
    if (url.includes("/workers/domains?") || url.includes("/dns_records?")) return ok([]);
    throw new Error("Unexpected provider call " + url);
  });
  return { status, deployed };
}
