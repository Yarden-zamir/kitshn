import { RequestResponse, RequestView } from "../../../../core/src/request-contract.ts";
import { Schema } from "effect";
import { leafIdOf } from "../db/store.ts";
import { memberGeneration, trustSettings, type TrustSettings } from "../db/identity-store.ts";
import { signedOutAt } from "../kernel/content.ts";
import type { Caller, OpOutcome } from "../kernel/op.ts";
import type { MemberId, OpInput, PolicyWire } from "@kitshn/core";
import type { SignedOut } from "../kernel/openers.ts";
import type { Looks, Reviewed, ReviewedCall } from "../sharing/adapter.ts";
import type { PastPage } from "../requests/past.ts";
import type { Evidence } from "./proof.ts";
import type { CheckChallenge } from "../plugins/signed-check.ts";
import { passkeyTrustedFrom } from "./passkey-trust.ts";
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
    /** Of a request that kitshn keeps only for its page: the Job that it started, and how it ran. */
    past?: Pick<PastPage, "job" | "ran">;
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
/** What an answer of this person still has to prove. */
export interface Need {
  readonly rowId: string;
  readonly action: "approve" | "deny";
  readonly requirements: readonly { readonly id: string; readonly maxAgeMs: number }[];
}
export interface RequestTransport {
  /** `ahead`: starts the look at the passkey login, and does not wait for it. */
  prepare?(ahead?: boolean): Promise<void>;
  deliveries?(budget: number): ReturnType<typeof import("../requests/notifications.ts").claimPrompts>;
  sharing?(actor: Session, path: string, body: unknown, looks?: Looks): Promise<unknown>;
  /** Refuses a share whose conditions nobody could meet, or that names what this Member does not see. */
  checkConditions?(
    member: MemberId,
    wire: PolicyWire,
    /** `session`: the login of the call. What its passkey showed counts too. `asked`: people approved exactly this share. */
    by: { readonly session: string | null; readonly asked: boolean },
  ): void;
  /** The settings for verification after this change, or why nobody can change them like this. */
  checkTrust?(change: OpInput<"verification.set">): TrustSettings;
  /** Whether this Member would get the same review now, and `call` does what it says. A part of what it binds, they do not see. */
  readsSame?(
    member: MemberId,
    review: unknown,
    askKey: Uint8Array,
    call: Reviewed,
    session: string | null,
  ): boolean;
  /** `opened`: these too, when they are over. `needs` hears what each answer that this person can give has to prove. */
  list(
    actor: Session,
    opened?: readonly string[],
    needs?: (requestId: string, need: Need) => void,
  ): readonly RequestView[];
  /**
   * What the page of each request shows this Member, for many requests at once. null: they may not open it. It writes
   * nothing. `session`: the login that reads, when it is known.
   */
  shown?(member: MemberId, session: string | null): ((id: string) => RequestView | null) | null;
  /** Whether this person may open the page of this request now. */
  opens?(actor: Session, id: string): boolean;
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
  /** Whom a call of this person would ask (`whomAsked`). It writes nothing. */
  looks?(sessions: Sessions, actor: Session, call: ReviewedCall): ReturnType<Looks>;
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

export function transport(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  bindings: IdentityBindings,
) {
  const sql = storage.sql;
  const sessions = new Sessions(storage, {
    ...bindings,
    passkeyPolicyConfirmed: () => bindings.passkeyPolicyConfirmed(),
    passkeyTrustedFrom: () => passkeyTrustedFrom(sql),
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
/** What the socket of an open Inbox keeps, also while this object sleeps: its login, and the requests that it shows. */
interface InboxSocket {
  readonly session: string;
  /** The start of each ID. Two that start alike only make an Inbox read once more. `all`: too many to keep. */
  readonly shown: readonly string[] | "all";
}
const short = (id: string) => id.slice(0, 8);
/** Cloudflare keeps 16,384 bytes for a socket, and this takes a fifth of it. More than 256 requests are never open. */
const SHOWN_MAX = 300;
function inboxSocket(socket: WebSocket): InboxSocket {
  const kept: unknown = socket.deserializeAttachment();
  // An older kitshn kept only the login.
  return typeof kept === "string" ? { session: kept, shown: [] } : (kept as InboxSocket);
}
export function openInbox(ctx: DurableObjectState, socket: WebSocket, session: string) {
  ctx.acceptWebSocket(socket, [identityTag]);
  socket.serializeAttachment({ session, shown: [] } satisfies InboxSocket);
}
/** The Inbox of this login read its list. It hears of these requests from now on, also when one stops being for it. */
export function inboxShows(ctx: DurableObjectState, session: string, shown: readonly string[]) {
  const kept = shown.length > SHOWN_MAX ? "all" : shown.map(short);
  for (const socket of ctx.getWebSockets(identityTag))
    try {
      if (inboxSocket(socket).session !== session) continue;
      try {
        socket.serializeAttachment({ session, shown: kept } satisfies InboxSocket);
      } catch (error) {
        console.error("v3 an open Inbox hears of every request now", error);
        socket.serializeAttachment({ session, shown: "all" } satisfies InboxSocket);
      }
    } catch (error) {
      // The person reads their list, whatever becomes of the socket.
      console.error("v3 an open Inbox does not know what it shows", error);
    }
}
/** The page joins several of these into one look. A page of an older kitshn reads each as a change of a request. */
const MAP_CHANGED = '{"type":"changed","map":true}';
/** What changed: the map, for everybody, or some requests, and what only some people have, such as their devices. */
export type Changed = "map" | { readonly requests: readonly string[]; readonly members: readonly string[] };

/**
 * Closes each open Inbox whose login ended, and tells the others to read again if it is about them. A request that changed
 * is about an Inbox that shows it, or whose person may open its page. Nobody else hears that something happened.
 */
export function invalidate(ctx: DurableObjectState, runtime: Transport | null, changed: Changed = "map") {
  for (const socket of ctx.getWebSockets(identityTag)) {
    try {
      const { session, shown } = inboxSocket(socket);
      steady(runtime && typeof session === "string");
      const actor = runtime.sessions.current(session);
      if (
        changed === "map" ||
        changed.members.includes(actor.member) ||
        changed.requests.some(
          (id) => shown === "all" || shown.includes(short(id)) || opens(runtime, actor, id),
        )
      )
        socket.send(changed === "map" ? MAP_CHANGED : '{"type":"changed"}');
    } catch {
      socket.close(4001, "Reconnect");
    }
  }
}
function opens(runtime: Transport, actor: Session, id: string) {
  try {
    return runtime.requests?.opens?.(actor, id) === true;
  } catch (error) {
    // Its Inbox shows it at the next read, if it can.
    console.error(`v3 no Inbox told of the request ${id}`, error);
    return false;
  }
}
