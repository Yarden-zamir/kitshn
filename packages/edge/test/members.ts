import { membersOf } from "../src/v3/db/store.ts";

/** What `member.set` sends so that exactly these are in a group. */
export const exactly = (sql: SqlStorage, memberId: string, ids: readonly string[]) => {
  const inside = membersOf(sql, memberId);
  return {
    add: ids.filter((id) => !inside.includes(id)),
    remove: inside.filter((id) => !ids.includes(id)),
  };
};
