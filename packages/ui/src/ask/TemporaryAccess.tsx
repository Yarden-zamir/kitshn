import { refusalIn } from "@kitshn/core/client";
import { reasonFor, Refusal, SignedOut } from "./identity.ts";
import { Icon } from "../primitives/Icons.tsx";
import { useEffect, useRef, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { useRequestClock } from "./RequestPrompt.tsx";
import { RequestText } from "./RequestText.tsx";
import { useHold } from "../lib/reload.ts";
import { whenVisible } from "../lib/visible.ts";

type Entry = { id: string; label: string; expiresAt: number };
type List = {
  revision: string;
  writable: boolean;
  grants: Entry[];
  suggestions: (Entry & { count: number })[];
};
type Change = { id: string; revision: string; endsAt: number | null; requestId: string };
type Review = { change: Change; binding: string; effects: string[]; retry: boolean };
type Props = {
  account: { origin: string; member: string; installation: string; id?: string };
  send: (input: object) => Promise<Record<string, unknown>>;
  changed: () => void;
  subscribe?: (refresh: () => void) => () => void;
  snapshot?: unknown;
};
function valid(ok: unknown): asserts ok {
  if (!ok) throw Error("Temporary access unavailable");
}
const text = (value: unknown) => typeof value === "string" && !!value.trim();
const entry = (v: Entry) => text(v.id) && text(v.label) && Number.isSafeInteger(v.expiresAt);
const until = (ms: number) => new Date(ms).toLocaleString();

export function TemporaryAccess(props: Props) {
  const {
    account: { origin, installation, member, id },
  } = props;
  const scope = "kitshn.temporary.v1." + JSON.stringify([origin, installation, member, id]);
  const [open, setOpen] = useState(false);
  return (
    <div className="request-inbox">
      <Button aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="clock" /> Temporary access
      </Button>
      {open && <Panel key={scope} {...props} scope={scope} />}
    </div>
  );
}

function Panel({ account, send, changed, scope, subscribe, snapshot }: Props & { scope: string }) {
  const now = useRequestClock();
  const [threshold, setThreshold] = useState(() => {
    try {
      return localStorage.getItem(scope) === "off" ? "off" : localStorage.getItem(scope) === "2" ? "2" : "3";
    } catch {
      return "3";
    }
  });
  const [list, setList] = useState<List>();
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [notice, message] = useState("");
  const [pending, setPending] = useState(false);
  useHold(review !== undefined);
  const generation = useRef(0);
  const committing = useRef(false);
  const key = scope + ".pending";
  const call = (action: string, input: object = {}) =>
    send({ ...input, action, viewer: account.member, installation: account.installation });
  async function preview(change: Change, token: number, expected?: string) {
    const { binding, effects } = await call("review", change);
    valid(
      typeof binding === "string" &&
        text(binding) &&
        Array.isArray(effects) &&
        effects.length &&
        effects.every(text),
    );
    if (token !== generation.current) return;
    if (expected !== undefined && binding !== expected) throw Error("Review changed");
    setReview({ change, binding, effects, retry: expected !== undefined });
  }
  async function refresh() {
    if (committing.current) return;
    const token = ++generation.current;
    setBusy(true);
    setReview(undefined);
    setList(undefined);
    try {
      const saved = localStorage.getItem(key);
      setPending(!!saved);
      if (saved) {
        const { change, binding } = JSON.parse(saved) as Pick<Review, "change" | "binding">;
        valid(text(change.requestId) && text(binding));
        const status = await call("status", { requestId: change.requestId });
        if (token !== generation.current) return;
        if (status.state === "pending") {
          message(
            status.ready === true
              ? "Requirements met. Review the same change again."
              : "Waiting for approval or verification. Check the inbox.",
          );
          if (status.ready === true) await preview(change, token, binding);
          return;
        }
        valid(status.state === "committed" || status.state === "stale");
        valid(localStorage.getItem(key) === saved);
        localStorage.removeItem(key);
        setPending(false);
        message(
          status.state === "committed"
            ? "Map change saved. External access may still be updating."
            : "No current receipt. Check access before starting another review.",
        );
      }
      const data = (await call("list")) as unknown as List;
      valid(
        text(data.revision) &&
          typeof data.writable === "boolean" &&
          data.grants.every(entry) &&
          data.suggestions.every((v) => entry(v) && Number.isInteger(v.count) && v.count >= 2),
      );
      if (token === generation.current) setList(data);
    } catch (error) {
      if (token === generation.current)
        message(reasonFor(error, "Could not confirm temporary access. Refresh to check the current state."));
    } finally {
      if (token === generation.current) setBusy(false);
    }
  }
  useEffect(() => {
    const load = () => void refresh();
    const unseen = whenVisible(load);
    const unsubscribe = subscribe?.(unseen.run);
    window.addEventListener("focus", load);
    window.addEventListener("online", unseen.run);
    load();
    return () => {
      generation.current++;
      unsubscribe?.();
      unseen.cancel();
      window.removeEventListener("focus", load);
      window.removeEventListener("online", unseen.run);
    };
  }, [scope, subscribe, snapshot]);
  async function start(item: Entry, grant: boolean) {
    if (!list || busy) return;
    const token = ++generation.current;
    setBusy(true);
    message("");
    try {
      await preview(
        {
          revision: list.revision,
          id: item.id,
          requestId: crypto.randomUUID(),
          endsAt: grant ? item.expiresAt : null,
        },
        token,
      );
    } catch (error) {
      if (token === generation.current)
        message(reasonFor(error, "Could not review this change. Check your connection and try again."));
    } finally {
      if (token === generation.current) setBusy(false);
    }
  }
  async function confirm() {
    if (!review || busy || committing.current) return;
    committing.current = true;
    const token = ++generation.current;
    const { change, binding, retry } = review;
    setBusy(true);
    setReview(undefined);
    setPending(true);
    message("");
    let reason: string | null = null;
    try {
      const saved = JSON.stringify({ change, binding });
      valid(retry ? localStorage.getItem(key) === saved : !localStorage.getItem(key));
      if (retry) {
        const status = await call("status", { requestId: change.requestId });
        valid(
          token === generation.current &&
            status.state === "pending" &&
            status.ready === true &&
            localStorage.getItem(key) === saved,
        );
      } else localStorage.setItem(key, saved);
      reason = refusalIn(await call("commit", { ...change, binding }));
    } catch (error) {
      reason = reasonFor(error, "") || null;
      if (error instanceof Refusal && !(error instanceof SignedOut)) localStorage.removeItem(key);
      if (reason === null) message("Change unconfirmed. Checking the receipt.");
    } finally {
      committing.current = false;
      changed();
      await refresh();
      // The receipt says only that nothing changed. The reason of kitshn says why.
      if (reason !== null) message(reason);
    }
  }
  return (
    <div className="request-account">
      {notice && <div role="status">{notice}</div>}
      {busy ? (
        <span role="status">Checking temporary access…</span>
      ) : review ? (
        <>
          <strong>{review.change.endsAt === null ? "Revoke this Wire?" : "Grant temporary access?"}</strong>
          {review.change.endsAt !== null && (
            <p>
              Until {until(review.change.endsAt)}, this Member can repeat the operation with different inputs
              without this approval.
            </p>
          )}
          <ul>
            {review.effects.map((effect, i) => (
              <li key={i}>
                <RequestText value={effect} />
              </li>
            ))}
          </ul>
          <div className="request-actions">
            {!pending && <Button onClick={() => setReview(undefined)}>Cancel</Button>}
            <Button
              disabled={review.change.endsAt !== null && review.change.endsAt <= now}
              variant={review.change.endsAt === null ? "danger" : "primary"}
              onClick={() => void confirm()}
            >
              {review.change.endsAt === null ? "Revoke Wire" : "Grant access"}
            </Button>
          </div>
        </>
      ) : list ? (
        <>
          <strong>Active Wires</strong>
          {!list.writable && <small>Sharing changes are unavailable.</small>}
          {!list.grants.some((g) => g.expiresAt > now) && <small>No active temporary Wires.</small>}
          {list.grants
            .filter((g) => g.expiresAt > now)
            .map((g) => (
              <div key={g.id} className="request-row">
                <RequestText value={g.label} />
                <small>Until {until(g.expiresAt)}</small>
                <Button disabled={!list.writable} onClick={() => void start(g, false)}>
                  Review revocation
                </Button>
              </div>
            ))}
          <strong>Suggest after this many approvals</strong>
          <Segmented
            label="Approvals on this device"
            options={[
              { value: "off", label: "Off" },
              { value: "2", label: "2" },
              { value: "3", label: "3" },
            ]}
            value={threshold}
            onChange={(value) => {
              try {
                localStorage.setItem(scope, value);
                setThreshold(value);
              } catch {
                message("Could not save this preference.");
              }
            }}
          />
          <small>
            Counts requests you approved that ran in the last 24 hours, among the latest 128 closed requests.
            Suggestions never grant access.
          </small>
          {list.suggestions
            .filter((g) => g.expiresAt > now && g.count >= Number(threshold))
            .map((g) => (
              <div key={g.id} className="request-row">
                <RequestText value={g.label} />
                <small>
                  {g.count} approvals · Until {until(g.expiresAt)}
                </small>
                <Button onClick={() => void start(g, true)}>Review temporary grant</Button>
              </div>
            ))}
        </>
      ) : null}
      {!busy && (
        <Button size="sm" onClick={() => void refresh()}>
          {pending ? "Check result" : "Refresh access"}
        </Button>
      )}
    </div>
  );
}
