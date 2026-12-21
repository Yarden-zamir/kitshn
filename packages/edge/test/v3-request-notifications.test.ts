import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { V3Env } from "../src/v3/worker.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { writeDevices } from "../src/v3/kernel/parity.ts";
import {
  stagePrompts,
  claimPrompts,
  nextPromptDue,
  requestMessage,
} from "../src/v3/requests/notifications.ts";
it("shares the push budget, deduplicates reevaluations and stops after resolution", async () => {
  const stub = (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
  await runInDurableObject(stub, (_, { storage }) => {
    migrateV3(storage, "activate-identity");
    const sql = storage.sql;
    sql.exec(
      `INSERT INTO request_parents VALUES ('id','ana','{"id":"id","origin":{"caller":"ana"},"expiresAt":100}',NULL,100,NULL,NULL)`,
    );
    sql.exec("INSERT INTO request_rows VALUES ('id','row','{}','secret-nonce')");
    writeDevices(
      sql,
      "bob",
      ["phone", "desktop"].map((id) => ({
        id,
        label: null,
        endpoint: "https://example.org/" + id,
        keys: { p256dh: "YQ", auth: "YQ" },
        createdAt: 1,
      })),
    );
    const change = {
      requestId: "id",
      dismiss: [],
      prompt: ["row"],
      prompts: [{ rowId: "row", nonce: "secret-nonce", leaves: ["bob"] }],
    };
    sql.exec("INSERT INTO request_rows VALUES ('id','second','{}','other-nonce')");
    change.prompts.push({ rowId: "second", nonce: "other-nonce", leaves: ["bob"] });
    change.prompt.push("second");
    stagePrompts(sql, change, 2);
    expect(nextPromptDue(sql)).toBe(2);
    expect(claimPrompts(storage, 2, 0, () => true)).toEqual([]);
    expect(() =>
      claimPrompts(storage, 2, 1, () => {
        throw Error("retry");
      }),
    ).toThrow();
    expect(claimPrompts(storage, 2, 1, () => true).map((d) => d.target.device.id)).toEqual(["phone"]);
    stagePrompts(sql, change, 3);
    expect(claimPrompts(storage, 3, 40, () => true).map((d) => d.target.device.id)).toEqual(["desktop"]);
    stagePrompts(sql, change, 4);
    expect(nextPromptDue(sql)).toBeNull();
    const dismiss = { requestId: "id", dismiss: change.prompt, prompt: [], prompts: [] };
    stagePrompts(sql, dismiss, 5);
    stagePrompts(sql, change, 6);
    expect(claimPrompts(storage, 6, 40, () => false)).toEqual([]);
    stagePrompts(sql, dismiss, 7);
    stagePrompts(sql, change, 8);
    sql.exec("UPDATE request_parents SET closed='denied',closed_at=9");
    expect(claimPrompts(storage, 9, 40, () => true)).toEqual([]);
    expect(JSON.stringify(requestMessage("id"))).not.toMatch(/bob|ana|secret-nonce/);
    expect(requestMessage("id").path).toBe("/ask/id?request=1");
  });
});
