// What somebody changes on the map, as a page holds it, and the ordinary call for it, which they review and then send.
import type { MemberId } from "@kitshn/core";

export interface Confirmed {
  readonly state: "committed" | "pending" | "stale";
  /** The request that asks for it. */
  readonly parent: string;
  readonly wireId?: string;
  readonly error?: { readonly code: string; readonly message: string };
}
/** A share that comes, changes or goes, or the settings for verification. */
export interface Edit {
  readonly viewer: MemberId;
  readonly revision: string;
  readonly wires?: readonly { readonly id: string; readonly delete?: true }[];
  readonly trust?: { readonly defaultAgeMs: number; readonly providers: readonly { readonly id: string }[] };
}
/** The call for it. Issuers of signed checks are named only where the edit has some. */
export function callFor(sql: SqlStorage, { wires, trust }: Pick<Edit, "wires" | "trust">) {
  if (trust) {
    const { defaultAgeMs, providers } = trust;
    return {
      op: "verification.set",
      input: { defaultAgeMs, ...(providers.length > 0 && { trust: providers }) },
    };
  }
  const { id, ...share } = wires![0]!;
  if (share.delete) return { op: "wire.delete", input: { wireId: id } };
  const there = sql.exec("SELECT 1 FROM wires WHERE id=?", id).toArray().length > 0;
  return { op: "wire.set", input: { ...share, wireId: there ? id : null } };
}
const isEdit = (body: unknown): body is Edit =>
  typeof body === "object" && body !== null && ("wires" in body || "trust" in body);
/** What goes to `sharing/review` for an edit. Any other body stays as it is. */
export const reviewOf = (sql: SqlStorage, body: unknown) =>
  isEdit(body) ? { viewer: body.viewer, call: callFor(sql, body) } : body;
/** The answer with the edit that it is about, for `confirmed`. */
export const withEdit = (answer: object, body: unknown) =>
  isEdit(body) && "reviewKey" in answer ? { ...answer, proposal: body } : answer;

export async function confirmed(
  sql: SqlStorage,
  review: unknown,
  send: (name: string, body: object) => Promise<Response>,
): Promise<Confirmed> {
  const { proposal, reviewKey } = review as { readonly proposal?: Edit; readonly reviewKey: string };
  if (!proposal) return review as Confirmed;
  const { op: name, input } = callFor(sql, proposal);
  const reviewedWire = { viewerId: proposal.viewer, review: { reviewKey } };
  const answer = await (
    await send(name, { input, reviewedWire })
  ).json<{ ok: boolean; askId?: string; error?: Confirmed["error"]; data?: { wireId?: string } }>();
  const parent = answer.askId ?? "";
  if (answer.ok)
    return { state: "committed", parent, ...(answer.data?.wireId && { wireId: answer.data.wireId }) };
  return parent !== "" ? { state: "pending", parent } : { state: "stale", parent, error: answer.error! };
}
