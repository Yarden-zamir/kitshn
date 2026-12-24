import { expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { fakeKitshn, run } from "./testkit.ts";

const zone = (id: string) => ({
  id,
  look: "zone",
  name: "My domain",
  capabilities: { zone: { config: {} } },
});
const renamed = zone("zone-example_com");

async function share(
  cards = [renamed],
  override?: string,
  machine = "Laptop",
  fallback: string | null = "fallback.org",
) {
  const state = {
    places: [{ placeId: "place-1", name: machine, connected: true }],
    cards: [{ id: "place-1", roomId: "home" }, ...cards],
    zone: fallback,
  };
  const server = await fakeKitshn(({ path }) => {
    if (path === "/op/state.read") return run(state);
    if (path === "/op/card.create") return run({ cardId: "lp-1", changeId: "c1" });
    return run({ online: true });
  });
  try {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["share", "5173", ...(override === undefined ? [] : ["--hostname", override])],
      {
        env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", HOME: "/unused" },
        cwd: "/unused",
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        write: () => {},
        sleep: async () => {},
      },
    );
    return { code, out, err, calls: server.calls.filter((call) => call.path !== "/op/state.read") };
  } finally {
    await server.close();
  }
}

it.each([
  { cards: [renamed], expected: "5173-laptop.example.com" },
  { cards: [zone("zone-other_org"), renamed], expected: "5173-laptop.other.org" },
  { cards: [], expected: "5173-laptop.fallback.org" },
  { cards: [renamed], override: "demo.example.com", expected: "demo.example.com" },
  { cards: [], fallback: null, override: "custom.example.com", expected: "custom.example.com" },
  { cards: [{ ...renamed, look: "plain" }], expected: "5173-laptop.example.com" },
  { cards: [zone("zone-studio_workers_dev"), renamed], expected: "5173-laptop.example.com" },
])("shares at $expected from creation through output", async ({ cards, override, expected, fallback }) => {
  const { code, calls, out } = await share(cards, override, undefined, fallback);
  expect(code).toBe(EXIT.ok);
  expect(calls.find((call) => call.path === "/op/card.create")?.input).toMatchObject({
    capabilities: { workload: { hostname: expected } },
  });
  expect(calls.find((call) => call.path === "/op/localhost.share")?.input).toMatchObject({
    hostname: expected,
  });
  expect(out).toContain(`https://${expected}`);
});

it.each([
  { override: "My domain" },
  { override: "app..example.com" },
  { machine: "x".repeat(59) },
  { cards: [zone("fake-example_com")] },
  { cards: [], fallback: "Bad name" },
  { cards: [], fallback: null },
  // The domain of the Cloudflare account takes only pages.
  { cards: [zone("zone-studio_workers_dev")], fallback: null },
])(
  "rejects an unusable address before creating a card %j",
  async ({ cards, override, machine, fallback }) => {
    const { code, calls, err } = await share(cards, override, machine, fallback);
    expect(code).toBe(EXIT.usage);
    expect(calls).toEqual([]);
    expect(err.join(" ")).toContain("--hostname");
  },
);
