// The third time that somebody asks for the same thing, its request offers a share for a while (`identity/offer.ts` of the
// Worker): this caller, this card and this operation. The person gives it like any other share, and reads it before.
import {
  ANY_COMMAND,
  canonicalJson,
  isRecord,
  wantWords,
  type RequestView,
  type WireId,
} from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useHold } from "../lib/reload.ts";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import type { IdentityReview, IdentitySharing, Proposal } from "./identity-sharing.ts";
import { Decision } from "./Decision.tsx";
import { reasonFor, Refusal } from "./identity.ts";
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
/** An offer, and the moment of the map that it is for. */
type Made = Offer & { readonly revision: string };
/** What the person reads before they give the share. */
type Review = IdentityReview & { readonly endsAt: number };

const MINUTE = 60_000;
const TIMES = {
  "15m": { label: "15 min", ms: 15 * MINUTE },
  "1h": { label: "1 hour", ms: 60 * MINUTE },
  "24h": { label: "24 hours", ms: 24 * 60 * MINUTE },
} as const;
type Time = keyof typeof TIMES;
/** What a share covers besides this one request, when that is whatever the caller sends next. null: its words say all. */
function anyOf({ op, command }: RequestView): { what: string; can: string } | null {
  if (Object.hasOwn(ANY_COMMAND, op)) return { what: "command", can: ANY_COMMAND[op]! };
  // A service comes with a command of its own, so it is more than its files.
  if (command && !op.startsWith("action."))
    return command.query
      ? { what: "query", can: "run any query on" }
      : { what: "command", can: ANY_COMMAND["exec.run"]! };
  // Not by the name of the plugin: `service.stop` and `cf-app.logs` publish nothing.
  return wantWords(op, { kind: "card" }) === wantWords("release.deploy", { kind: "card" })
    ? { what: "files", can: "publish any files to" }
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
    readonly offer: Made;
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

/** All that the person decides on, to compare it. */
const readOfShare = ({ scope }: Made, { effects, endsAt }: Review) =>
  canonicalJson({ scope, effects, endsAt });

function Give(props: {
  readonly offer: Made;
  readonly request: RequestView;
  readonly source: ForAWhile;
  readonly onClose: () => void;
  readonly onDone: (notice: string) => void;
}) {
  const { request, source, onClose, onDone } = props;
  const [offer, setOffer] = useState(props.offer);
  const names = namesOf(request);
  const [who, target] = [plain(names.caller), plain(names.target)];
  const any = anyOf(request);
  const [time, setTime] = useState<Time>(any ? "15m" : "1h");
  const [review, setReview] = useState<Review | null>(null);
  /** What is not as the person read it when they pressed Share. */
  const [news, setNews] = useState<readonly string[]>([]);
  const [round, setRound] = useState(0);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  useHold(busy);
  // One ID for one share, so a lost answer never makes two.
  const requestId = useRef(crypto.randomUUID());
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);

  async function look(offer: Made, until: number): Promise<Review> {
    const endsAt = Math.min(until, offer.expiresAt);
    const share = source.share(offer.revision);
    const wire = { ...offer.scope, id: requestId.current as WireId, endsAt };
    // The Worker reads the whole share again.
    const proposal = {
      viewer: share.viewer,
      revision: offer.revision,
      requestId: requestId.current,
      wires: [wire],
    };
    return { ...(await share.review(proposal as unknown as Proposal)), endsAt };
  }
  /** A newer offer, if kitshn refused this one only because the map changed. Such a refusal changed nothing. */
  async function newer(refused: unknown, offer: Made) {
    const fresh =
      refused instanceof Refusal && refused.reason === "changed" ? await offerOf(source, request.id) : null;
    if (!fresh || fresh.revision === offer.revision) throw refused;
    return fresh;
  }

  useEffect(() => {
    let gone = false;
    setReview(null);
    setNews([]);
    setNotice("");
    const until = Date.now() + TIMES[time].ms;
    async function first() {
      try {
        return { offer, review: await look(offer, until) };
      } catch (error) {
        const fresh = await newer(error, offer);
        return { offer: fresh, review: await look(fresh, until) };
      }
    }
    first().then(
      (now) => {
        if (gone) return;
        setOffer(now.offer);
        setReview(now.review);
      },
      (error: unknown) => {
        if (!gone)
          setNotice(reasonFor(error, "Could not check this share. Close this and open the request again."));
      },
    );
    return () => void (gone = true);
  }, [time]);
  const endsAt = review?.endsAt ?? Math.min(Date.now() + TIMES[time].ms, offer.expiresAt);
  const until = clock(endsAt);
  const later = request.caller.startsWith("repo:")
    ? ["That counts for each later run of any workflow on its trusted branches and tags."]
    : [];
  const words = `${who} can ${any ? any.can : canDo(request.op)} ${target}`;
  const others = request.rows.filter((row) => row.kind === "approval" && !row.actions.includes("approve"));

  async function give() {
    if (!review || busy) return;
    setBusy(true);
    setNotice("");
    const commit = async ({ revision }: Made, shown: Review) => {
      const { endsAt: _, ...read } = shown;
      const share = source.share(revision);
      const state = await share.commit(read);
      // The answer got lost, or the share itself needs a passkey first.
      return state === "pending" ? share.status(requestId.current) : state;
    };
    try {
      let state;
      try {
        state = await commit(offer, review);
      } catch (error) {
        // Once more with the same press, as long as the share is what the person read.
        const fresh = await newer(error, offer);
        const now = await look(fresh, review.endsAt);
        // The request changed or ended meanwhile, and the page went with it.
        if (!here.current) return;
        if (readOfShare(fresh, now) !== readOfShare(offer, review)) {
          setRound(round + 1);
          setOffer(fresh);
          setReview(now);
          setNews([
            ...now.effects.filter((each) => !review.effects.includes(each)).map((each) => "New: " + each),
            ...review.effects
              .filter((each) => !now.effects.includes(each))
              .map((each) => "No longer: " + each),
          ]);
          return setNotice("Access changed, and nothing is shared yet. Read this again before you share it.");
        }
        state = await commit(fresh, now);
      }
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
      // Another share than the person read is read from its start, and its buttons rest first.
      key={round}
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
                  ...later,
                ],
              },
            ]
          : []
      }
      changes={[
        ...news.map(plain),
        ...(any ? [] : [`${words} until ${until}, as often as needed.`, ...later]),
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
