// Sends what somebody read in a review of the map: the ordinary call for it, as the page and the command line do.
import type { MemberId } from "@kitshn/core";

export interface Confirmed {
  readonly state: "committed" | "pending" | "stale";
  /** The request that asks for it. */
  readonly parent: string;
  readonly wireId?: string;
  readonly error?: { readonly code: string; readonly message: string };
}
interface Read {
  readonly proposal: {
    readonly viewer: MemberId;
    readonly wires?: readonly { readonly id: string; readonly delete?: true }[];
    readonly trust?: {
      readonly defaultAgeMs: number;
      readonly providers: readonly { readonly id: string }[];
    };
  };
  readonly reviewKey: string;
}
export async function confirmed(
  sql: SqlStorage,
  review: unknown,
  send: (name: string, body: object) => Promise<Response>,
): Promise<Confirmed> {
  const { proposal, reviewKey } = review as Read;
  if (!proposal) return review as Confirmed;
  const [wire] = proposal.wires ?? [];
  const there = !!wire && sql.exec("SELECT 1 FROM wires WHERE id=?", wire.id).toArray().length > 0;
  const { id, ...share } = wire ?? { id: "" };
  const { defaultAgeMs, providers } = proposal.trust ?? { defaultAgeMs: 0, providers: [] };
  const had = JSON.parse(
    sql.exec<{ providers: string }>("SELECT providers FROM trust_settings").toArray()[0]?.providers ?? "[]",
  ) as { id: string }[];
  const remove = had.flatMap(({ id }) => (providers.some((each) => each.id === id) ? [] : [id]));
  const [name, input] = !wire
    ? ["verification.set", { defaultAgeMs, trust: providers, remove }]
    : wire.delete
      ? ["wire.delete", { wireId: id }]
      : ["wire.set", { ...share, wireId: there ? id : null }];
  const reviewedWire = { viewerId: proposal.viewer, review: { proposal, reviewKey } };
  const answer = await (
    await send(name as string, { input, reviewedWire })
  ).json<{ ok: boolean; askId?: string; error?: Confirmed["error"]; data?: { wireId?: string } }>();
  const parent = answer.askId ?? "";
  if (answer.ok)
    return { state: "committed", parent, ...(answer.data?.wireId && { wireId: answer.data.wireId }) };
  return parent !== "" ? { state: "pending", parent } : { state: "stale", parent, error: answer.error! };
}
