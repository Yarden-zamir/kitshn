-- The database of a Site in use, as kitshn 3.0 left it. Never edit it.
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
CREATE TABLE site_receipts_signed_in (id INTEGER PRIMARY KEY CHECK(id = 1), day TEXT NOT NULL, writes INTEGER NOT NULL, people TEXT NOT NULL DEFAULT '{}', secret TEXT);
--
CREATE TABLE site_import_epoch (id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL);
--
INSERT INTO "cron_state" ("name","site_id","schedule","last_run_at","next_run_at") VALUES ('nightly','7407503a-d1ba-4585-bfac-34d7563022d7','30 3 * * *',NULL,1798774200000);
--
INSERT INTO "site_outbox" ("position","event","due") VALUES (1,'{"id":"c01fd4b5-6632-44e6-b8fe-696b6fbb05f9","time":1798724842086,"siteId":"7407503a-d1ba-4585-bfac-34d7563022d7","upload":{"uploadId":"3e5a52f3-c466-4ae0-81fa-73ce716e2f17","filename":"a.txt","contentType":"text/plain","sizeBytes":5},"cause":null}',1798724902093);
--
INSERT INTO "kv" ("scope","key","value_json","version","updated_at","updated_by","revision") VALUES ('p:ee862c00-e11f-4d50-809d-3d43f8235976','theme','"dark"',1,1798724842054,'ee862c00-e11f-4d50-809d-3d43f8235976','r43ddc758ca5f4fbaa0805c27deb3b007');
--
INSERT INTO "kv" ("scope","key","value_json","version","updated_at","updated_by","revision") VALUES ('p:visitor-ad3d3afb4134bf084acaeb2713ed12fd4a77ec71','theme','"dark"',1,1798724842066,'visitor-ad3d3afb4134bf084acaeb2713ed12fd4a77ec71','ra399009d10974ccfa020acb99fea92c0');
--
INSERT INTO "kv" ("scope","key","value_json","version","updated_at","updated_by","revision") VALUES ('shared','state','{"open":true}',1,1798724842075,'ee862c00-e11f-4d50-809d-3d43f8235976','r98967c9164274fba92c7e3d9965da64a');
--
INSERT INTO "hook_deliveries" ("id","site_id","hook","status","attempts","max_attempts","next_retry_at","hop","target_card","target_place","payload_json","envelope","last_status","last_error","created_by","created_at","updated_at","confirmed","request_id") VALUES ('43d9a648-df50-4ecf-afd9-6d5419963636','7407503a-d1ba-4585-bfac-34d7563022d7','tell','queued',0,5,1798725742093,0,NULL,NULL,'{"say":"held back"}','kitshn',NULL,'kitshn is paused.',NULL,1798724842092,1798724842093,0,NULL);
--
INSERT INTO "rows" ("collection","id","data_json","version","created_by","created_at","updated_at","revision") VALUES ('notes','ada018da-ff91-40df-bd21-a25e59861879','{"text":"by member","at":1}',1,'ee862c00-e11f-4d50-809d-3d43f8235976',1798724842047,1798724842047,'r362ef7468f634c09bbf5dd9d4d7a7f4c');
--
INSERT INTO "rows" ("collection","id","data_json","version","created_by","created_at","updated_at","revision") VALUES ('notes','fd33bb4b-b55a-4781-8655-092b2f5b37e5','{"text":"by stranger","at":1}',1,'visitor-ad3d3afb4134bf084acaeb2713ed12fd4a77ec71',1798724842060,1798724842060,'r691ef0e86b8e4f3c97ed51169a74a151');
--
INSERT INTO "rows" ("collection","id","data_json","version","created_by","created_at","updated_at","revision") VALUES ('notes','a1cb48c4-5bbb-493a-987c-df319d849d43','{"text":"by nobody","at":1}',1,NULL,1798724842069,1798724842069,'rb78d22e5930e4f3997960684a3437181');
--
INSERT INTO "uploads" ("id","r2_key","filename","content_type","size_bytes","created_by","created_at") VALUES ('3e5a52f3-c466-4ae0-81fa-73ce716e2f17','files/7407503a-d1ba-4585-bfac-34d7563022d7/_uploads/3e5a52f3-c466-4ae0-81fa-73ce716e2f17/a.txt','a.txt','text/plain',5,'visitor-ad3d3afb4134bf084acaeb2713ed12fd4a77ec71',1798724842082);
--
INSERT INTO "site_usage" ("scope","items","bytes") VALUES ('',1,5);
--
INSERT INTO "site_usage" ("scope","items","bytes") VALUES ('notes',3,0);
--
INSERT INTO "site_receipts_signed_in" ("id","day","writes","people","secret") VALUES (1,'2026-12-31',4,'{"visitor-ad3d3afb4134bf084acaeb2713ed12fd4a77ec71":3,"ip-FVonswQOmukacCZK":1}','OjxmBKyLkadm1NrAjh0Z3w');
--
CREATE INDEX idx_rows_col_created ON rows (collection, created_at DESC, id DESC);
--
CREATE INDEX site_receipt_expiry ON site_receipts(expires);
--
CREATE INDEX site_deep_rows ON rows (id) WHERE NOT json_valid(data_json);
--
CREATE INDEX site_deep_kv ON kv (key) WHERE NOT json_valid(value_json);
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
