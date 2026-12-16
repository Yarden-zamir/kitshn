import { afterEach, expect, it, vi } from "vitest";
import { mcpInventory } from "./mcp-inventory.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});
function pages(...data: unknown[]) {
  const get = vi.fn(async (_url: string) =>
    Response.json(data.shift() ?? { success: false }, { status: 200 }),
  );
  vi.stubGlobal("fetch", get);
  return get;
}
function page(id: string, number = 1, total = 1) {
  return {
    success: true,
    result: [{ id }],
    result_info: { page: number, count: 1, per_page: 1, total_count: total, total_pages: total },
  };
}
it("reads both collections afresh and accounts for pagination", async () => {
  const get = pages(page("a", 1, 2), page("b", 2, 2), page("policy"), page("c"), page("policy"));
  expect(await mcpInventory("test", "account", 3)).toEqual({
    calls: 3,
    inventory: {
      fresh: true,
      complete: true,
      listing: { apps: [{ id: "a" }, { id: "b" }], policies: [{ id: "policy" }] },
    },
  });
  expect(get.mock.calls.map((args) => String(args[0]).split("access/")[1])).toEqual([
    "apps?page=1&per_page=1000",
    "apps?page=2&per_page=1000",
    "policies?page=1&per_page=1000",
  ]);
  expect((await mcpInventory("test", "account", 2)).inventory?.listing.apps).toEqual([{ id: "c" }]);
});
it.each([
  page("a", 2, 2),
  page("b", 1, 2),
  page("b", 2, 3),
  { success: true, result: [] },
  { success: false },
])("holds on inconsistent or failed listings", async (bad) => {
  pages(page("a", 1, 2), bad, page("policy"));
  expect(await mcpInventory("test", "account", 3)).toEqual({ calls: 2, inventory: null });
});
it("never spends the rest of the run on a partial inventory", async () => {
  const get = pages(page("a", 1, 2), page("b", 2, 2), page("policy"));
  expect(await mcpInventory("test", "account", 1)).toEqual({ calls: 0, inventory: null });
  expect(await mcpInventory("test", "account", 2)).toEqual({ calls: 1, inventory: null });
  expect(get).toHaveBeenCalledTimes(1);
});

it("derives page count when omitted but rejects contradictory totals", async () => {
  const first = page("a", 1, 2);
  pages(
    { ...first, result_info: { ...first.result_info, total_pages: undefined } },
    page("b", 2, 2),
    page("p"),
    { ...first, result_info: { ...first.result_info, total_pages: 1 } },
  );
  expect((await mcpInventory("test", "account", 3)).inventory?.listing.apps).toHaveLength(2);
  expect((await mcpInventory("test", "account", 3)).inventory).toBeNull();
});

it.each([undefined, 0, 1, 2])("checks empty collections with total_pages %s", (total_pages) => {
  const empty = {
    success: true,
    result: [],
    result_info: { page: 1, per_page: 1000, count: 0, total_count: 0, total_pages },
  };
  pages(empty, empty);
  return mcpInventory("test", "account", 2).then(({ inventory }) => {
    if (total_pages === 2) expect(inventory).toBeNull();
    else expect(inventory?.listing).toEqual({ apps: [], policies: [] });
  });
});
