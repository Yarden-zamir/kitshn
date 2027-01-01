// An Access account in memory behind the real API client, for tests with the real Worker, Durable Object and alarm.
import { vi } from "vitest";

export type Row = { id: string; name: string } & Record<string, any>;

/** The Access applications and policies of an account, as its API answers. `host`: the map, which has a login already. */
export function accessAccount(host: string) {
  const rows = {
    apps: [
      { id: "admin", name: "kitshn admin", type: "self_hosted", domain: host, aud: "a", policies: [] },
      { id: "wiki", name: "Wiki", type: "self_hosted", domain: "wiki.example.com", aud: "w", policies: [] },
    ] as Row[],
    policies: [{ id: "staff", name: "Staff", decision: "allow", include: [] }] as Row[],
  };
  /** Each write, such as `POST apps kitshn mcp oauth`. */
  const writes: string[] = [];
  /** `lists`: what a list answers, in place of it. */
  const at = {
    answer: null as null | ((write: string) => Response | Promise<Response | null> | null),
    lists: null as null | ((search: string) => Response | null),
  };
  /** Each call of the API. */
  const calls: string[] = [];
  let next = 0;
  const ok = (result: unknown, more = {}) => Response.json({ success: true, result, ...more });
  const page = (list: readonly unknown[], per_page: number) => {
    const { length: count } = list;
    return ok(list, { result_info: { page: 1, per_page, count, total_count: count, total_pages: 1 } });
  };
  const certs = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init as RequestInit);
    const url = new URL(request.url);
    if (url.hostname !== "api.cloudflare.com") return certs(input as RequestInfo, init as RequestInit);
    const [, kind, id] = /\/access\/(apps|policies)(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
    const { method } = request;
    calls.push(`${method} ${kind ?? url.pathname}${url.search}`);
    if (url.pathname.endsWith("/identity_providers")) return page([{ id: "pin", type: "onetimepin" }], 50);
    if (url.pathname.endsWith("/access/organizations")) return ok({ name: "team" });
    if (kind === undefined) return page([], 50);
    const list = rows[kind as "apps" | "policies"];
    const listed = method === "GET" && !id ? (at.lists?.(url.search) ?? null) : null;
    if (listed) return listed;
    if (method === "GET") return id ? ok(list.find((row) => row.id === id)) : page(list, 1000);
    const body: Partial<Row> = method === "DELETE" ? {} : await request.json<Row>();
    const write = `${method} ${kind} ${list.find((row) => row.id === id)?.name ?? body.name}`;
    const instead = (await at.answer?.(write)) ?? null;
    if (instead) return instead;
    writes.push(write);
    if (method === "DELETE") {
      list.splice(
        list.findIndex((row) => row.id === id),
        1,
      );
      return ok({ id });
    }
    // Cloudflare gives the App Launcher its own name.
    if (body.type === "app_launcher") body.name = "App Launcher";
    const row = { ...body, id: id ?? `new-${++next}`, ...(kind === "apps" && { aud: `aud-${next}` }) } as Row;
    const found = list.findIndex((each) => each.id === id);
    if (found < 0) list.push(row);
    else list[found] = row;
    return ok(row);
  });
  const ours = (write: string) => write.includes("mcp oauth");
  return {
    rows,
    at,
    calls,
    writes,
    /** What changed at the objects of the addresses for apps since the last look. */
    take: () => writes.splice(0).filter(ours),
    names: () => [...rows.apps, ...rows.policies].map(({ name }) => name).filter(ours),
  };
}
