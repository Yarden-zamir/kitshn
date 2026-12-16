// The account slots of a card with the `accounts` capability: each slot that its owner configured, its live state
// from the issues that the machine's account manager reports (`card-issue`), Sign in through the guided login
// (AccountsLoginModal.tsx) and Log out (`accounts.logout`). The panel never reads a token: the machine keeps it.
import {
  capabilityConfig,
  type Card,
  type CardId,
  type CardIssue,
  type Graph,
  type MemberId,
  type SessionGrant,
} from "@kitshn/core/client";
import { lazy, Suspense, useState } from "react";
import { isRecord } from "../lib/kernel.ts";
import { pluginData, PluginOpRefused } from "../lib/plugin-op.ts";
import { callPluginOpWithPasskey } from "../lib/op-passkey.ts";
import type { PluginOpResult } from "../lib/op.ts";
import type { SessionHandlers } from "../lib/session.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { cardFace } from "../rooms/face.ts";
import { cardOpGate } from "../rooms/impact.ts";
import "./accounts.css";

const AccountsLoginModal = lazy(() => import("./AccountsLoginModal.tsx"));

/** `accounts.login` answers a Session Pass; `accounts.logout` removes the local login of one slot. */
export const ACCOUNTS_LOGIN_OP = "accounts.login";
export const ACCOUNTS_LOGOUT_OP = "accounts.logout";

/** The ops of the `accounts` capability. `login` answers the Pass of the guided login Session. */
export interface AccountsSource {
  /** `key`: the thumbprint of the page's Session key. Always through the passkey route: the edge wants a fresh one. */
  readonly login: (cardId: CardId, slotId: string, key: string) => Promise<PluginOpResult>;
  readonly logout: (cardId: CardId, slotId: string) => Promise<void>;
  /** Where the guided login opens its Session; the Worker relay when missing. The demo fakes it. */
  readonly transport?: LoginTransport;
}

/** The Session of a guided login: the page's key thumbprint, and a Session with a stdin that the page writes. */
export interface LoginTransport {
  readonly thumbprint: () => Promise<string>;
  readonly open: (
    grant: SessionGrant,
    handlers: SessionHandlers,
    stdin: AsyncIterable<Uint8Array>,
  ) => () => void;
}

export const httpAccounts: AccountsSource = {
  login: (cardId, slotId, key) =>
    callPluginOpWithPasskey(ACCOUNTS_LOGIN_OP, { cardId, slotId, key }, null, {
      passkey: true,
      interactive: true,
    }),
  async logout(cardId, slotId) {
    pluginData(await callPluginOpWithPasskey(ACCOUNTS_LOGOUT_OP, { cardId, slotId }));
  },
};

export interface AccountSlot {
  readonly id: string;
  readonly provider: string;
  readonly label: string;
  readonly required: boolean;
  readonly staleAfterDays: number | null;
}

/** The `accounts` config as the map reads it. The Worker decoded it on `accounts.configure`; a bad entry drops. */
export interface AccountsView {
  readonly slots: readonly AccountSlot[];
  /** The `external:<plugin>` op that runs the guided login, or null: the card has no remote Sign in. */
  readonly loginOp: string | null;
  /** The https origins that the owner approved for sign-in links. */
  readonly authOrigins: readonly string[];
}

export function accountsOf(card: Card): AccountsView {
  const config = capabilityConfig(card, "accounts") ?? {};
  const slots = Array.isArray(config["slots"]) ? config["slots"] : [];
  const origins = config["authOrigins"];
  return {
    slots: slots.flatMap((slot): AccountSlot[] =>
      isRecord(slot) &&
      typeof slot.id === "string" &&
      typeof slot.provider === "string" &&
      typeof slot.label === "string"
        ? [
            {
              id: slot.id,
              provider: slot.provider,
              label: slot.label,
              required: slot.required === true,
              staleAfterDays: typeof slot.staleAfterDays === "number" ? slot.staleAfterDays : null,
            },
          ]
        : [],
    ),
    loginOp: typeof config["loginOp"] === "string" ? config["loginOp"] : null,
    authOrigins: Array.isArray(origins)
      ? origins.filter((each): each is string => typeof each === "string")
      : [],
  };
}

export type SlotState = "ready" | "logged_out" | "error" | "stale" | "expiring" | "unknown";

/** Worst first: the state that a slot shows when its manager reports several issues. */
const STATE_ORDER: readonly SlotState[] = ["logged_out", "error", "stale", "expiring"];

export const SLOT_STATE: Readonly<Record<SlotState, { readonly label: string; readonly tone: TagTone }>> = {
  ready: { label: "Ready", tone: "green" },
  logged_out: { label: "Needs sign-in", tone: "coral" },
  error: { label: "Error", tone: "coral" },
  stale: { label: "Stale", tone: "warning" },
  expiring: { label: "Expiring", tone: "warning" },
  unknown: { label: "Not reported", tone: "stone" },
};

