-- The database of a Site in use, as kitshn 58dcf6b72 (23 December 2026) left it. Never edit it.
PRAGMA defer_foreign_keys = ON;
--
CREATE TABLE cron_state (
  name        TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL,
  schedule    TEXT NOT NULL,
  last_run_at INTEGER,
  next_run_at INTEGER
);
--
CREATE TABLE site_outbox (
  position INTEGER PRIMARY KEY,
  event TEXT NOT NULL,
  due INTEGER NOT NULL
);
--
CREATE TABLE kv (
  scope      TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  revision   TEXT,
  PRIMARY KEY (scope, key)
);
--
CREATE TABLE hook_deliveries (
  id            TEXT PRIMARY KEY,
  site_id       TEXT NOT NULL,
  hook          TEXT NOT NULL,
  status        TEXT NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL,
  next_retry_at INTEGER,
  hop           INTEGER NOT NULL DEFAULT 0,
  target_card   TEXT,
  target_place  TEXT,
  payload_json  TEXT NOT NULL,
  envelope      TEXT,
  last_status   INTEGER,
  last_error    TEXT,
  created_by    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
, confirmed INTEGER NOT NULL DEFAULT 0, request_id TEXT);
--
CREATE TABLE rows (
  collection TEXT NOT NULL,
  id         TEXT NOT NULL,
  data_json  TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision   TEXT,
  PRIMARY KEY (collection, id)
);
--
CREATE TABLE uploads (
  id           TEXT PRIMARY KEY,
  r2_key       TEXT NOT NULL,
  filename     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  created_by   TEXT,
  created_at   INTEGER NOT NULL
);
--
CREATE TABLE site_usage (
    scope TEXT PRIMARY KEY,
    items INTEGER NOT NULL CHECK(items >= 0),
    bytes INTEGER NOT NULL CHECK(bytes >= 0)
  ) WITHOUT ROWID;
--
CREATE TABLE site_shapes (id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL);
--
CREATE TABLE site_receipt_state (id INTEGER PRIMARY KEY CHECK(id=1), signing_key TEXT NOT NULL, items INTEGER NOT NULL CHECK(items>=0));
--
CREATE TABLE site_receipts (id TEXT PRIMARY KEY, binding TEXT NOT NULL, expires INTEGER NOT NULL, result TEXT NOT NULL) WITHOUT ROWID;
--
CREATE TABLE site_receipts_actors (actor TEXT PRIMARY KEY, items INTEGER NOT NULL) WITHOUT ROWID;
--
CREATE TABLE site_receipts_owners (id TEXT PRIMARY KEY, actor TEXT NOT NULL) WITHOUT ROWID;
--
CREATE TABLE site_receipts_uploads (object TEXT PRIMARY KEY, bytes INTEGER NOT NULL, started INTEGER NOT NULL, request TEXT, actor TEXT) WITHOUT ROWID;
--
CREATE TABLE site_receipts_signed_in (id INTEGER PRIMARY KEY CHECK(id = 1), day TEXT NOT NULL, writes INTEGER NOT NULL);
--
CREATE TABLE site_import_epoch (id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL);
--
INSERT INTO "cron_state" ("name","site_id","schedule","last_run_at","next_run_at") VALUES ('nightly','96d678cb-7a54-403e-811c-9924c2cc3216','30 3 * * *',NULL,1798774200000);
--
INSERT INTO "site_outbox" ("position","event","due") VALUES (1,'{"id":"f06d81ef-e590-438d-b01b-3b8c25df1aa3","time":1798724841181,"siteId":"96d678cb-7a54-403e-811c-9924c2cc3216","upload":{"uploadId":"9ca0b608-b3e1-49e7-a67b-ff1f37d73161","filename":"a.txt","contentType":"text/plain","sizeBytes":5},"cause":null}',1798724901191);
--
INSERT INTO "kv" ("scope","key","value_json","version","updated_at","updated_by","revision") VALUES ('p:000ad8f0-712d-4efe-84d4-3a14bc3376e1','theme','"dark"',1,1798724841144,'000ad8f0-712d-4efe-84d4-3a14bc3376e1','rb67e18e791a045df914e1338fa45adb9');
--
INSERT INTO "kv" ("scope","key","value_json","version","updated_at","updated_by","revision") VALUES ('p:visitor-7d4bb84e0a529b8966be83041d12291bae5af541','theme','"dark"',1,1798724841158,'visitor-7d4bb84e0a529b8966be83041d12291bae5af541','r0bbedafd6d9746b89a31c3b2c221d130');
--
INSERT INTO "kv" ("scope","key","value_json","version","updated_at","updated_by","revision") VALUES ('shared','state','{"open":true}',1,1798724841164,'000ad8f0-712d-4efe-84d4-3a14bc3376e1','r88483225e4c54bd4932c6fd1eabac63f');
--
INSERT INTO "hook_deliveries" ("id","site_id","hook","status","attempts","max_attempts","next_retry_at","hop","target_card","target_place","payload_json","envelope","last_status","last_error","created_by","created_at","updated_at","confirmed","request_id") VALUES ('d63b3aa4-d058-45db-a6f7-fae2e1c0dc15','96d678cb-7a54-403e-811c-9924c2cc3216','tell','queued',0,5,1798725741191,0,NULL,NULL,'{"say":"held back"}','kitshn',NULL,'kitshn is paused.',NULL,1798724841189,1798724841191,0,NULL);
--
INSERT INTO "rows" ("collection","id","data_json","version","created_by","created_at","updated_at","revision") VALUES ('notes','0b3072f0-f43a-496b-b4e1-28ba285de702','{"text":"by member","at":1}',1,'000ad8f0-712d-4efe-84d4-3a14bc3376e1',1798724841138,1798724841138,'r81fd7a613ed44849bb54a03f5ea27055');
--
INSERT INTO "rows" ("collection","id","data_json","version","created_by","created_at","updated_at","revision") VALUES ('notes','e5343b6e-2989-4743-a3a2-d1927262e3c8','{"text":"by stranger","at":1}',1,'visitor-7d4bb84e0a529b8966be83041d12291bae5af541',1798724841152,1798724841152,'r38631aea643744e7b0772d69b6d7fb76');
--
INSERT INTO "rows" ("collection","id","data_json","version","created_by","created_at","updated_at","revision") VALUES ('notes','3911c552-77f4-44e9-8a9b-fd0a7ff6c97d','{"text":"by nobody","at":1}',1,NULL,1798724841160,1798724841160,'r3b103d890c4b4780971eb26eb1ef497d');
--
INSERT INTO "uploads" ("id","r2_key","filename","content_type","size_bytes","created_by","created_at") VALUES ('9ca0b608-b3e1-49e7-a67b-ff1f37d73161','files/96d678cb-7a54-403e-811c-9924c2cc3216/_uploads/9ca0b608-b3e1-49e7-a67b-ff1f37d73161/a.txt','a.txt','text/plain',5,'visitor-7d4bb84e0a529b8966be83041d12291bae5af541',1798724841175);
--
INSERT INTO "site_usage" ("scope","items","bytes") VALUES ('',1,5);
--
INSERT INTO "site_usage" ("scope","items","bytes") VALUES ('notes',3,0);
--
INSERT INTO "site_receipts_signed_in" ("id","day","writes") VALUES (1,'2026-12-31',3);
--
CREATE INDEX idx_rows_col_created ON rows (collection, created_at DESC, id DESC);
--
CREATE INDEX site_receipt_expiry ON site_receipts(expires);
--
CREATE INDEX idx_rows_6174 ON rows (collection, json_extract(data_json, '$.at'), id);
--
CREATE TRIGGER site_row_added AFTER INSERT ON rows BEGIN
    UPDATE site_usage SET items = items + 1 WHERE scope = NEW.collection;
  END;
