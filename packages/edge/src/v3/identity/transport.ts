import { RequestResponse, RequestView } from "../../../../core/src/request-contract.ts";
import { Schema } from "effect";
import { leafIdOf } from "../db/store.ts";
import { memberGeneration, trustSettings } from "../db/identity-store.ts";
import { signedOutAt } from "../kernel/content.ts";
import type { Caller, OpOutcome } from "../kernel/op.ts";
import type { MemberId } from "@kitshn/core";
import type { SignedOut } from "../kernel/openers.ts";
import type { Evidence } from "./proof.ts";
import type { CheckChallenge } from "../plugins/signed-check.ts";
import { Sessions, type Session, type Authority, steady } from "./session.ts";

type Submission =
  | Extract<Evidence, { method: "access" }>
  | Omit<Extract<Evidence, { method: "native" }>, "verifierSession">
  | Omit<Extract<Evidence, { method: "browser" }>, "verifierSession" | "adapter">;

// Construct per authenticated action. Only the request owner resolves the frozen attempt,
// matches codes and records evidence atomically. No session or proof reference crosses HTTP.
export interface RequestActions {
  /**
   * `before`: how the request had ended, or null when this closed it. `undo`: how what it does is undone. `ends`: all
   * that this signed out, except the login that says it.
   */
  disown(requestId: string): {
    name: string;
    ended: boolean;
    here: boolean;
    ends: SignedOut;
    before: RequestView["state"] | null;
    undo: NonNullable<RequestView["decision"]>["undo"] | undefined;
    others: number;
  };
  /** Closes the open requests of this person that these logins sent, and says how many. */
  endRequests(logins: readonly string[]): number;
  answer(response: RequestResponse): boolean;
  answerRequirements(
    response: RequestResponse,
  ): readonly { id: string; maxAgeMs: number }[] | null | undefined;
  issueProof(
    response: RequestResponse,
    method: "access" | { keyId: string },
    requirement?: string,
  ): { nonce: string; expires: number };
  submitProof(
    response: RequestResponse,
    nonce: string,
    evidence: Submission,
    requirement?: string,
  ): Promise<void>;
  signedChallenge(response: RequestResponse, providerId: string): CheckChallenge | null | undefined;
  attest(response: RequestResponse, providerId: string, jwt: string): Promise<boolean>;
}
export interface RequestTransport {
  prepare?(): Promise<void>;
  deliveries?(budget: number): ReturnType<typeof import("../requests/notifications.ts").claimPrompts>;
  sharing?(actor: Session, path: string, body: unknown): Promise<unknown>;
  list(actor: Session, opened?: string): readonly RequestView[];
  /**
   * What the page of each request shows this Member, for many requests at once. null: they may not open it. It writes
   * nothing. `session`: the login that reads, when it is known.
   */
  shown?(member: MemberId, session: string | null): ((id: string) => RequestView | null) | null;
  actions(actor: Session): RequestActions;
  nextDue(): number | null;
  sweep(): void;
}

export interface IdentityBindings extends Omit<Authority, "person" | "trustVersion"> {
  runtime?: import("./runtime.ts").RuntimePolicy;
  // Persistent incarnation, replaced even when the very same member ID and email return.
  generation?(member: string): string | null;
  requests?(sessions: Sessions): RequestTransport;
  authorizeKey?(actor: Session, action: "register" | "revoke", keyId: string): boolean;
  dispatch?(
    sessions: Sessions,
    actor: Session,
    caller: Caller,
    name: string,
    input: unknown,
    body: ReadableStream<Uint8Array> | null,
    requestId: string | undefined,
    parentId?: string,
  ): Promise<OpOutcome>;
}

export function transport(storage: DurableObjectStorage, bindings: IdentityBindings) {
  const sql = storage.sql;
  const sessions = new Sessions(storage, {
    ...bindings,
    passkeyPolicyConfirmed: () => bindings.passkeyPolicyConfirmed(),
    person(email, issued) {
      if (issued < signedOutAt(sql)) return null;
      const member = leafIdOf(sql, "person", email);
      const generation =
        member && (bindings.generation ? bindings.generation(member) : memberGeneration(sql, member));
      return member && generation ? { member, generation } : null;
    },
    trustVersion() {
      const revision = trustSettings(sql).revision;
      steady(revision !== "legacy");
      return revision;
    },
  });
  return { sessions, bindings, requests: bindings.requests?.(sessions) };
}
export type Transport = ReturnType<typeof transport>;
export const decodeResponse = Schema.decodeUnknownSync(RequestResponse, { onExcessProperty: "error" });
export const decodeViews = Schema.decodeUnknownSync(Schema.Array(RequestView), { onExcessProperty: "error" });

export const identityTag = "kitshn:identity";
export function invalidate(ctx: DurableObjectState, runtime: Transport | null, notify = true) {
  for (const socket of ctx.getWebSockets(identityTag)) {
    try {
      const id: unknown = socket.deserializeAttachment();
      steady(runtime && typeof id === "string");
      runtime.sessions.current(id);
      if (notify) socket.send('{"type":"changed"}');
    } catch {
      socket.close(4001, "Reconnect");
    }
  }
}
