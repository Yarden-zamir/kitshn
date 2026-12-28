import { READS, TARGET, decodeOpInput, line } from "@kitshn/core";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { cfAccessPlugin } from "./cf-access.ts";
import { cfAppPlugin } from "./cf-app.ts";
import { callOp, type OperationGroup, type Plugin } from "./contract.ts";
import { filesPlugin } from "./files.ts";
import { githubPlugin } from "./github.ts";
import { RegistryError, createRegistry } from "./registry.ts";
import { valuesPlugins } from "./stores.ts";
import { cardsOf, jwtSigner, pluginCard } from "./testkit.ts";

const noop = callOp({
  input: Schema.Struct({ cardId: Schema.String }),
  output: Schema.Struct({}),
  description: "Does nothing.",
  level: "use",
  requires: (input) => [{ targetKind: "card", targetId: input.cardId as never, level: "use" }],
  shows: { cardId: TARGET },
  after: READS,
  run: async () => ({}),
});
const plugin = (kind: string, extra: Partial<OperationGroup> = {}): OperationGroup => ({
  kind,
  ops: { go: noop },
  ...extra,
});

describe("createRegistry", () => {
  it("requires a fully bound rule-gated write for one-time review", () => {
    const write = { ...noop, oneTimeReview: () => [line.change("review")] };
    for (const extra of [
      { read: "caller" },
      { gate: "handler" },
      { ownSlotOnly: () => true },
      { unbound: ["name"] },
      { body: "bytes" },
    ] as const)
      expect(() => createRegistry([plugin("demo", { ops: { go: { ...write, ...extra } } })])).toThrow(
        RegistryError,
      );
  });
  it("limits passive discovery to caller reads without a Job, raw body or handler gate", () => {
    const read = { ...noop, passive: true, read: "caller", requires: () => [] } as const;
    for (const op of [
      { ...noop, passive: true },
      { ...read, read: "rule" },
      { ...read, job: "deploy" },
      { ...read, body: "bytes" },
      { ...read, gate: "handler" },
      { ...read, ownSlotOnly: () => true },
    ] as const)
      expect(() => createRegistry([plugin("demo", { ops: { go: op } })])).toThrow(RegistryError);
  });

  it("routes a workload without a presenter and ignores looks claimed by another group", () => {
    const card = pluginCard({ id: "site", capabilities: { workload: { driver: "site" } } });
    const desired = [
      { hostname: "example.com", target: { kind: "r2", prefix: "site/" }, offlineFallback: false },
    ] as const;
    const registry = createRegistry([
      { kind: "files", ops: { publish: noop }, exposures: { kinds: ["r2"], desired: () => desired } },
      plugin("demo", { cards: [{ look: "site", title: "Site", icon: "globe" }] }),
    ]);
    expect(registry.looks.get("site")?.kind).toBe("demo");
    expect(registry.exposuresOf(card)).toEqual(desired);
  });
  it("rejects a driver that claims another placement's exposure", () => {
    expect(() =>
      createRegistry([
        { kind: "files", ops: { publish: noop }, exposures: { kinds: ["worker"], desired: () => [] } },
      ]),
    ).toThrow(RegistryError);
  });
  it("rejects a verifier or a self-gated operation on a driver even from untyped input", () => {
    const verifier = { verify: async () => null };
    expect(() => createRegistry([{ ...plugin("files"), verifier } as unknown as Plugin])).toThrow(
      RegistryError,
    );
    expect(() => createRegistry([plugin("files", { ops: { skip: { ...noop, gate: "handler" } } })])).toThrow(
      RegistryError,
    );
    expect(() => createRegistry([{ kind: "demo", cards: [] } as unknown as Plugin])).toThrow(RegistryError);
  });
  it("names each op <plugin>.<op> and adds the op name to every requirement", () => {
    const registry = createRegistry([plugin("demo")]);
    const call = registry.prepare("demo.go", { cardId: "a" });
    expect(call.requirements).toEqual([{ targetKind: "card", targetId: "a", level: "use", op: "demo.go" }]);
  });

  it.each([
    ["a duplicate plugin kind", [plugin("demo"), plugin("demo")]],
    ["a kernel op namespace", [plugin("card")]],
    ["a namespace that a kernel route checks", [plugin("machine")]],
    ["a bad plugin kind", [plugin("Demo")]],
    ["a bad op name", [{ kind: "demo", ops: { "Go.now": noop } }]],
    ["a kernel card look", [plugin("demo", { cards: [{ look: "place", title: "A", icon: "a" }] })]],
    [
      "a card look of two plugins",
      [
        plugin("one", { cards: [{ look: "external:box", title: "Box", icon: "box" }] }),
        plugin("two", { cards: [{ look: "external:box", title: "Box", icon: "box" }] }),
      ],
    ],
  ])("rejects %s", (_name, plugins) => {
    expect(() => createRegistry(plugins)).toThrow(RegistryError);
  });

  it.each(["files.publish", "state.file_destination"])("names what takes the place of %s", (name) => {
    expect(() => createRegistry([]).prepare(name, {})).toThrow(/is gone.*kitshn publish <file or folder>/);
  });

  it("refuses an unknown op and input that does not decode", () => {
    const registry = createRegistry([plugin("demo")]);
    expect(() => registry.prepare("demo.nope", {})).toThrow(expect.objectContaining({ code: "not-found" }));
    expect(() => registry.prepare("demo.go", { cardId: 1 })).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
  });

  it("lets only a caller read or a self-gated op go without a requirement", () => {
    const registry = createRegistry([
      {
        kind: "demo",
        ops: {
          mine: { ...noop, read: "caller", requires: () => [] },
          self: { ...noop, gate: "handler", requires: () => [] },
          wrong: { ...noop, read: "caller" },
          open: { ...noop, requires: () => [] },
        },
      },
    ]);
    expect(registry.prepare("demo.mine", { cardId: "a" }).requirements).toEqual([]);
    expect(registry.prepare("demo.self", { cardId: "a" }).requirements).toEqual([]);
    expect(() => registry.prepare("demo.wrong", { cardId: "a" })).toThrow(/names a requirement/);
    expect(() => registry.prepare("demo.open", { cardId: "a" })).toThrow(/names no requirement/);
  });

  it("registers the 5 built-in plugins with op names that a scoped Wire can name", async () => {
    const cards = cardsOf();
    const { keys } = await jwtSigner();
    const registry = createRegistry([
      cfAccessPlugin({ teamDomain: "team.example.com", audiences: ["aud"], passkeyAudiences: ["pk"], keys }),
      githubPlugin({
        verify: { audiences: ["https://kit.example.com"], ownerIds: ["1"], keys },
        cards,
        app: {
          mintToken: async () => ({ token: "", expiresAt: "", repo: "", defaultBranch: "" }),
          rerun: async () => {},
          resolveRepo: async () => ({ repo: "", repoId: "", private: false, defaultBranch: "" }),
          repoOfId: async (repoId) => ({ repo: "", repoId, defaultBranch: "" }),
          setCheckRun: async () => ({ checkRunId: 1, url: "" }),
          dispatch: async () => ({ repo: "", branch: "", url: "" }),
          deleteRunLogs: async () => "",
        },
        runs: { allow: () => {} },
        linked: () => [],
        linkRepo: async () => "change",
        verifierOf: () => null,
        recordChange: () => "change",
      }),
      ...valuesPlugins({
        masterKey: "k".repeat(32),
        cards,
        rows: { get: () => null, put() {}, delete() {}, keys: () => [], keyKinds: () => [] },
        graph: () => {
          throw new Error("no graph in this test");
        },
      }),
      cfAppPlugin({
        accountId: "acct",
        askKey: async () => new Uint8Array(32),
        cards,
        api: { call: async () => undefined as never, upload: async () => {}, uploadAssets: async () => null },
      }),
      filesPlugin({
        cards,
        bucket: {
          put: async () => null,
          delete: async () => {},
          list: async () => ({ objects: [], truncated: false }),
        },
      }),
    ]);
    const names = [...registry.ops.keys()];
    expect(names).toContain("cf-app.logs_live");
    expect(names).toContain("secrets.inject");
    // The kernel decodes Wire ops with its own op name schema; every plugin op must pass it. A read of a card's keys
    // names a key in a Wire (`secrets.read.<KEY>`), never the bare op.
    const wireOps = names.map((name) =>
      name === "secrets.read" || name === "values.read" ? `${name}.*` : name,
    );
    expect(() =>
      decodeOpInput("wire.set", {
        wireId: null,
        targetKind: "room",
        targetId: "r",
        who: "m",
        level: "use",
        ops: wireOps,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      }),
    ).not.toThrow();
  });
});
