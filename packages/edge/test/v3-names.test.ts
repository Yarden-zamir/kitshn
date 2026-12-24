import { beforeEach, expect, it } from "vitest";
import { NAMED_OPS } from "../../kitshn/src/v3/named-ops.testkit.ts";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { runInDurableObject } from "cloudflare:test";
import { putCard } from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import { stubAccessCerts } from "./access.ts";
import { dev, kernel, op, person } from "./worker.ts";

/**
 * The CLI sends the word of a line as an id, and looks for a card with that name only after `not-found`, or after
 * `invalid` for a word that cannot be an id. So each op answers that before it asks anybody, starts a Job or writes a
 * receipt, also for a caller who may do nothing.
 */
beforeEach(() => stubAccessCerts());

const inDb = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));
const written = () =>
  inDb((sql) => {
    const tables = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map(({ name }) => name)
      .filter((name) => /ask|job|command|receipt/.test(name));
    expect(tables).toEqual(expect.arrayContaining(["asks", "jobs"]));
    return tables.map((name) => [name, sql.exec(`SELECT COUNT(*) AS n FROM "${name}"`).one()["n"]]);
  });

it("answers not-found for a card that is not there, before anything else", async () => {
  await dev("/api/state");
  const stranger = "names@example.com";
  await person(stranger);
  await inDb((sql) =>
    putCard(
      sql,
      legacyCard({
        id: "box-names",
        kind: "place",
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        body: { name: "box" },
      }),
    ),
  );
  const before = await written();
  for (const email of [null, stranger])
    for (const [name, [input, message]] of Object.entries(NAMED_OPS)) {
      const missing = await op(name, { cardId: "nobody", ...input }, email);
      expect(missing, name).toEqual({
        ok: false,
        error: { code: "not-found", message: message(name, "nobody") },
      });
      const noId = await op(name, { cardId: "Climbing Log", ...input }, email);
      expect(["not-found", "invalid"], name).toContain(noId.error?.code);
    }
  // A store that a run takes: the machine is there.
  const store = (word: string) => op("exec.run", { cardId: "box-names", argv: ["ls"], secrets: [word] });
  expect((await store("nobody")).error).toEqual({ code: "not-found", message: "No card nobody." });
  expect((await store("Home Keys")).error?.code).toBe("invalid");
  expect(await written()).toEqual(before);
});
