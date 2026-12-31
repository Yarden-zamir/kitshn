import { copiedRows } from "./copy.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { CONTENT_MFA_MS, LEASE_MS, type CardId } from "@kitshn/core/client";
import type { V3Env } from "../src/v3/worker.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { changeIdentity } from "./change-identity.ts";
import { IDENTITY_SCHEMA_VERSION, migrateV3 } from "../src/v3/db/schema.ts";
import { putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { projectIdentity, projectedSessionDuration } from "../src/v3/kernel/external-projection.ts";
import { MachineAccess } from "../src/v3/kernel/machine-access.ts";

const db = () => (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
const now = 1800000000000;
it("projects the live SQLite default and discards an interrupted review", async () => {
  await runInDurableObject(db(), (_, { storage }) => {
    migrateV3(storage);
    migrateV3(storage, "activate-identity");
    const sql = storage.sql;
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

it("keeps a workload that is only in the local network, whoever writes it", async () => {
  await runInDurableObject(db(), (_, { storage }) => {
    const sql = storage.sql;
    expect(migrateV3(storage)).toBe(IDENTITY_SCHEMA_VERSION);
    putCard(sql, card("local", { capabilities: { place: { kind: "machine", ingress: "tunnel" } } }));
    putCard(
      sql,
      card("private-site", {
        placeId: "local",
        capabilities: { workload: { driver: "site", ingress: "lan" } },
      }),
    );
    expect(() =>
      sql.exec(
        "UPDATE card_capabilities SET config=json_remove(config,'$.ingress') WHERE card_id='private-site' AND capability='workload'",
      ),
    ).toThrow(/LAN/);
    expect(migrateV3(storage)).toBe(IDENTITY_SCHEMA_VERSION);
  });
});
