import { copiedRows } from "./copy.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { CONTENT_MFA_MS, LEASE_MS, type CardId } from "@kitshn/core/client";
import type { V3Env } from "../src/v3/worker.ts";
import { changeIdentity, identitySnapshot, prepareIdentityRestore } from "../src/v3/db/identity-store.ts";
import { IDENTITY_SCHEMA_VERSION, migrateV3 } from "../src/v3/db/schema.ts";
import { getMeta, identityEnabled, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import {
  beginProjectionDrain,
  machineProjectionMode,
  projectIdentity,
  projectionReady,
  projectedSessionDuration,
} from "../src/v3/kernel/external-projection.ts";
import { MachineAccess } from "../src/v3/kernel/machine-access.ts";

const db = () => (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
const now = 1800000000000;
it("fences every send through interrupted drain, retry and activation", async () => {
  const stub = db();
  const deadline = await runInDurableObject(stub, (_, { storage }) => {
    migrateV3(storage);
    const sql = storage.sql;
    expect(machineProjectionMode(sql, "4.6.0", now)).toBe("legacy");
    expect(() => beginProjectionDrain(sql, now, false)).toThrow();
    expect(projectionReady(sql, now)).toBe(false);
    const epoch = getMeta(sql, "policy_epoch");
    const deadline = beginProjectionDrain(sql, now, true);
    expect(getMeta(sql, "policy_epoch")).not.toBe(epoch);
    return deadline;
  });
  await runInDurableObject(stub, (_, { storage }) => {
    const sql = storage.sql;
    expect(beginProjectionDrain(sql, now + 10, true)).toBe(deadline);
    expect(deadline).toBeGreaterThanOrEqual(now + LEASE_MS);
    expect(machineProjectionMode(sql, "4.8.0", deadline - 1)).toBe("identity");
    expect(machineProjectionMode(sql, "4.6.0", deadline - 1)).toBe("withhold");
    expect(projectionReady(sql, deadline - 1)).toBe(false);
    expect(projectionReady(sql, deadline)).toBe(true);
    migrateV3(storage, "activate-identity");
    sql.exec("DELETE FROM meta WHERE key IN (?,?)", "v3_additions", "policy_epoch");
    expect(migrateV3(storage)).toBe(IDENTITY_SCHEMA_VERSION);
    expect(getMeta(sql, "policy_epoch")).toBeTruthy();
    for (const version of ["", "4.3.0", "4.6.99", "4.7.0", "4.7.99", "4.7", "4.7.bad", "5.0.0"])
      expect(machineProjectionMode(sql, version, deadline)).toBe("withhold");
    expect(machineProjectionMode(sql, "4.8.0", deadline)).toBe("identity");
    expect(copiedRows(sql).meta.some((row) => row.key === "identity-projection-drain")).toBe(false);
    prepareIdentityRestore(storage, { confirmTrust: () => true, ownerViable: () => true });
    expect(projectionReady(sql, deadline)).toBe(false);
    expect(machineProjectionMode(sql, "4.8.0", deadline)).toBe("withhold");
  });
});
it("projects the live SQLite default and discards an interrupted review", async () => {
  await runInDurableObject(db(), (_, { storage }) => {
    migrateV3(storage);
    migrateV3(storage, "activate-identity");
    const sql = storage.sql;
    expect(machineProjectionMode(sql, "4.8.0", now)).toBe("withhold");
    putMember(sql, { kind: "leaf", id: "ana", verifier: "person", externalId: "ana@example.com", body: {} });
    putCard(sql, card("site"));
    const policy = { extendedWrites: true, supported: () => true, authorize: () => true };
    const snapshot = changeIdentity(
      storage,
      {
        revision: identitySnapshot(sql).revision,
        wires: [
          {
            id: "w",
            targetKind: "card",
            targetId: "site",
            who: "ana",
            ops: null,
            level: "use",
            endsAt: null,
            requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: null }],
          },
        ],
      },
      policy,
    );
    const read = (value: typeof snapshot) =>
      projectIdentity(value).access("site" as CardId, now, "off").allow;
    expect(read(snapshot)).toEqual([]);
    const change = { revision: snapshot.revision, trust: { defaultAgeMs: CONTENT_MFA_MS, providers: [] } };
    expect(() =>
      changeIdentity(storage, change, {
        ...policy,
        authorize: (_, after) => {
          expect(read(after)).toMatchObject([{ needsPasskey: true }]);
          return false;
        },
      }),
    ).toThrow("refused");
    expect(read(identitySnapshot(sql))).toEqual([]);
    const access = projectIdentity(changeIdentity(storage, change, policy)).access(
      "site" as CardId,
      now,
      "off",
    );
    expect(access.allow).toMatchObject([{ needsPasskey: true }]);
    expect(projectedSessionDuration(access, now)).toBe("24h");
  });
});
it("requires observed content MFA duration before issuing identity passkey intervals", async () => {
  await runInDurableObject(db(), async (_, { storage }) => {
    migrateV3(storage);
    const host = {
      id: "id",
      aud: "aud",
      domain: "app.example.com",
      cardId: "app",
      policies: '[{"id":"p"}]',
      keys: '["app:people-passkey"]',
    };
    const updated_at = new Date(now - 10000).toISOString();
    for (const [duration, session, accepted] of [
      [undefined, "24h", false],
      ["48h", "24h", false],
      ["24h", undefined, false],
      ["24h", "720h", false],
      ["24h", "24h", true],
      ["24h", "15m", true],
    ] as const) {
      // Each round is an installation that never looked.
      storage.sql.exec("DELETE FROM meta WHERE key='machine-access-observation'");
      const proof = new MachineAccess(
        storage.sql,
        async () => [
          {
            ...host,
            session_duration: session,
            name: "kitshn " + host.domain,
            updated_at,
            policies: [
              {
                id: "p",
                name: "kitshn app people-passkey",
                decision: "allow",
                updated_at,
                mfa_config: {
                  mfa_disabled: false,
                  allowed_authenticators: ["security_key"],
                  session_duration: duration,
                },
              },
            ],
          },
        ],
        () => {},
      );
      expect(proof.interval(host, now, true)).toBeNull();
      await proof.pending;
      expect(proof.interval(host, now)).not.toBeNull();
      expect(proof.interval(host, now, true) !== null).toBe(accepted);
    }
  });
});

it("preserves LAN-only workloads across identity activation and never confuses the two reader gates", async () => {
  await runInDurableObject(db(), (_, { storage }) => {
    const sql = storage.sql;
    migrateV3(storage);
    putCard(sql, card("local", { capabilities: { place: { kind: "machine", ingress: "tunnel" } } }));
    putCard(
      sql,
      card("private-site", {
        placeId: "local",
        capabilities: { workload: { driver: "site", ingress: "lan" } },
      }),
    );
    expect(migrateV3(storage)).toBe(20);
    expect(identityEnabled(sql)).toBe(false);
    expect(migrateV3(storage, "activate-identity")).toBe(IDENTITY_SCHEMA_VERSION);
    expect(migrateV3(storage)).toBe(21);
    expect(identityEnabled(sql)).toBe(true);
    expect(() =>
      sql.exec(
        "UPDATE card_capabilities SET config=json_remove(config,'$.ingress') WHERE card_id='private-site' AND capability='workload'",
      ),
    ).toThrow(/LAN/);
    expect(migrateV3(storage)).toBe(21);
  });
});