/**
 * The state of one slot from the active issues of its card. `known` is false when the Worker sends no issues at all
 * (before protocol 4.6): then no slot reads as ready, since nothing says so. A card-wide `accounts.*` issue (with no
 * `slotId`) also applies to every slot so none reads as ready while the manager is broken.
 */
export function slotState(slotId: string, issues: readonly CardIssue[], known: boolean): SlotState {
  const kinds = new Set(
    issues
      .filter(
        (issue) =>
          issue.slotId === slotId || (issue.slotId === undefined && issue.kind.startsWith("accounts.")),
      )
      .map((issue) => issue.kind.replace(/^accounts\./, "")),
  );
  return STATE_ORDER.find((state) => kinds.has(state)) ?? (known ? "ready" : "unknown");
}

export interface AccountsPanelProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly source?: AccountsSource | undefined;
  readonly issues: readonly CardIssue[];
  readonly issuesKnown: boolean;
}

export function AccountsPanel({
  card,
  graph,
  viewer,
  now,
  source = httpAccounts,
  issues,
  issuesKnown,
}: AccountsPanelProps) {
  const view = accountsOf(card);
  const [signIn, setSignIn] = useState<AccountSlot | null>(null);
  const [logout, setLogout] = useState<AccountSlot | null>(null);
  const [busy, setBusy] = useState(false);
  const [logoutAlert, setLogoutAlert] = useState<string | null>(null);
  const loginGate = cardOpGate(graph, viewer, card, "control", ACCOUNTS_LOGIN_OP, now);
  const logoutGate = cardOpGate(graph, viewer, card, "control", ACCOUNTS_LOGOUT_OP, now);
  const host = card.placeId === null ? undefined : graph.cards.get(card.placeId);
  const machineName = host === undefined ? "its machine" : cardFace(host).title;
  const cardWideIssues = issues.filter(
    (issue) => issue.slotId === undefined && issue.kind.startsWith("accounts."),
  );

  const openLogout = (slot: AccountSlot) => {
    setLogoutAlert(null);
    setLogout(slot);
  };

  const closeLogout = () => {
    setLogoutAlert(null);
    setLogout(null);
  };

  const runLogout = async (slot: AccountSlot) => {
    setBusy(true);
    setLogoutAlert(null);
    try {
      await source.logout(card.id, slot.id);
      setLogout(null);
    } catch (error) {
      setLogoutAlert(
        error instanceof PluginOpRefused || error instanceof Error ? error.message : String(error),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="accounts" aria-label={`Accounts of ${cardFace(card).title}`} role="group">
      {cardWideIssues.map((issue) => (
        <p key={issue.kind} className="matrix-alert" role="alert">
          {issue.detail ?? `${machineName} reported ${issue.kind}.`}
        </p>
      ))}
      {view.slots.length === 0 ? (
        <p className="muted">No account slots yet. An owner adds them with accounts.configure.</p>
      ) : (
        <ul className="accounts-slots">
          {view.slots.map((slot) => {
            const state = slotState(slot.id, issues, issuesKnown);
            return (
              <li key={slot.id} className="accounts-slot" aria-label={`${slot.label} account`}>
                <div className="accounts-slot-head">
                  <strong>{slot.label}</strong>
                  <span className="muted mono">{slot.provider}</span>
                  {slot.required && <Tag tone="accent">Required</Tag>}
                  <span className="grow" />
                  <Tag tone={SLOT_STATE[state].tone}>{SLOT_STATE[state].label}</Tag>
                </div>
                {view.loginOp !== null && (
                  <div className="accounts-slot-actions">
                    <Button
                      size="sm"
                      variant={state === "logged_out" || state === "stale" ? "primary" : "default"}
                      disabled={loginGate.kind === "deny"}
                      onClick={() => setSignIn(slot)}
                    >
                      Sign in
                    </Button>
                    <Button
                      size="sm"
                      disabled={logoutGate.kind === "deny" || busy}
                      onClick={() => openLogout(slot)}
                    >
                      Log out
                    </Button>
                    <GateTag gate={loginGate} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {view.loginOp === null && view.slots.length > 0 && (
        <p className="muted">
          This card names no login op, so sign in on {machineName} with its account manager.
        </p>
      )}
      {signIn !== null && (
        <Suspense fallback={null}>
          <AccountsLoginModal
            card={card}
            slot={signIn}
            machineName={machineName}
            authOrigins={view.authOrigins}
            source={source}
            onClose={() => setSignIn(null)}
          />
        </Suspense>
      )}
      <Dialog
        open={logout !== null}
        busy={busy}
        onClose={closeLogout}
        heading={logout === null ? "" : `Log out ${logout.label}?`}
        footer={
          <>
            <Button onClick={closeLogout}>Keep it</Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => logout !== null && void runLogout(logout)}
            >
              {busy ? "Logging out…" : "Log out"}
            </Button>
          </>
        }
      >
        <p>
          {machineName} deletes its local login for this slot. Apps that use it fail until someone signs in
          again.
        </p>
        {logoutAlert !== null && (
          <p className="matrix-alert" role="alert">
            {logoutAlert}
          </p>
        )}
      </Dialog>
    </div>
  );
}
