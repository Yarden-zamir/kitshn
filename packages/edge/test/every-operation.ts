// A kitshn that takes a call of every operation, for the tests that walk through all of them.
import { KITSHN_ROOM_ID, type MemberId, type WireRequirement } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { it } from "vitest";
import { contracts } from "../scripts/operations.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { changeIdentity } from "./change-identity.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { putCard, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { NO_ASK_HINT, runOp, type Caller, type OpOutcome, type PluginRun } from "../src/v3/kernel/op.ts";
import { onCard, PluginError, type Need, type PluginOp } from "../src/v3/plugins/contract.ts";
import { createRegistry, type Registry } from "../src/v3/plugins/registry.ts";
import type { V3Env } from "../src/v3/worker.ts";

/** The time of every call. */
export const now = Date.now();
/**
 * The contracts of every operation with input that needs no decoding, so a new operation needs a sample here only when
 * its requirements read more than a card. A handler refuses as `release.deploy` does, with a reason of its own.
 */
export function looseRegistry(storage: DurableObjectStorage): Registry {
  const { adapters } = contracts(storage);
  const registry = createRegistry([]);
  const plugins = Object.entries(adapters) as unknown as [string, PluginOp][];
  // Only a Site with data has a time to go back to. `v3-go-back-asks.test.ts` asks with a real one.
  const time = { already: () => null, oneTimeReview: () => [] };
  const ops = new Map(
    plugins.map(([name, op]) => {
      // It looks for the Screen and the person of its caller, which `v3-screen-calls.test.ts` has.
      const plain = name.startsWith("screen.") ? { ...op, beforeAsk: () => {} } : op;
      return [name, { name, op: plain.already ? { ...plain, ...time } : plain }];
    }),
  );
  return {
    ...registry,
    ops,
    prepare(name, input) {
      const { op } = ops.get(name) ?? registry.prepare(name, input);
      // The Worker takes the target of a machine operation from its level, like `onCard`.
      const needs: readonly Need[] = op.requires
        ? op.requires(input as never)
        : onCard(op.level).requires(input as never);
      return {
        name,
        op,
        input,
        requirements: needs.map((need) => ({ ...need, op: need.op === undefined ? name : need.op })),
      };
    },
    run: () => Promise.reject(new PluginError("refused", "The handler has a reason of its own.")),
  };
}

const runtime = {
  exec: {
    zone: "example.com",
    host: "kit.example.com",
    connected: () => true,
    osUser: () => "kitshn",
    sshAgain: () => null,
    sshCertificate: async () => "cert",
    update: () => ({ why: "open", since: 1, count: 1, open: [{ jobId: "j1" }] }),
    closeForUpdate: () => true,
  },
  stats: { connected: () => true, stats: async () => ({}) },
  events: { engine: { subscription: () => null, delivery: () => null, allSubscriptions: () => [] } },
} as unknown as Pick<PluginRun, "exec" | "stats" | "events">;

export const call = (
  storage: DurableObjectStorage,
  name: string,
  input: unknown,
  who = "sam",
  ask = NO_ASK_HINT,
  {
    login,
    oidcPr,
    wrongRef,
    view,
    ...plugins
  }: Partial<PluginRun> & Pick<Caller, "login" | "oidcPr" | "wrongRef" | "view"> = {},
): Promise<OpOutcome> =>
  runOp(
    storage,
    {
      memberId: who as MemberId,
      plugin: null,
      preview: oidcPr !== undefined,
      ask,
      passkey: false,
      ...(login && { login }),
      ...(oidcPr !== undefined && { oidcPr }),
      ...(wrongRef && { wrongRef }),
      ...(view && { view }),
    },
    name,
    input,
    now,
    {
      requestId: crypto.randomUUID(),
      askKey: new Uint8Array(32),
      registry: looseRegistry(storage),
      body: null,
      publish: () => {},
      joinsMachines: true,
      ...runtime,
      ...plugins,
    },
  );
export const reason = ({ result }: OpOutcome) =>
  !result.ok && "error" in result ? result.error.message : "";

export const inside = (name: string, test: (storage: DurableObjectStorage) => Promise<void>) =>
  it(name, () =>
    runInDurableObject((env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()), (_, state) =>
      test(state.storage),
    ),
  );

export function setup(storage: DurableObjectStorage, on = true) {
  const { sql } = storage;
  migrateV3(storage, "activate-identity");
  putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: on ? "on" : "off" }));
  for (const id of ["owner", "sam", "jo", "alice"])
    putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id + "@example.com", body: {} });
  for (const id of ["r1", "r2"]) putRoom(sql, { id, name: id, parentRoomId: null });
  putRoom(sql, { id: "f1", name: "f1", parentRoomId: "r1" });
  for (const id of ["c1", "entry"]) putCard(sql, card(id, { roomId: "r1" }));
  putCard(sql, card("m1", { roomId: "r1", capabilities: { place: {} } }));
  const admin = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", ops: null } as const;
  putWire(sql, { ...admin, id: "admin", who: "owner", endsAt: null, asks: null, needsPasskey: false });
  const share = (requirements: readonly WireRequirement[], scope: object = {}) =>
    changeIdentity(
      storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [
          {
            ...admin,
            endsAt: null,
            id: "share",
            who: "sam" as MemberId,
            ...scope,
            requirements,
          },
        ],
      },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  const unshare = () =>
    changeIdentity(
      storage,
      { revision: identitySnapshot(sql).revision, wires: [{ id: "share", delete: true }] },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  return { share, unshare };
}
