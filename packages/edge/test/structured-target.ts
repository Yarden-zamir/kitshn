import { REQUEST_ID } from "@kitshn/core";

export type StructuredEdit = {
  destination: string;
  definitionRevision: string;
  expectedRevision: string;
  body: unknown;
  requestId: string;
};

type CartSync = "synced" | "failed";
type Saved = { ok: true; plan: "saved"; revision: string; cartSync: CartSync };
export type EditResult = Saved | { ok: false; error: "unsupported" | "invalid" | "conflict" | "replay" };

function parseSet(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  if (Reflect.ownKeys(body).length !== 2 || !Object.hasOwn(body, "item") || !Object.hasOwn(body, "quantity"))
    return;
  const { item, quantity } = body as Record<string, unknown>;
  if (typeof item !== "string" || item.length > 80 || !item.trim()) return;
  if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 0 || quantity > 999) return;
  return { item, quantity };
}

/** One opted-in Action. Only a successful conditional set triggers a cart item sync. */
export function groceriesTarget(destination = "groceries", definitionRevision = "v1") {
  const plan = new Map<string, number>();
  const cart = new Map<string, number>();
  const receipts = new Map<string, { digest: string; result: Saved }>();
  let revision = 0;
  let syncAttempts = 0;
  const supports = (name: string, version: string) =>
    target.enabled && name === destination && version === definitionRevision;

  const target = {
    enabled: true,
    failSync: false,
    supports,
    read(item: string) {
      return { quantity: plan.get(item) ?? 0, revision: String(revision) };
    },
    cartQuantity: (item: string) => cart.get(item) ?? 0,
    get effects() {
      return { saves: revision, syncAttempts };
    },
    async edit(input: StructuredEdit): Promise<EditResult> {
      const { destination, definitionRevision, expectedRevision, requestId } = input;
      const set = parseSet(input.body);
      if (
        !set ||
        Reflect.ownKeys(input).length !== 5 ||
        typeof requestId !== "string" ||
        !REQUEST_ID.test(requestId) ||
        typeof expectedRevision !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(expectedRevision)
      )
        return { ok: false, error: "invalid" };
      const bytes = new TextEncoder().encode(
        JSON.stringify([destination, definitionRevision, expectedRevision, set]),
      );
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(",");

      // No await between the capability check, compare-and-set and recording the outcome.
      if (!supports(destination, definitionRevision)) return { ok: false, error: "unsupported" };
      const previous = receipts.get(requestId);
      if (previous)
        return previous.digest === digest ? { ...previous.result } : { ok: false, error: "replay" };
      if (String(revision) !== expectedRevision) return { ok: false, error: "conflict" };

      plan.set(set.item, set.quantity);
      revision++;
      syncAttempts++;
      if (!target.failSync) cart.set(set.item, set.quantity);
      const result: Saved = {
        ok: true,
        plan: "saved",
        revision: String(revision),
        cartSync: target.failSync ? "failed" : "synced",
      };
      receipts.set(requestId, { digest, result });
      return { ...result };
    },
  };
  return target;
}
