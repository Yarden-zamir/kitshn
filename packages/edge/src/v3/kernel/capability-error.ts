/** An expected refusal of a capability write; op.ts turns it into an `invalid` answer. It imports nothing, so `changes.ts` can. */
export class CapabilityError extends Error {
  override readonly name = "CapabilityError";
}
