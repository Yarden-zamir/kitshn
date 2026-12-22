import { afterEach, describe, expect, it, vi } from "vitest";
import { PLACE_EDGE_ID, buildGraph, type Wire } from "@kitshn/core";
import { M, card, onCard, onRoom, wire, world } from "../../../../core/src/testkit.ts";
import { filesPlugin } from "../plugins/files.ts";
import { createRegistry, type Registry } from "../plugins/registry.ts";
import * as graph from "./graph.ts";
import { introspectionPlugins, type IntrospectSource } from "./introspect.ts";
import { NO_ASK_HINT, runOp } from "./op.ts";
import { readinessOperations } from "./readiness.ts";

const owner = wire("owner", onRoom("kitshn"), "alice", { level: "control" });
const site = card("menu", "work", {
  placeId: PLACE_EDGE_ID,
  capabilities: { workload: { version: 1, config: { driver: "site" }, grantedBy: null } },
});
const publish = {
  op: "files.publish",
  input: { cardId: "menu", path: "index.html", contentType: "text/html" },
};
const run = { op: "exec.run", input: { cardId: "box" } };
const release = { op: "release.activate", input: { cardId: "menu", revision: "rev1" } };
const { id, ...grant } = wire("read", onCard("menu"), "bob");
const set = { op: "wire.set", input: { wireId: null, ...grant } };
const revoke = { op: "wire.delete", input: { wireId: id } };
const forward = { op: "exec.forward", input: { cardId: "box", port: 3000 } };

afterEach(() => vi.restoreAllMocks());

function fixture(wires: Wire[] = [], pause = "off") {
  const snapshot = buildGraph(
    world([owner, ...wires], { cards: [site, card(PLACE_EDGE_ID, "private", { place: true })] }),
  );
  vi.spyOn(graph, "loadGraph").mockReturnValue(snapshot);
  const heads: { revision: string }[] = [];
  const sql = {
    exec(query: string) {
      if (query.startsWith("SELECT value FROM meta")) return { toArray: () => [{ value: pause }] };
      if (query.startsWith("SELECT revision FROM site_heads")) return { toArray: () => heads };
      if (query.startsWith("SELECT 1 FROM site_heads"))
        return { toArray: () => heads.filter(({ revision }) => revision === "") };
      throw new Error("Unexpected query");
    },
  } as unknown as SqlStorage;
  const machine = vi.fn<() => { connection?: import("@kitshn/core").MachineConnection }>(() => ({
    connection: { agent: "connected", generation: "g", lastSeen: null, tunnel: null },
  }));
  const inspectRelease = vi.fn<() => Awaited<ReturnType<import("./release.ts").InspectRelease>>>(() => ({
    state: "routing",
    routedAt: null,
  }));
  const storage = vi.fn();
  const files = filesPlugin({
    cards: { get: (id) => snapshot.cards.get(id) ?? null },
    bucket: { put: storage, delete: storage, list: storage },
  });
  let registry: Registry;
  const installed = vi.fn(() => registry);
  const plugins = introspectionPlugins({
    sql,
    registry: installed,
    machine,
    inspectRelease,
    deployment: () => ({ host: "map.example.com", zone: "example.com", version: "test" }),
  } as unknown as IntrospectSource);
  registry = createRegistry([...plugins, files]);
  async function check(call: object, viewer = "alice", now = 100, passkey = false) {
    const outcome = await runOp(
      {
        sql,
        transactionSync() {
          throw new Error("Unexpected write");
        },
      },
      { memberId: M(viewer), passkey, preview: false, ask: NO_ASK_HINT, plugin: null },
      "state.readiness",
      { _passive: true, call },
      now,
      { registry, passive: true, body: null },
    );
    expect(outcome.events).toEqual([]);
    expect(storage).not.toHaveBeenCalled();
    if (!outcome.result.ok) throw new Error(JSON.stringify(outcome.result));
    return outcome.result.data;
  }
  return {
    check,
    registry,
    installed,
    machine,
    inspectRelease,
    heads,
    disableStorage: () => {
      registry = createRegistry(plugins);
    },
  };
}

