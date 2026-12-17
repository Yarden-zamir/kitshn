import { INITIAL_VERIFICATION_AGE_MS } from "@kitshn/core/client";
import { signedCheckSchema } from "../plugins/signed-check.ts";
import { identitySchema } from "./identity-schema.ts";
import { REQUEST_SCHEMA } from "./request-schema.ts";

export const PRIVATE_IDENTITY_TABLES = [
  "request_answers",
  "request_receipts",
  "request_rows",
  "request_parents",
  "auth_sessions",
  "auth_signouts",
  "verification_keys",
  "verification_challenges",
  "verification_proofs",
  "signed_check_receipts",
] as const;

export const IDENTITY_TABLES = ["wire_requirements", "trust_settings"] as const;

// The marker lives on the Wire itself so SELECT * cannot silently lose its conditions.
// Empty ops fail core's legacy graph validation and grant nothing even to a reader
// that drops the marker. Only the joined policy reader gets the actual scope.
export const identityMigration = [
  ...identitySchema,
  ...REQUEST_SCHEMA,
  ...signedCheckSchema,
  `CREATE TABLE wire_requirements (
    wire_id TEXT PRIMARY KEY,
    scoped_ops TEXT CHECK(scoped_ops IS NULL OR (json_valid(scoped_ops) AND json_type(scoped_ops)='array')),
    conditions TEXT NOT NULL CHECK(json_valid(conditions) AND json_type(conditions)='array')
  ) STRICT`,
  `ALTER TABLE wires ADD COLUMN requirements_id TEXT REFERENCES wire_requirements(wire_id)
    CHECK(requirements_id IS NULL OR (requirements_id=id AND ops IS '[]' AND asks IS NULL AND needs_passkey=0))`,
  `CREATE TRIGGER extended_wire_update BEFORE UPDATE ON wires WHEN OLD.requirements_id IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'Extended Wire requires revision'); END`,
  `CREATE TRIGGER immutable_requirements BEFORE UPDATE ON wire_requirements
    BEGIN SELECT RAISE(ABORT, 'Extended Wire requires revision'); END`,
  `CREATE TRIGGER extended_wire_cleanup AFTER DELETE ON wires WHEN OLD.requirements_id IS NOT NULL
    BEGIN DELETE FROM wire_requirements WHERE wire_id=OLD.id; END`,
  // As with legacy asks, removing an approver retires the entire Wire, even if that ID is later reused.
  `CREATE TRIGGER extended_approver_cleanup BEFORE DELETE ON members BEGIN
    DELETE FROM wires WHERE requirements_id IN (
      SELECT wire_id FROM wire_requirements, json_each(conditions) r
      WHERE json_extract(r.value,'$.kind')='approval' AND json_extract(r.value,'$.memberId')=OLD.id
    ); END`,
  `CREATE TABLE trust_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL,
    default_age_ms INTEGER NOT NULL CHECK(default_age_ms>=0),
    providers TEXT NOT NULL CHECK(json_valid(providers) AND json_type(providers)='array')
  ) STRICT`,
  `INSERT INTO trust_settings VALUES (1,hex(randomblob(16)),${INITIAL_VERIFICATION_AGE_MS},'[]')`,
  `CREATE TRIGGER graph_trust AFTER UPDATE ON trust_settings BEGIN
    UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END`,
] as const;
