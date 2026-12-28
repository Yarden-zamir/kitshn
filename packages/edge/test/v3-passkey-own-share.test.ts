// The passkey of the caller's own share, beside other shares of theirs: one that could never lead to an owner takes it away
// for nobody, and gives no other age to it.
import { ageLabel } from "@kitshn/core";
import { describe, expect } from "vitest";
import { putMember } from "../src/v3/db/store.ts";
import { type Fixture, approval, scenario } from "./two-approvals.ts";

const PASSKEY = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null };
const share = (id: string, requirements: readonly object[]) => ({
  id,
  targetId: "garden",
  targetKind: "room",
  who: "kim",
  requirements,
});
const rowsOf = async (f: Fixture, ...shares: ReturnType<typeof share>[]) => {
  f.unshare();
  putMember(f.sql, { kind: "set", id: "empty", body: { name: "Empty" } } as never);
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const { kty, crv, x, y } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const ci = { id: "ci", issuer: "https://ci.example.com", algorithm: "ES256", maxLifetimeMs: 3_600_000 };
  f.trust([{ ...ci, predicate: "tested", subject: "revision", publicKey: { kty, crv, x, y } }]);
  f.shareAll(shares);
  f.changed();
  const { askId } = await f.own("kim", "deploy.ensure_card", {
    cardId: "web",
    key: "app",
    driver: "site",
    hostnames: ["web.example.com"],
    suggest: { room: "Garden" },
  });
  return f.sql
    .exec<{ kind: string; label: string }>(
      `SELECT json_extract(requirement,'$.kind') kind, json_extract(requirement,'$.label') label FROM request_rows
        WHERE parent=? ORDER BY 1`,
      askId ?? "",
    )
    .toArray();
};
const asked = async (f: Fixture, ...shares: ReturnType<typeof share>[]) =>
  (await rowsOf(f, ...shares)).map(({ kind }) => kind);
const both = share("a", [approval("jo"), PASSKEY]);
describe("the passkey stays beside a share that leads nowhere", () => {
  for (const [what, row] of Object.entries({
    "a signed check": {
      kind: "signed-check",
      predicate: "tested",
      subject: "revision",
      issuers: ["ci"],
      parameters: {},
    },
    "an approval by the caller, who may not approve their own": { ...approval("kim"), self: false },
    "an approval by an empty group": approval("empty"),
  })) {
    scenario(what, async (f) => {
      expect(await asked(f, both, share("b", [row]))).toEqual(["approval", "verification"]);
    });
    scenario(`${what}, alone: nobody is asked`, async (f) => {
      expect(await asked(f, share("b", [row]))).toEqual([]);
    });
  }
  scenario("one that leads to an owner alone needs none", async (f) => {
    expect(await asked(f, both, share("b", [approval("bot")]))).toEqual(["approval"]);
  });
  const [short, long] = [600_000, 3_600_000].map((maxAgeMs) => ({ ...PASSKEY, maxAgeMs }));
  for (const [id, other] of [
    ["a", "b"],
    ["b", "a"],
  ] as const)
    scenario(`the age of the share that leads there counts, ${id} before ${other}`, async (f) => {
      const leads = share(id, [approval("jo"), short!]);
      const rows = await rowsOf(f, leads, share(other, [approval("empty"), long!]));
      const labels = rows.filter(({ kind }) => kind === "verification").map(({ label }) => label);
      expect(labels).toEqual([expect.stringContaining(ageLabel(600_000))]);
    });
});
