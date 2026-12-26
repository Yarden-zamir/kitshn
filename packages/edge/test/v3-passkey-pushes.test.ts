import { runInDurableObject } from "cloudflare:test";
import type { CardId, MemberId, WireRequirement } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { insertExtendedWire, putCard, putJob, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { card } from "../src/v3/db/testkit.ts";
import {
  MACHINE_OFFLINE_GRACE_MS,
  VAPID_META_KEY,
  noteMachineOffline,
  writeDevices,
} from "../src/v3/kernel/parity.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { stub, wire } from "./kernel.ts";
import type { TestKitshnV3 } from "./v3-kernel-worker.ts";

const MINUTE = 60_000;
const VAULT = "vault" as CardId;
const MAC = "mac" as CardId;
const verify = (maxAgeMs: number): WireRequirement => ({
  kind: "verification",
  methods: ["access-passkey", "trusted-device"],
  maxAgeMs,
});
const approval: WireRequirement = { kind: "approval", memberId: "ana" as MemberId, self: false };
const check: WireRequirement = {
  kind: "signed-check",
  predicate: "ci",
  subject: "shop",
  parameters: {},
  issuers: ["ci"],
};

const vault = (keys = {}) =>
  card(VAULT, { name: "Vault", placeId: MAC, capabilities: { values_meta: { keys } } });

/** What each person holds on the two cards. ana owns all of kitshn. */
const SHARES: Record<string, Partial<Parameters<typeof wire>[1]>> = {
  passkey: { needsPasskey: true },
  views: { needsPasskey: true, level: "view" },
  limited: { needsPasskey: true, ops: ["compose.restart"] },
  muted: { needsPasskey: true },
  ended: { needsPasskey: true, endsAt: 1 },
};
/** Conditions that only an installation with combined approvals stores. */
const COMBINED: Record<string, readonly WireRequirement[]> = {
  recent: [verify(MINUTE)],
  approved: [verify(MINUTE), approval],
  checked: [verify(MINUTE), check],
};

describe.each([
  ["without combined approvals", false],
  ["with combined approvals", true],
])("the pushes to a person whose share needs a passkey, %s", (_name, identity) => {
  /** The titles that each phone gets from `push`. */
  async function heard(push: (instance: TestKitshnV3, sql: SqlStorage) => Promise<void> | void) {
    const jwk = await generateVapidJwk();
    return runInDurableObject(stub(crypto.randomUUID()), async (instance, { storage }) => {
      const { sql } = storage;
      if (identity) migrateV3(storage, "activate-identity");
      const people = [...Object.keys(SHARES), ...(identity ? Object.keys(COMBINED) : []), "nobody"];
      for (const id of ["ana", ...people]) {
        const externalId = `${id}@example.com`;
        putMember(sql, { id, kind: "leaf", verifier: "person", externalId, body: {} });
        const keys = { p256dh: "p", auth: "a" };
        writeDevices(sql, id, [{ id, endpoint: id, keys, label: null, createdAt: 1 }]);
      }
      putWire(sql, wire("w-owner", {}));
      putCard(
        sql,
        card(MAC, {
          name: "Mac",
          capabilities: { place: { kind: "machine", ingress: "none", machine: { joinedBy: "passkey" } } },
        }),
      );
      putCard(sql, vault());
      for (const targetId of [VAULT, MAC]) {
        const on = { targetKind: "card", targetId } as const;
        for (const [who, share] of Object.entries(SHARES))
          putWire(sql, wire(`${who}-${targetId}`, { ...on, who, ...share }));
        if (identity)
          for (const [who, requirements] of Object.entries(COMBINED)) {
            const { needsPasskey: _, asks: __, ...scope } = wire(`${who}-${targetId}`, { ...on, who });
            insertExtendedWire(sql, scope, requirements);
          }
      }
      putMeta(sql, VAPID_META_KEY, jwk);
      const mutes = JSON.stringify({ job: "forever", machine: "forever", "accounts.logged_out": "forever" });
      putMeta(sql, "notify_mutes:muted", mutes);
      await instance.backgroundDone();
      instance.pushes.length = 0;
      await push(instance, sql);
      await instance.backgroundDone();
      return Object.fromEntries(
        instance.pushes.map(({ endpoint, message }) => [endpoint, (message as { title: string }).title]),
      );
    });
  }
  const all = (title: string, ...who: string[]) => Object.fromEntries(who.map((id) => [id, title]));
  const controls = ["ana", "passkey", ...(identity ? ["recent"] : [])];
  const sees = [...controls, "views", "limited"];

  const job = (fields: Partial<Parameters<typeof putJob>[1]>) => ({
    id: "job-1",
    placeId: null,
    cardId: VAULT,
    kind: "deploy" as const,
    caller: "ana",
    state: "failed" as const,
    progress: null,
    summary: null,
    createdAt: 1,
    ...fields,
  });

  it("tells whoever sees the card that a Job failed, when their list shows it too", async () => {
    expect(
      await heard((instance, sql) => {
        putJob(sql, job({}));
        return instance["pushFailedJob"]("job-1");
      }),
    ).toEqual(all("deploy of Vault failed", ...sees.filter((who) => who !== "recent")));
  });

  it("names the card of a Job of an agent that ended, for whoever joined its machine", async () => {
    expect(
      await heard((instance, sql) => {
        const agent = { kind: "leaf", verifier: "place", externalId: "mac/claude:agent" } as const;
        putMember(sql, { id: "agent", ...agent, body: {} });
        putJob(sql, job({ caller: "agent", state: "succeeded", summary: "action: Backup", notify: true }));
        return instance["pushJobEnd"]("job-1");
      }),
    ).toEqual({ passkey: "action: Backup on Vault ended" });
  });

  it("names the card of a handler that failed, for its owner", async () => {
    expect(
      await heard(async (instance) => {
        const ended = { subscriptionId: "s", type: "job.ended", subject: VAULT, name: "job.ended" } as const;
        for (const owner of ["passkey", "nobody"] as MemberId[])
          await instance["pushDelivery"]({
            ...ended,
            deliveryId: owner,
            owner,
            state: "failed",
            asked: false,
          });
      }),
    ).toEqual({ passkey: "job.ended handler failed on Vault", nobody: "job.ended handler failed" });
  });

  it("names the card of an Action that started failing, for whoever set it up", async () => {
    expect(
      await heard((instance) => {
        const change = { kind: "failed", consecutiveFailures: 2, error: null } as const;
        for (const grantedBy of ["passkey", "nobody"])
          instance["announceActionHealth"](
            vault() as never,
            "verify",
            { title: "Test token", kind: "http", grantedBy } as never,
            change as never,
            false,
            null,
            null,
          );
      }),
    ).toEqual({
      passkey: "The Action Test token on Vault is failing",
      nobody: "The Action Test token is failing",
    });
  });

  it("tells whoever may name a key that it expires", async () => {
    expect(
      await heard((instance, sql) => {
        const keys = { API_TOKEN: { expiresAt: Date.now() + 6 * 24 * 60 * MINUTE, warnBeforeDays: 7 } };
        putCard(sql, vault(keys));
        sql.exec(
          `INSERT INTO "values" (card_id, key, value, encrypted) VALUES (?, 'API_TOKEN', 'x', 1)`,
          VAULT,
        );
        instance.sweepKeyExpiry(Date.now());
      }),
    ).toEqual(all("A key on Vault expires soon", ...controls));
  });

  it("tells whoever sees a machine that it stays offline", async () => {
    expect(
      await heard((instance, sql) => {
        noteMachineOffline(sql, MAC, 1);
        return instance.pushOfflineMachines(1 + MACHINE_OFFLINE_GRACE_MS);
      }),
    ).toEqual(all("Mac is offline", ...sees));
  });

  it("tells whoever controls a card of a new issue", async () => {
    expect(
      await heard((instance) => {
        const issue = { kind: "accounts.logged_out", severity: "warning", title: "Signed out" };
        instance.offlineZones = true;
        instance["connectOnce"] = undefined;
        instance["bridge"]()!["onCardIssues"]([{ cardId: VAULT, added: [issue as never] }]);
      }),
    ).toEqual(all("An account on Vault needs sign-in", ...controls));
  });
});
