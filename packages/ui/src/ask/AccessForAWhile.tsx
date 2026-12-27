// The third time that somebody asks for the same thing, its request offers a share for a while (`identity/offer.ts` of the
// Worker): this caller, this card and this operation. The person gives it like any other share, and reads it before.
import { isRecord, wantWords, type RequestView, type WireId } from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useHold } from "../lib/reload.ts";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import type { IdentityReview, IdentitySharing, Proposal } from "./identity-sharing.ts";
import { Decision } from "./Decision.tsx";
import { reasonFor } from "./identity.ts";
import { namesOf, readOf } from "./RequestPrompt.tsx";
import { plain } from "./RequestText.tsx";

export interface ForAWhile {
  readonly offer: (request: string) => Promise<Record<string, unknown>>;
  /** The way of every share, for the map that the offer was made from. */
  readonly share: (revision: string) => Pick<IdentitySharing, "viewer" | "review" | "commit" | "status">;
}
interface Offer {
  readonly count: number;
  readonly expiresAt: number;
  /** The share without its ID and its end. */
  readonly scope: object;
}

const MINUTE = 60_000;
const TIMES = {
  "15m": { label: "15 min", ms: 15 * MINUTE },
  "1h": { label: "1 hour", ms: 60 * MINUTE },
  "24h": { label: "24 hours", ms: 24 * 60 * MINUTE },
} as const;
type Time = keyof typeof TIMES;
/** What a share covers besides this one request, when that is whatever the caller sends next. null: its words say all. */
function anyOf({ op, command, caller }: RequestView): { what: string; can: string; more?: string } | null {
  const more = caller.startsWith("repo:") && {
    more: "That counts for each later run of any workflow on its trusted branches and tags.",
  };
  // A service comes with a command of its own, so it is more than its files.
  if (command && !op.startsWith("action."))
    return command.query
      ? { what: "query", can: "run any query on", ...more }
      : { what: "command", can: "run any command on", ...more };
  // Not by the name of the plugin: `service.stop` and `cf-app.logs` publish nothing.
  return wantWords(op, { kind: "card" }) === wantWords("release.deploy", { kind: "card" })
    ? { what: "files", can: "publish any files to", ...more }
    : null;
}
/** The words name the one Action, because another one of the card still asks. */
const canDo = (op: string) =>
  op.startsWith("action.")
    ? `run the Action ${op.slice("action.".length)} of`
    : wantWords(op, { kind: "card" });

const clock = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    ...(at - Date.now() > 12 * 60 * MINUTE ? { weekday: "short" } : {}),
    hour: "numeric",
    minute: "2-digit",
  });
const ordinal = (count: number) => (count === 3 ? "third" : `${count}th`);
const isOffer = (value: unknown): value is Offer =>
  isRecord(value) &&
  Number.isInteger(value["count"]) &&
  Number.isInteger(value["expiresAt"]) &&
  isRecord(value["scope"]);

/** Without an offer the request is as always, so a failed read says nothing. */
const offerOf = (source: ForAWhile, request: string) =>
  source.offer(request).then(
    ({ offer, revision }) => (isOffer(offer) && typeof revision === "string" ? { ...offer, revision } : null),
    () => null,
  );

