import { there } from "./there.ts";

// What a person said, for as long as it counts and not for as long as History goes back: what somebody said no to
// (`deploys/a-no-holds`, kernel/noes.ts), and that a person turned combined approvals on.
// `app` starts with the number of the repository at GitHub. A no holds for that number and not for a Member: the next run
// of a repository brings its Member back, also under a new name.
// The word `shares` in `asked` is a yes without the shares of the app (`noteShares`).
export const APP_NOES = `CREATE TABLE IF NOT EXISTS app_noes (
    app TEXT NOT NULL, asked TEXT NOT NULL,
    caller TEXT NOT NULL,
    request TEXT NOT NULL, by_member TEXT, at INTEGER NOT NULL, text TEXT NOT NULL,
    PRIMARY KEY (app,asked)
  ) STRICT, WITHOUT ROWID`;

const NO_TABLE = `NOT ${there("app_noes")}`;
const INTO = "INSERT OR REPLACE INTO app_noes(app,asked,caller,request,by_member,at,text)";
/** The last word on each question counts: a yes, or a later request that is open, takes the place of a no. */
const LAST = "row_number() OVER (PARTITION BY app,asked ORDER BY made DESC, ord DESC)=1 AS last";
// A request to one person does not say when somebody answered, so its own time stands there.
const FROM_ONE = `${INTO}
  SELECT app,asked,caller,id,by_member,at,substr(app,instr(app,':')+1) FROM (SELECT *, ${LAST} FROM (
    SELECT id, caller, state, created_at AS made, rowid AS ord, json_extract(spec,'$.app') AS app,
      json_extract(spec,'$.newApp.asked') AS asked, json_extract(spec,'$.answer.by') AS by_member,
      coalesce(json_extract(spec,'$.answer.at'),created_at) AS at
    FROM asks WHERE json_extract(spec,'$.newApp.owner')=1 AND json_type(spec,'$.answer')='object'))
  WHERE last AND state='denied' AND app IS NOT NULL AND asked IS NOT NULL`;
const FROM_SEVERAL = `${INTO}
  SELECT app,asked,caller,id,by_member,at,substr(app,instr(app,':')+1) FROM (SELECT *, ${LAST} FROM (
    SELECT p.id, p.caller, p.closed, p.expires_at AS made, p.rowid AS ord,
      json_extract(r.projection,'$.newApp.key') AS app, json_extract(r.projection,'$.newApp.asked') AS asked,
      (SELECT json_extract(decision,'$.leaf') FROM request_answers WHERE parent=p.id
        AND json_extract(decision,'$.action')='deny') AS by_member,
      p.closed_at AS at
    FROM request_parents p JOIN request_operation_refs r ON r.parent=p.id
    WHERE json_type(r.projection,'$.newApp')='object' AND (p.closed IS NULL OR p.closed IN ('denied','consumed'))))
  WHERE last AND closed='denied'`;
/** A yes ends every no to the app, whatever it asked for and in whichever way somebody answered. */
const YES_TO_ONE = `DELETE FROM app_noes WHERE EXISTS (SELECT 1 FROM asks
  WHERE (state='approved' OR (json_extract(spec,'$.endedByPause') AND json_type(spec,'$.answer')='object'))
  AND json_extract(spec,'$.app')=app_noes.app AND coalesce(json_extract(spec,'$.answer.at'),created_at)>app_noes.at)`;
const YES_TO_SEVERAL = `DELETE FROM app_noes WHERE EXISTS (SELECT 1 FROM request_parents p
  JOIN request_operation_refs r ON r.parent=p.id
  WHERE p.closed='consumed' AND json_extract(r.projection,'$.newApp.key')=app_noes.app AND p.closed_at>app_noes.at)`;
/**
 * Who turned combined approvals on stood only in History, and an owner can shorten that now. So the yes of a person goes
 * where the no of one stands (`NO_MOVE_KEY`), once. It counts when an older copy of kitshn comes back.
 */
const YES_OF_A_PERSON = `INSERT OR IGNORE INTO meta(key,value) SELECT 'identity-stays-off','0'
  WHERE (SELECT json_extract(value,'$.state') FROM meta WHERE key='identity-switch')='on'
    AND (SELECT member FROM changes WHERE summary='Turned on combined approvals and trusted devices'
      ORDER BY id DESC LIMIT 1)<>'kitshn'`;
/** Before the table is there, so it runs once: a no that ended later must not come back with an update. */
export const FIRST_NOES = [
  {
    when: `SELECT 1 WHERE ${there("request_operation_refs")} AND ${NO_TABLE}`,
    run: [APP_NOES, FROM_ONE, FROM_SEVERAL, YES_TO_ONE, YES_TO_SEVERAL, YES_OF_A_PERSON],
  },
  { when: `SELECT 1 WHERE ${NO_TABLE}`, run: [APP_NOES, FROM_ONE, YES_TO_ONE, YES_OF_A_PERSON] },
] as const;
