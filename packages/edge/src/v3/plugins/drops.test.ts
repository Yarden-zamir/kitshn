import { EVERYONE_MEMBER_ID, type MemberId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { opButtonOpProblem } from "@kitshn/core/active-site";
import { MAX_DROP_BYTES } from "kitshn/beam";
import { PluginError } from "./contract.ts";
import { dropOfflineOp, type DropQueue } from "./drops.ts";
import { filesPlugin, type Bucket } from "./files.ts";
import { createRegistry } from "./registry.ts";
import { cardsOf } from "./testkit.ts";

// The bytes path (`FixedLengthStream`, `DigestStream`) runs in workerd: test/v3-drops.test.ts. These are the refusals
// that come before any byte.

const bucket: Bucket = {
  put: () => Promise.reject(new Error("no byte reaches R2")),
  delete: async () => {},
  list: async () => ({ objects: [], truncated: false }),
};
const queue: DropQueue = {
  reserve: () => {
    throw new Error("no slot is reserved");
  },
  commit: () => false,
  forget: () => {},
  senderOf: () => "x",
  wake: () => {},
};
const cards = cardsOf(
  { id: "box", capabilities: { place: {} } },
  { id: "place-edge", capabilities: { place: {} } },
  { id: "site", capabilities: { workload: { driver: "site", hostname: null } } },
);
const input = { cardId: "box", filename: "a.txt", size: 1, sha256: "0".repeat(64) };

async function refusal(caller: { memberId: string; preview: boolean }, raw: Record<string, unknown>) {
  const registry = createRegistry([filesPlugin({ bucket, cards, drops: queue })]);
  try {
    await registry.run(registry.prepare("files.drop_offline", raw), {
      caller: { ...caller, memberId: caller.memberId as MemberId },
      now: 0,
      body: new Response("x").body,
    });
  } catch (error) {
    if (error instanceof PluginError) return [error.code, error.message];
    throw error;
  }
  return null;
}

const person = { memberId: "ana", preview: false };

describe("files.drop_offline", () => {
  it("needs use on the machine, and is off without a queue", () => {
    const op = dropOfflineOp(bucket, cards, queue);
    expect(op.requires({ cardId: "box" })).toEqual([{ targetKind: "card", targetId: "box", level: "use" }]);
    const registry = createRegistry([filesPlugin({ bucket, cards })]);
    expect(registry.ops.has("files.drop_offline")).toBe(false);
  });

  it("refuses everyone, a pull request run, a card that is no machine and a bad name before any byte", async () => {
    expect(await refusal({ memberId: EVERYONE_MEMBER_ID, preview: false }, input)).toEqual([
      "refused",
      expect.any(String),
    ]);
    expect(await refusal({ memberId: "ci", preview: true }, input)).toEqual(["refused", expect.any(String)]);
    expect(await refusal(person, { ...input, cardId: "site" })).toEqual([
      "invalid",
      expect.stringContaining("site"),
    ]);
    // place-edge is a place with no daemon: a file queued for it would wait in R2 for ever.
    expect(await refusal(person, { ...input, cardId: "place-edge" })).toEqual([
      "invalid",
      expect.stringContaining("no machine"),
    ]);
    expect(await refusal(person, { ...input, cardId: "nope" })).toEqual(["not-found", expect.any(String)]);
    expect(await refusal(person, { ...input, filename: ".env" })).toEqual([
      "invalid",
      expect.stringContaining("dot"),
    ]);
  });

  it("caps the size at 100 MB and the expiry at 1h to 14d", async () => {
    for (const raw of [
      { ...input, size: MAX_DROP_BYTES + 1 },
      { ...input, size: -1 },
      { ...input, ttlSeconds: 3599 },
      { ...input, ttlSeconds: 14 * 86_400 + 1 },
      { ...input, sha256: "A".repeat(64) },
    ])
      expect((await refusal(person, raw))?.[0], JSON.stringify(raw)).toBe("invalid");
  });

  it("is never an Active Site op button", () => {
    expect(opButtonOpProblem("files.drop_offline")).not.toBeNull();
  });
});
