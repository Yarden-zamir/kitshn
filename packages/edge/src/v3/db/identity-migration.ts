import { INITIAL_VERIFICATION_AGE_MS, LEASE_MS } from "@kitshn/core/client";
import { signedCheckSchema } from "../plugins/signed-check.ts";
import { graphTriggers } from "./graph-revision.ts";
import { identitySchema } from "./identity-schema.ts";
import { APP_REQUESTS_OF_SEVERAL } from "./oauth-schema.ts";
import { REQUEST_SCHEMA } from "./request-schema.ts";
import { there } from "./there.ts";

export const PROJECTION_DRAIN_KEY = "identity-projection-drain";
// MachinePolicy accepts an issuer clock up to five seconds ahead. A delayed frame
// cannot extend its absolute deadline. Pre-4.4 policies had no lease at all.
export const DRAIN_MS = LEASE_MS + 5000;
/** Says that this kitshn asks for approvals in the way of 3.0. A new one says so from its first start. Never in a copy. */
export const IDENTITY_SWITCH_KEY = "identity-switch";
/** Whether kitshn has changed over to it. Only 3.0 and the versions right after it change an older one over. */
export const CHANGED_OVER = `SELECT 1 FROM meta WHERE key='${IDENTITY_SWITCH_KEY}' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.state')='on' END`;
/** A new kitshn: no machine ever had rules of the older way, so none have to end first. */
export const STARTS_CHANGED_OVER = `INSERT INTO meta (key,value) VALUES
  ('${IDENTITY_SWITCH_KEY}','{"state":"on"}'),('${PROJECTION_DRAIN_KEY}','${DRAIN_MS}')`;

export const PRIVATE_IDENTITY_TABLES = [
  "past_requests",
  "request_history",
  "request_audiences",
  "request_prompts",
  "sharing_receipts",
  "request_operation_refs",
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

export const IMMUTABLE_REQUIREMENTS = `CREATE TRIGGER immutable_requirements BEFORE UPDATE ON wire_requirements
    BEGIN SELECT RAISE(ABORT, 'Extended Wire requires revision'); END`;
export const IDENTITY_TABLES = ["wire_requirements", "trust_settings"] as const;

/** What somebody reads whose share, or whose change of the settings for verification, waited in the way that ended with 3.1. */
const UPDATED = "kitshn was updated while this waited, so nothing changed.";
/**
 * Nothing carries out these requests any more, so each closes at the next look. The empty table stays for one more
 * version, because an update can go back, and the kitshn before it looks for the table.
 */
export const END_OLD_SHARING = {
  when: `SELECT 1 WHERE ${there("sharing_receipts")}`,
  run: [
    `UPDATE request_parents SET frozen=json_set(frozen,'$.why','${UPDATED} ' ||
        iif(json_extract(frozen,'$.op')='identity.trust','Change the settings again.','Share it again.'))
      WHERE closed IS NULL AND id IN (SELECT parent FROM sharing_receipts)`,
    "DELETE FROM sharing_receipts",
    "DELETE FROM meta WHERE key='identity-sharing-sync'",
  ],
} as const;
// What waited for answers there. Nothing writes it since 3.1.
const sharingSchema = [
  `CREATE TABLE sharing_receipts(
 owner TEXT NOT NULL, request_id TEXT NOT NULL, binding TEXT NOT NULL,
 parent TEXT UNIQUE, session TEXT, proposal TEXT, expires INTEGER NOT NULL,
 PRIMARY KEY(owner,request_id),
 CHECK((proposal IS NULL AND session IS NULL) OR
 (proposal IS NOT NULL AND json_valid(proposal) AND session IS NOT NULL AND parent IS NOT NULL))
 ) STRICT`,
  "CREATE INDEX sharing_expiry ON sharing_receipts(expires)",
] as const;

// reserve runs before Requests inserts the parent in the same transaction.
const operationReferenceSchema = `CREATE TABLE request_operation_refs (
  parent TEXT PRIMARY KEY REFERENCES request_parents(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  projection TEXT NOT NULL CHECK(json_valid(projection))
) STRICT`;

/** The few requests that Actions rest on. Each alarm asks for them, and must not read all the others for that. */
export const STANDING = "json_type(projection,'$.stands')='array'";
const standingIndex = `CREATE INDEX IF NOT EXISTS request_standing ON request_operation_refs(parent) WHERE ${STANDING}`;
/** For a kitshn that has combined approvals already. */
export const REQUEST_STANDING = {
  when: `SELECT 1 WHERE ${there("request_operation_refs")}`,
  run: [standingIndex],
} as const;

// The marker lives on the Wire itself so SELECT * cannot silently lose its conditions.
// Empty ops fail core's legacy graph validation and grant nothing even to a reader
// that drops the marker. Only the joined policy reader gets the actual scope.
export const identityMigration = [
  // An installation-local incarnation is never restored from backup. Renaming a person
  // keeps it, while replacing the sign-in mapping revokes all prior sessions and keys.
  `CREATE TABLE member_generations (
    member TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE, generation TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`,
  `INSERT INTO member_generations SELECT id,hex(randomblob(16)) FROM members WHERE verifier='person'`,
  `CREATE TRIGGER member_generation_insert AFTER INSERT ON members WHEN NEW.verifier='person'
    BEGIN INSERT INTO member_generations VALUES (NEW.id,hex(randomblob(16))); END`,
  `CREATE TRIGGER member_generation_change AFTER UPDATE OF verifier,external_id ON members
    WHEN NEW.verifier IS NOT OLD.verifier OR NEW.external_id IS NOT OLD.external_id
    BEGIN
      DELETE FROM member_generations WHERE member=OLD.id;
      INSERT INTO member_generations SELECT NEW.id,hex(randomblob(16)) WHERE NEW.verifier='person';
    END`,
  ...identitySchema,
  ...REQUEST_SCHEMA,
  ...APP_REQUESTS_OF_SEVERAL,
  `CREATE TABLE request_prompts (
    parent TEXT NOT NULL, row_id TEXT NOT NULL, member TEXT NOT NULL, nonce TEXT NOT NULL,
    pending TEXT NOT NULL CHECK(json_valid(pending)), due INTEGER,
    PRIMARY KEY(parent,row_id,member),
    FOREIGN KEY(parent,row_id) REFERENCES request_rows(parent,id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID`,
  "CREATE INDEX request_prompt_due ON request_prompts(due) WHERE due IS NOT NULL",
  operationReferenceSchema,
  standingIndex,
  ...sharingSchema,
  `CREATE TRIGGER request_command_retention AFTER UPDATE OF closed ON request_parents
    WHEN NEW.closed='consumed' AND json_extract(NEW.frozen,'$.origin.reference.kind')='command'
    BEGIN
      UPDATE command_receipts SET accepted_at=NEW.closed_at
      WHERE scope='ask:' || json_extract(NEW.frozen,'$.origin.reference.scope')
        AND id=NEW.id AND binding=json_extract(NEW.frozen,'$.origin.reference.binding')
        AND op=json_extract(NEW.frozen,'$.op');
    END`,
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
  IMMUTABLE_REQUIREMENTS,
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
  ...IDENTITY_TABLES.flatMap(graphTriggers),
] as const;
