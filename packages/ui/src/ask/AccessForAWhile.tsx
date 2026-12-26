// The third time that somebody asks for the same thing, its request offers a share for a while (`offerFor` of the Worker,
// identity/temporary.ts): this caller, this card and this operation. The person reads what it gives before they give it.
import { refusalIn, wantWords, type RequestView } from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useHold } from "../lib/reload.ts";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Decision } from "./Decision.tsx";
import { reasonFor } from "./identity.ts";
import { namesOf } from "./RequestPrompt.tsx";
import { plain } from "./RequestText.tsx";

type Send = (body: object) => Promise<Record<string, unknown>>;
interface Offer {
  readonly id: string;
  readonly count: number;
  readonly expiresAt: number;
}
interface Account {
  readonly member: string;
  readonly installation: string;
}

const MINUTE = 60_000;
const TIMES = {
  "15m": { label: "15 min", ms: 15 * MINUTE },
  "1h": { label: "1 hour", ms: 60 * MINUTE },
  "24h": { label: "24 hours", ms: 24 * 60 * MINUTE },
} as const;
type Time = keyof typeof TIMES;
/** A share for one of these covers whatever the caller sends next. */
const ANY: Readonly<Record<string, string>> = { "exec.run": "command", "action.run": "Action" };

const clock = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    ...(at - Date.now() > 12 * 60 * MINUTE ? { weekday: "short" } : {}),
    hour: "numeric",
    minute: "2-digit",
  });
const ordinal = (count: number) => (count === 3 ? "third" : `${count}th`);
const isOffer = (value: unknown): value is Offer =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "id") === "string";

/** `note`: under the buttons of the request. `page`: in place of the request, once somebody wants to give the share. */
export function useAccessForAWhile(
  account: Account,
  send: Send | undefined,
  request: RequestView | undefined,
  /** The share is there, or waits for others: what to say on the request. */
  onDone: (notice: string) => void,
): { readonly note: ReactNode; readonly page: ReactNode } {
  const [offer, setOffer] = useState<
    (Offer & { readonly request: string; readonly revision: string }) | null
  >(null);
  const [open, setOpen] = useState(false);
  const mine = request?.state === "pending" && request.rows.some((row) => row.actions.includes("approve"));
  const id = mine ? request.id : null;
  const call = (action: string, body: object) =>
    send!({ ...body, action, viewer: account.member, installation: account.installation });
  useEffect(() => {
    setOffer(null);
    setOpen(false);
    if (id === null || !send) return;
    let gone = false;
    // Without an offer the request is as always, so a failed look says nothing.
    call("offer", { request: id }).then(
      ({ offer, revision }) => {
        if (!gone && isOffer(offer) && typeof revision === "string")
          setOffer({ ...offer, request: id, revision });
      },
      () => {},
    );
    return () => void (gone = true);
  }, [id, send]);
  if (!offer || !request || offer.request !== request.id) return { note: null, page: null };
  return {
    note: (
      <div className="decision-again">
        <span className="muted">Asked for the {ordinal(offer.count)} time today.</span>
        <Button size="sm" onClick={() => setOpen(true)}>
          Give access for a while…
        </Button>
      </div>
    ),
    page: open ? (
      <Give
        key={offer.id}
        offer={offer}
        request={request}
        call={call}
        onClose={() => setOpen(false)}
        onDone={(notice) => {
          setOpen(false);
          setOffer(null);
          onDone(notice);
        }}
      />
    ) : null,
  };
}

