import { putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";

/** A Site `site` that takes uploads, and the handler of `owner` that runs a command on the machine `studio` for each. */

export const RUN = "sort-files";
export const SAYS = `Anyone who signs in can start ${RUN} on studio, with each file that they upload.`;

export function opensToStrangers(sql: SqlStorage, owner: string): void {
  const capabilities = {
    workload: { driver: "site", hostname: "site.example.com" },
    data: { uploads: { enabled: true } },
  };
  putCard(sql, card("site", { capabilities }));
  putCard(sql, card("studio", { capabilities: { place: {} } }));
  putMember(sql, { id: "machine", kind: "leaf", verifier: "place", externalId: "studio", body: {} });
  sql.exec(
    `INSERT INTO event_subscriptions (id, owner, event_type, subject_kind, subject_id, spec, created_at, updated_at)
     VALUES ('sort', ?, 'site.uploaded', 'card', 'site', ?, 1, 1)`,
    owner,
    JSON.stringify({
      on: "site.uploaded",
      where: { subject: "site" },
      runOn: "studio",
      handler: { kind: "command", run: RUN },
    }),
  );
}