--
CREATE TRIGGER site_row_removed AFTER DELETE ON rows BEGIN
    UPDATE site_usage SET items = items - 1 WHERE scope = OLD.collection;
  END;
--
CREATE TRIGGER site_upload_added AFTER INSERT ON uploads BEGIN
    UPDATE site_usage SET items = items + 1, bytes = bytes + NEW.size_bytes WHERE scope = '';
  END;
--
CREATE TRIGGER site_upload_removed AFTER DELETE ON uploads BEGIN
    UPDATE site_usage SET items = items - 1, bytes = bytes - OLD.size_bytes WHERE scope = '';
  END;
--
CREATE TRIGGER site_receipt_released AFTER DELETE ON site_receipts
    WHEN EXISTS (SELECT 1 FROM site_receipts_owners WHERE id=OLD.id) BEGIN
    UPDATE site_receipts_actors SET items=items-1 WHERE actor=(SELECT actor FROM site_receipts_owners WHERE id=OLD.id);
    DELETE FROM site_receipts_actors WHERE items<=0 AND actor=(SELECT actor FROM site_receipts_owners WHERE id=OLD.id);
    DELETE FROM site_receipts_owners WHERE id=OLD.id;
  END;
--
CREATE TRIGGER site_upload_referenced BEFORE DELETE ON uploads
    WHEN NOT EXISTS (SELECT 1 FROM site_receipts_uploads WHERE object=OLD.r2_key AND started=0)
      AND EXISTS (SELECT 1 FROM rows WHERE id=OLD.id OR instr(data_json,OLD.id)>0)
    BEGIN SELECT RAISE(ABORT,'A row still references this upload'); END;
--
CREATE TRIGGER site_kv_revision_INSERT AFTER INSERT ON kv WHEN NEW.revision IS NULL OR NEW.revision LIKE 'legacy-%' BEGIN UPDATE kv SET revision='r'||lower(hex(randomblob(16))) WHERE rowid=NEW.rowid; END;
--
CREATE TRIGGER site_kv_revision_UPDATE AFTER UPDATE OF version ON kv WHEN NEW.revision IS OLD.revision BEGIN UPDATE kv SET revision='r'||lower(hex(randomblob(16))) WHERE rowid=NEW.rowid; END;
--
CREATE TRIGGER site_rows_revision_INSERT AFTER INSERT ON rows WHEN NEW.revision IS NULL OR NEW.revision LIKE 'legacy-%' BEGIN UPDATE rows SET revision='r'||lower(hex(randomblob(16))) WHERE rowid=NEW.rowid; END;
--
CREATE TRIGGER site_rows_revision_UPDATE AFTER UPDATE OF version ON rows WHEN NEW.revision IS OLD.revision BEGIN UPDATE rows SET revision='r'||lower(hex(randomblob(16))) WHERE rowid=NEW.rowid; END;
--
CREATE TRIGGER hook_requeued AFTER UPDATE OF status ON hook_deliveries
      WHEN NEW.status='queued' AND NEW.confirmed=1 BEGIN UPDATE hook_deliveries SET confirmed=0 WHERE id=NEW.id; END;
--
CREATE TRIGGER hook_archived AFTER DELETE ON hook_deliveries
      WHEN OLD.request_id IS NOT NULL AND OLD.status IN ('delivered','failed') BEGIN
        UPDATE site_receipts SET result=json_set(result,'$.final',json_object('id',OLD.id,'hook',OLD.hook,
          'status',CASE WHEN OLD.confirmed=1 THEN 'completed' ELSE OLD.status END,
          'attempts',OLD.attempts,'lastStatus',OLD.last_status,'updatedAt',OLD.updated_at)) WHERE id=OLD.request_id;
      END;