function Give(props: {
  readonly offer: Offer & { readonly request: string; readonly revision: string };
  readonly request: RequestView;
  readonly call: (action: string, body: object) => Promise<Record<string, unknown>>;
  readonly onClose: () => void;
  readonly onDone: (notice: string) => void;
}) {
  const { offer, request, call, onClose, onDone } = props;
  const names = namesOf(request);
  const [who, target] = [plain(names.caller), plain(names.target)];
  const any = ANY[request.op];
  const [time, setTime] = useState<Time>(request.op === "exec.run" ? "15m" : "1h");
  const [review, setReview] = useState<{
    binding: string;
    effects: string[];
    change: object;
    endsAt: number;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  useHold(busy);
  // One ID for one share, so a lost answer never makes two.
  const requestId = useRef(crypto.randomUUID());
  useEffect(() => {
    let gone = false;
    setReview(null);
    const endsAt = Math.min(Date.now() + TIMES[time].ms, offer.expiresAt);
    const change = {
      request: offer.request,
      requestId: requestId.current,
      id: offer.id,
      revision: offer.revision,
      endsAt,
    };
    call("review", change).then(
      ({ binding, effects }) => {
        if (gone) return;
        if (typeof binding === "string" && Array.isArray(effects))
          setReview({ binding, effects: effects.map(String), change, endsAt });
        else setNotice("kitshn cannot give this share now. Close this and open the request again.");
      },
      (error: unknown) => {
        if (!gone) setNotice(reasonFor(error, "Could not check this share. Check your connection."));
      },
    );
    return () => void (gone = true);
  }, [time]);
  const endsAt = review?.endsAt ?? Math.min(Date.now() + TIMES[time].ms, offer.expiresAt);
  const until = clock(endsAt);
  const words = `${who} can ${any ? `run any ${any} on` : wantWords(request.op, { kind: "card" })} ${target}`;
  const others = request.rows.filter((row) => row.kind === "approval" && !row.actions.includes("approve"));

  async function give() {
    if (!review || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const answer = await call("commit", { ...review.change, binding: review.binding });
      const refused = refusalIn(answer);
      if (refused) return setNotice(refused);
      const { state } = answer;
      if (state !== "committed" && state !== "pending") throw new Error("Unknown answer");
      onDone(
        state === "committed"
          ? `Shared until ${until}. ${who} can send it again now.`
          : "This share needs an approval too. It waits in the Inbox.",
      );
    } catch (error) {
      const status = await call("status", { requestId: requestId.current }).catch(() => null);
      if (status?.["state"] === "committed")
        return onDone(`Shared until ${until}. ${who} can send it again now.`);
      setNotice(reasonFor(error, "kitshn did not answer. You can press again: it never shares twice."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Decision
      arriving
      who={{ id: request.caller, name: who, from: "gets access" }}
      onClose={onClose}
      title="Give access for a while"
      pills={null}
      musts={
        any
          ? [
              {
                title: `Any ${any}`,
                icon: "warn",
                tone: "coral",
                lines: [`${words}, not only this one, until ${until}.`],
              },
            ]
          : []
      }
      changes={[
        ...(any ? [] : [`${words} until ${until}, as often as needed.`]),
        ...(others.length
          ? [
              `You are not asked again until then. ${new Intl.ListFormat("en").format(others.map(({ label }) => plain(label)))} still ${others.length === 1 ? "approves" : "approve"} each time.`,
            ]
          : ["Nobody is asked again until then."]),
        `It shows in the access list of ${target}, and you can end it there at any time.`,
      ]}
      details={
        review && (
          <ul className="decision-changes" aria-label="What kitshn changes">
            {review.effects.map((effect) => (
              <li key={effect}>{plain(effect)}</li>
            ))}
          </ul>
        )
      }
      countsLabel="Ends by itself after"
      counts={
        <Segmented
          label="Ends by itself after"
          value={time}
          disabled={busy}
          onChange={setTime}
          options={(Object.keys(TIMES) as Time[]).map((value) => ({ value, label: TIMES[value].label }))}
        />
      }
      notice={notice && <div role="alert">{notice}</div>}
      actions={[
        { label: "Cancel", run: onClose, disabled: busy },
        {
          label: `Share for ${TIMES[time].label}`,
          variant: "primary",
          needsReading: true,
          disabled: busy || review === null,
          run: () => void give(),
        },
      ]}
    />
  );
}
