// Before releases, the first upload of a file card could go to a key of its own below `site-files/<card>/`. The row in
// `site_file_publications` is the only record of that key, so the file stays online until a release takes its place.
export const siteFilePrefix = (cardId: string) => `site-files/${cardId}/`;

export function publishedKey(sql: SqlStorage, cardId: string, key: string) {
  const row = sql
    .exec<{ active: string | null }>(
      "SELECT active FROM site_file_publications WHERE card_id=? AND logical_key=?",
      cardId,
      key,
    )
    .toArray()[0];
  return row?.active ?? key;
}

export const forgetPublished = (sql: SqlStorage, cardId: string) =>
  sql.exec("DELETE FROM site_file_publications WHERE card_id=?", cardId);