describe("state.readiness", () => {
  it("exercises every advertised evaluator", async () => {
    const { check } = fixture([wire(id, onCard("menu"), "bob")]);
    const cases = [
      [run, "route-unknown"],
      [forward, "route-unknown"],
      [release, "routing"],
      [publish, "upload"],
      [set, "direct"],
      [revoke, "direct"],
    ] as const;
    expect(cases.map(([call]) => call.op).sort()).toEqual([...readinessOperations].sort());
    for (const [call, reason] of cases)
      expect(await check(call)).toMatchObject({ reason, checkedAt: 100, observedAt: null });
  });
  it("hides nonexistent and invisible targets before any plugin or evidence lookup", async () => {
    const { check, machine, installed, inspectRelease } = fixture();
    for (const call of [
      run,
      publish,
      release,
      set,
      revoke,
      { op: "custom.find", input: { cardId: "menu" } },
    ]) {
      const hidden = await check(call, "bob");
      expect(hidden).toMatchObject({ decision: "unavailable", requirements: [], unconfirmed: [] });
      if ("cardId" in call.input)
        expect(await check({ ...call, input: { ...call.input, cardId: "missing" } }, "bob")).toEqual(hidden);
    }
    expect(machine).not.toHaveBeenCalled();
    expect(inspectRelease).not.toHaveBeenCalled();
    expect(installed).not.toHaveBeenCalled();
    expect(await check({ op: "custom.find", input: { cardId: "menu" } })).toMatchObject({
      decision: "unknown",
      reason: "unsupported",
    });
  });
  it("rechecks effective access and never turns presence into route success", async () => {
    const { check, machine } = fixture([wire("a", onCard("box"), "bob", { level: "control", endsAt: 150 })]);
    expect(await check(run, "bob")).toMatchObject({ decision: "unknown", reason: "route-unknown" });
    machine.mockReturnValue({
      connection: { agent: "disconnected", generation: null, lastSeen: null, tunnel: null },
    });
    expect(await check(forward, "bob")).toMatchObject({ reason: "disconnected" });
    expect(await check(run, "bob", 150)).toMatchObject({ decision: "unavailable" });
    expect(machine).toHaveBeenCalledTimes(2);
    expect(await check({ op: "exec.forward", input: run.input })).toMatchObject({ reason: "port" });
  });
  it("offers a check only for a compatible agent and unconditional stats access", async () => {
    const { check, machine } = fixture([
      wire("narrow", onCard("box"), "bob", { level: "control", ops: ["exec.run"] }),
    ]);
    expect(await check(run)).toMatchObject({
      action: "check-route",
      routeScope: { viewer: "alice", generation: "g" },
    });
    expect(await check(run, "bob")).toMatchObject({ reason: "check-unavailable", action: "review-machine" });
    machine.mockReturnValue({});
    expect(await check(run)).toMatchObject({ reason: "agent-unknown" });
    machine.mockReturnValue({
      connection: { agent: "legacy", generation: null, lastSeen: null, tunnel: null },
    });
    expect(await check(run)).toMatchObject({ reason: "legacy" });
    machine.mockReturnValue({
      connection: { agent: "connected", generation: null, lastSeen: null, tunnel: null },
    });
    expect(await check(run)).toMatchObject({ reason: "check-unavailable" });
  });
  it("declines a different Share review", async () => {
    expect(await fixture().check({ ...set, impactId: "previous" })).toMatchObject({ reason: "stale" });
  });
  it("uses exact operation levels, direct byte authority, passkey eligibility and Pause", async () => {
    const { check, machine } = fixture([
      wire("a", onRoom("kitshn"), "bob", { level: "control", asks: "alice" }),
      wire("b", onCard("box"), "ci", { level: "view" }),
    ]);
    expect(await check(run, "bob")).toMatchObject({ decision: "approval", approverId: "alice" });
    expect(await check(publish, "bob")).toMatchObject({ reason: "direct-upload" });
    expect(await check(run, "ci")).toMatchObject({ decision: "refused" });
    expect(machine).not.toHaveBeenCalled();
    expect(
      await fixture([wire("a", onCard("box"), "bob", { level: "control", needsPasskey: true })]).check(
        run,
        "bob",
      ),
    ).toMatchObject({ decision: "passkey" });
    expect(await fixture([], "pause").check(publish)).toMatchObject({ reason: "paused" });
  });
  it("offers proof only when the operation can proceed with that caller's proof", async () => {
    const { check } = fixture([
      wire("restricted", onCard("menu"), "bob", { level: "control", needsPasskey: true, asks: "alice" }),
      wire("proof", onCard("box"), "bob", { level: "control", needsPasskey: true }),
    ]);
    for (const proof of [false, true])
      expect(await check(publish, "bob", 100, proof)).toMatchObject({
        decision: "refused",
        reason: "direct-upload",
      });
    expect(await check(run, "bob")).toMatchObject({ decision: "passkey" });
    expect(await check(run, "bob", 100, true)).toMatchObject({ reason: "check-unavailable" });
    const direct = fixture([wire("proof", onCard("menu"), "bob", { level: "control", needsPasskey: true })]);
    expect(await direct.check(publish, "bob")).toMatchObject({ decision: "passkey" });
    expect(await direct.check(publish, "bob", 100, true)).toMatchObject({ decision: "ready" });
  });
  it("directs only an owner to manage storage", async () => {
    const { check, disableStorage } = fixture([wire("publish", onCard("menu"), "ci", { level: "control" })]);
    disableStorage();
    expect(await check(publish)).toMatchObject({
      decision: "owner",
      message: expect.stringMatching(/^Open Settings/),
    });
    expect(await check(publish, "ci")).toMatchObject({
      decision: "owner",
      message: expect.stringMatching(/^Ask an owner/),
    });
  });
  it("leaves library replacement to its byte-bound approval path", async () => {
    const { check } = fixture([wire("delegate", onCard("app"), "bob", { level: "control", asks: "alice" })]);
    expect(await check({ op: "files.publish", input: { cardId: "app" } }, "bob")).toMatchObject({
      decision: "unknown",
      reason: "unsupported",
    });
  });
  it("never recommends a passkey to a token and distinguishes missing storage", async () => {
    const { check, inspectRelease } = fixture([wire("read", onCard("menu"), "ci")]);
    inspectRelease.mockReturnValue({ state: "caller-proof" });
    expect(await check(release, "ci")).toMatchObject({ reason: "missing-access" });
    expect(await check(release)).toMatchObject({ decision: "passkey" });
    inspectRelease.mockReturnValue({ state: "storage" });
    expect(await check(release)).toMatchObject({ decision: "owner", reason: "storage" });
  });
  it("keeps stale route evidence separate from request time", async () => {
    const { check, inspectRelease } = fixture();
    inspectRelease.mockReturnValue({ state: "routing", routedAt: 100 });
    expect(await check(release, "alice", 60100)).toMatchObject({
      reason: "stale-route",
      observedAt: 100,
      checkedAt: 60100,
    });
  });
  it("checks access and immutable destinations before asking for a port or path", async () => {
    const { check, heads } = fixture([wire("view", onCard("box"), "bob")]);
    expect(await check({ op: forward.op, input: run.input }, "bob")).toMatchObject({
      reason: "missing-access",
    });
    heads.push({ revision: "rev1" });
    expect(await check({ op: publish.op, input: { cardId: "menu" } })).toMatchObject({
      reason: "destination",
    });
  });
  it("validates paths with the write handler and rechecks binding availability", async () => {
    const { check, disableStorage } = fixture();
    expect(await check({ op: publish.op, input: { cardId: "menu" } })).toMatchObject({ reason: "path" });
    expect(await check({ ...publish, input: { ...publish.input, path: "_kitshn/api" } })).toMatchObject({
      reason: "destination",
    });
    expect(await check(publish)).toMatchObject({ decision: "ready", unconfirmed: ["upload"] });
    disableStorage();
    expect(await check(publish)).toMatchObject({ decision: "owner", reason: "storage" });
  });
  it("rejects unlisted inputs without including their values in errors", () => {
    const { registry } = fixture();
    for (const input of [
      { call: run },
      { _passive: false, call: run },
      { _passive: true, call: { ...run, input: { cardId: "box", argv: ["sensitive"] } } },
      { _passive: true, call: { ...release, input: { ...release.input, manifest: {} } } },
      { _passive: true, call: { op: "wire.set", input: { cardId: "menu" } } },
      { _passive: true, call: { ...forward, input: { cardId: "box", port: -1 } } },
    ])
      expect(() => registry.prepare("state.readiness", input)).toThrow(
        "Use only the listed readiness fields.",
      );
  });
  it("names the expected shape and what to fix, by field name only", () => {
    const { registry } = fixture();
    const problem = (input: unknown) => {
      try {
        registry.prepare("state.readiness", input);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("The input decoded");
    };
    const noPassive = problem({ call: run });
    expect(noPassive).toContain("set _passive to true");
    expect(noPassive).toContain("exec.run takes call { op, input } with call.input { cardId }");
    expect(noPassive).toContain(`Checked operations: ${readinessOperations.join(", ")}.`);

    const ensure = problem({
      _passive: true,
      call: {
        op: "deploy.ensure_card",
        input: { key: "app", driver: "site", hostnames: ["private.example.com"] },
      },
    });
    expect(ensure).toContain("remove 3 unlisted fields from call.input");
    expect(ensure).toContain("add call.input.cardId");
    expect(ensure).toContain("takes only call.input { cardId } and answers unsupported");
    expect(ensure).not.toContain("deploy.ensure_card");
    expect(ensure).not.toContain("private.example.com");

    const port = problem({ _passive: true, call: { ...forward, input: { cardId: "box", port: -1 } } });
    expect(port).toContain("call.input.port has the wrong type or format");
    expect(port).toContain("exec.forward takes call { op, input } with call.input { cardId, port? }");
    expect(port).not.toContain("-1");

    const secretKey = problem({
      _passive: true,
      "sk-live-token": 1,
      call: { ...run, input: { cardId: "box", "sk-live-arg": "x" } },
    });
    expect(secretKey).toContain("remove 1 unlisted field at the top level");
    expect(secretKey).toContain("remove 1 unlisted field from call.input");
    expect(secretKey).not.toContain("sk-live");

    expect(problem({ _passive: true, call: { op: "Not An Op", input: { cardId: "box" } } })).toContain(
      "call.op must name an operation",
    );
    const union = problem({ _passive: true, call: { op: "wire.set", input: { cardId: "menu" } } });
    expect(union).toContain("remove 1 unlisted field from call.input");
    expect(union).toContain("add call.input.targetKind");
    expect(union).toContain("wire.set takes call { op, input, impactId? }");
    expect(problem("sk-live-string")).not.toContain("sk-live");
    expect(problem({ _passive: true, call: { ...release, impactId: 7 } })).toContain(
      "release.activate takes call { op, input }",
    );
  });
});
