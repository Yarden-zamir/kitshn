// What kitshn says to its owner after it came back from a copy: the answer of `copies.returned`.
import type { CardId, MemberId } from "./model.ts";

/** `waits`: closed until the first Resume. `left`: open again, and something still needs a person. */
export const RETURNED_STATES = ["waits", "left"] as const;
export type ReturnedState = (typeof RETURNED_STATES)[number];

export interface ReturnedMember {
  readonly memberId: MemberId;
  readonly name: string;
  readonly kind: "person" | "agent" | "machine" | "repository" | "token";
  readonly email: string | null;
  readonly machineId: CardId | null;
  /** Control of everything in kitshn. `asks`: each time after an approval. */
  readonly fullControl: "yes" | "asks" | "no";
}

export interface ReturnedCopy {
  readonly madeAt: number;
  readonly returnedAt: number;
  /** The kitshn that made the copy. */
  readonly from: { readonly address: string; readonly sameAccount: boolean };
  /** false: it came back without the recovery key, so nobody could check that the file is unchanged. */
  readonly checked: boolean;
  /** The name in `copies.list` of the state that this copy replaced. */
  readonly before: string | null;
  /** `added`: by the installer. */
  readonly owners: readonly {
    readonly memberId: MemberId;
    readonly email: string;
    readonly added: boolean;
  }[];
  /** Those with full control first. Empty after Resume. */
  readonly members: readonly ReturnedMember[];
  readonly machines: readonly {
    readonly cardId: CardId;
    readonly name: string;
    readonly state: "connected" | "waiting" | "connect-again";
    readonly sshAgain: boolean;
  }[];
  readonly webhooks: readonly {
    readonly cardId: CardId;
    readonly name: string;
    readonly action: string;
    readonly title: string;
  }[];
  /** An owner looked at the recovery key of this kitshn. The key of the kitshn before does not open its copies. */
  readonly keySeen: boolean;
  /** `on`: they were on in the copy, and are off now. */
  readonly combinedApprovals: "on" | "off" | "unknown";
  /** The keys that kept their name and lost their value. */
  readonly secrets: readonly {
    readonly cardId: CardId;
    readonly name: string;
    readonly keys: readonly string[];
  }[];
  /** The Sites without a file. */
  readonly sites: readonly { readonly cardId: CardId; readonly name: string }[];
  /** `unknown`: addresses in Cloudflare that the copy does not name. Empty after Resume. */
  readonly addresses: {
    readonly state: "closed" | "closing" | "unmanaged";
    readonly unknown: readonly string[];
  };
}
