// What an owner said no to (`deploys/a-no-holds`, kernel/noes.ts).
export const APP_NOES = `CREATE TABLE IF NOT EXISTS app_noes (
    app TEXT NOT NULL, asked TEXT NOT NULL,
    caller TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    request TEXT NOT NULL, by_member TEXT, at INTEGER NOT NULL, text TEXT NOT NULL,
    run TEXT NOT NULL, attempt INTEGER NOT NULL,
    PRIMARY KEY (app,asked)
  ) STRICT, WITHOUT ROWID`;

const NO_TABLE = "NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_noes')";
const INTO = "INSERT OR REPLACE INTO app_noes(app,asked,caller,request,by_member,at,text,run,attempt)";
/** The last word on each question counts: a yes, or a later request that is open, takes the place of a no. */
const LAST = "row_number() OVER (PARTITION BY app,asked ORDER BY made DESC, ord DESC)=1 AS last";
// A request to one person does not say when somebody answered, so its own time stands there.
const FROM_ONE = `${INTO}
  SELECT app,asked,caller,id,by_member,at,text,run,attempt FROM (SELECT *, ${LAST} FROM (
    SELECT id, caller, state, created_at AS made, rowid AS ord, json_extract(spec,'$.app') AS app,
      json_extract(spec,'$.newApp.asked') AS asked, json_extract(spec,'$.answer.by') AS by_member,
      coalesce(json_extract(spec,'$.answer.at'),created_at) AS at, json_extract(spec,'$.newApp.text') AS text,
      json_extract(spec,'$.repoRun.runId') AS run, coalesce(json_extract(spec,'$.repoRun.attempt'),1) AS attempt
    FROM asks WHERE json_extract(spec,'$.newApp.owner')=1 AND json_type(spec,'$.answer')='object'))
  WHERE last AND state='denied' AND app IS NOT NULL AND asked IS NOT NULL AND run IS NOT NULL AND text IS NOT NULL
    AND caller IN (SELECT id FROM members)`;
const FROM_SEVERAL = `${INTO}
  SELECT app,asked,caller,id,by_member,at,text,run,attempt FROM (SELECT *, ${LAST} FROM (
    SELECT p.id, p.caller, p.closed, p.expires_at AS made, p.rowid AS ord,
      json_extract(r.projection,'$.newApp.key') AS app, json_extract(r.projection,'$.newApp.asked') AS asked,
      (SELECT json_extract(decision,'$.leaf') FROM request_answers WHERE parent=p.id
        AND json_extract(decision,'$.action')='deny') AS by_member,
      p.closed_at AS at, json_extract(r.projection,'$.review.spec.text') AS text,
      json_extract(r.projection,'$.newApp.runId') AS run,
      coalesce(json_extract(r.projection,'$.newApp.attempt'),1) AS attempt
    FROM request_parents p JOIN request_operation_refs r ON r.parent=p.id
    WHERE json_type(r.projection,'$.newApp')='object' AND (p.closed IS NULL OR p.closed IN ('denied','consumed'))))
  WHERE last AND closed='denied' AND run IS NOT NULL AND text IS NOT NULL AND caller IN (SELECT id FROM members)`;
/** Before the table is there, so it runs once: a no that ended later must not come back with an update. */
export const FIRST_NOES = [
  {
    when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_operation_refs' AND ${NO_TABLE}`,
    run: [APP_NOES, FROM_ONE, FROM_SEVERAL],
  },
  { when: `SELECT 1 WHERE ${NO_TABLE}`, run: [APP_NOES, FROM_ONE] },
] as const;