/** `note`: under the buttons of the request. `page`: in place of the request, once somebody wants to give the share. */
export function useAccessForAWhile(
  source: ForAWhile | undefined,
  request: RequestView | undefined,
  /** The share is there, or waits for others: what to say on the request. */
  onDone: (notice: string) => void,
): { readonly note: ReactNode; readonly page: ReactNode } {
  const mine = request?.state === "pending" && request.rows.some((row) => row.actions.includes("approve"));
  /** The request as it was when kitshn made the offer. Another version of it gets another offer. */
  const about = mine ? readOf(request) : null;
  const [state, setState] = useState<{
    readonly about: string;
    readonly source: ForAWhile;
    readonly offer: Offer & { readonly revision: string };
    readonly page: "closed" | "opening" | "open";
  } | null>(null);
  useEffect(() => {
    setState(null);
    if (about === null || !request || !source) return;
    let gone = false;
    void offerOf(source, request.id).then((offer) => {
      if (!gone) setState(offer && { about, source, offer, page: "closed" });
    });
    return () => void (gone = true);
  }, [about, source]);
  if (!state || !request || state.about !== about || state.source !== source)
    return { note: null, page: null };
  const { offer, page } = state;
  /** Each change of the map makes an offer too old, so the page starts from a new one. */
  async function open(before: NonNullable<typeof state>) {
    const opening = { ...before, page: "opening" } as const;
    setState(opening);
    const offer = await offerOf(before.source, request!.id);
    // Without a new one the check of the share says what is wrong with the old one.
    setState((now) => (now === opening ? { ...opening, offer: offer ?? opening.offer, page: "open" } : now));
  }
  return {
    note: (
      <div className="decision-again">
        <span className="muted">Asked for the {ordinal(offer.count)} time today.</span>
        <Button size="sm" disabled={page === "opening"} onClick={() => void open(state)}>
          Give access for a while…
        </Button>
      </div>
    ),
    page:
      page === "open" ? (
        <Give
          offer={offer}
          request={request}
          source={source}
          onClose={() => setState({ ...state, page: "closed" })}
          onDone={(notice) => {
            setState(null);
            onDone(notice);
          }}
        />
      ) : null,
  };
}

function Give(props: {
  readonly offer: Offer & { readonly revision: string };
  readonly request: RequestView;
  readonly source: ForAWhile;
  readonly onClose: () => void;
  readonly onDone: (notice: string) => void;
}) {
  const { offer, request, source, onClose, onDone } = props;
  const names = namesOf(request);
  const [who, target] = [plain(names.caller), plain(names.target)];
  const any = anyOf(request);
  const [time, setTime] = useState<Time>(any ? "15m" : "1h");
  const [review, setReview] = useState<(IdentityReview & { readonly endsAt: number }) | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  useHold(busy);
  const [share] = useState(() => source.share(offer.revision));
  // One ID for one share, so a lost answer never makes two.
  const requestId = useRef(crypto.randomUUID());
  useEffect(() => {
    let gone = false;
    setReview(null);
    const endsAt = Math.min(Date.now() + TIMES[time].ms, offer.expiresAt);
    const { viewer } = share;
    const wire = { ...offer.scope, id: requestId.current as WireId, endsAt };
    // The Worker reads the whole share again.
    const proposal = { viewer, revision: offer.revision, requestId: requestId.current, wires: [wire] };
    share.review(proposal as unknown as Proposal).then(
      (review) => !gone && setReview({ ...review, endsAt }),
      (error: unknown) => {
        if (!gone)
          setNotice(reasonFor(error, "Could not check this share. Close this and open the request again."));
      },
    );
    return () => void (gone = true);
  }, [time]);
  const endsAt = review?.endsAt ?? Math.min(Date.now() + TIMES[time].ms, offer.expiresAt);
  const until = clock(endsAt);
  const words = `${who} can ${any ? any.can : canDo(request.op)} ${target}`;
  const others = request.rows.filter((row) => row.kind === "approval" && !row.actions.includes("approve"));

  async function give() {
    if (!review || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const { endsAt: _, ...read } = review;
      let state = await share.commit(read);
      // The answer got lost, or the share itself needs a passkey first.
      if (state === "pending") state = await share.status(requestId.current);
      if (state === "stale") return setNotice("Access changed. Close this and open the request again.");
      onDone(
        state === "committed"
          ? `Shared until ${until}. ${who} can send it again now.`
          : "Not shared yet: kitshn wants one more step from you, or it did not answer. Go on in the Inbox of the map.",
      );
    } catch (error) {
      setNotice(reasonFor(error, "Could not share this. Close this and open the request again."));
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
                title: `Any ${any.what}`,
                icon: "warn",
                tone: "coral",
                lines: [
                  `${words}, not only ${any.what === "files" ? "these" : "this one"}, until ${until}.`,
                  ...(any.more ? [any.more] : []),
                ],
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
          // The share of the caller can end before the time that the person picked.
          label: endsAt < offer.expiresAt ? `Share for ${TIMES[time].label}` : `Share until ${until}`,
          variant: "primary",
          needsReading: true,
          disabled: busy || review === null,
          run: () => void give(),
        },
      ]}
    />
  );
}
