// "Earlier data" on the page of an app: go back to an earlier time, Undo, and the work that came back with the old
// data (#674). The Worker owns the steps (`kernel/site-go-back.ts`), so this shows its record and nothing else.
import type { CardId } from "@kitshn/core/client";
import { useEffect, useState, type ReactNode } from "react";
import { fullTime, plural } from "../lib/format.ts";
import type { ReadCall } from "../lib/plugin-op.ts";
import { whenVisible } from "../lib/visible.ts";
import { Locked, messageOf, useLoad, when } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import type { SiteChange, SitesSource, WaitingWork } from "../viewers/active-site.ts";
import "./site-time.css";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const POLL_MS = 1_500;
const CLOSED: Partial<Record<SiteChange["state"], string>> = {
  closing: "The app finishes the calls that are out.",
  restoring: "The data of that time comes back.",
  checking: "kitshn checks the data.",
  reopening: "The app opens again with the data that it had.",
};

type Props = {
  readonly cardId: CardId;
  readonly sites: SitesSource;
  readonly viewer: string;
  readonly liveTick: number;
  readonly now: number;
};

export function SiteTime({ cardId, sites, viewer, liveTick, now }: Props) {
  const [asking, setAsking] = useState<"back" | "undo" | null>(null);
  const { state, reload, unlock, why } = useLoad(
    async (call: ReadCall) => {
      const time = await sites.time(cardId, call);
      const waits = time.last !== null && CLOSED[time.last.state] === undefined;
      return { ...time, waiting: waits ? await sites.waiting(cardId, call) : [] };
    },
    `${viewer}/${cardId}`,
    liveTick,
  );
  const last = state.status === "ready" ? state.data.last : null;
  const closed = last !== null && CLOSED[last.state] !== undefined;
  useEffect(() => {
    if (!closed) return;
    const read = whenVisible(reload);
    const timer = setInterval(read.run, POLL_MS);
    return () => {
      clearInterval(timer);
      read.cancel();
    };
  }, [closed]);

  if (state.status === "loading") return null;
  if (state.status === "failed")
    return state.locked ? (
      <Locked what="the earlier data of this app" onUnlock={unlock} why={why} />
    ) : (
      <div className="panel-note" role="alert">
        Could not check the earlier data: {state.message}
        <Button size="sm" onClick={reload}>
          Check again
        </Button>
      </div>
    );
  const { unable, earliest, waiting } = state.data;
  if (unable !== null) return null;
  // A change that is over and has nothing left to offer is a line in History.
  const shown = last !== null && (closed || last.undo !== null || now - (last.endedAt ?? now) < DAY);
  return (
    <section className="site-time" aria-label="Earlier data">
      <div className="site-time-row">
        <span className="label">Earlier data</span>
        <span className="grow" />
        {last?.undo && (
          <Button size="sm" onClick={() => setAsking("undo")}>
            Undo
          </Button>
        )}
        <Button size="sm" disabled={closed} onClick={() => setAsking("back")}>
          Go back to…
        </Button>
      </div>
      {shown ? <LastChange last={last} /> : <p>A wrong delete? Take the data back, up to 30 days.</p>}
      {waiting.length > 0 && (
        <Waiting
          work={waiting}
          decide={async (id, action) => {
            await sites.decideWaiting(cardId, id, action);
            reload();
          }}
          reload={reload}
        />
      )}
      {asking === "back" && (
        <GoBackDialog
          earliest={earliest}
          onClose={() => setAsking(null)}
          start={async (to) => {
            await sites.goBack(cardId, to);
            reload();
          }}
        />
      )}
      {asking === "undo" && last?.undo && (
        <Confirm
          heading="Undo going back?"
          action="Undo with passkey"
          onClose={() => setAsking(null)}
          run={async () => {
            await sites.undoGoBack(cardId, last.change);
            reload();
          }}
        >
          <p>
            The app gets back its data of <strong>{fullTime(last.undo.at)}</strong>.
          </p>
          <ul>
            <li>
              What people wrote since then leaves the app. To see it again, go back to a time before this
              Undo.
            </li>
            <Always />
          </ul>
        </Confirm>
      )}
    </section>
  );
}

const TAG: Record<SiteChange["state"], readonly [TagTone, string]> = {
  closing: ["warning", "Closed for a moment"],
  restoring: ["warning", "Closed for a moment"],
  checking: ["warning", "Closed for a moment"],
  reopening: ["warning", "Closed for a moment"],
  open: ["accent", "Went back"],
  undone: ["green", "Undone"],
  failed: ["coral", "Did not go back"],
};

function LastChange({ last }: { readonly last: SiteChange }) {
  const [tone, tag] = TAG[last.state];
  const step = CLOSED[last.state];
  return (
    <div className="site-time-last" role="status">
      <Tag tone={tone}>{tag}</Tag>
      {step !== undefined && (
        <p>
          {step} {last.state !== "reopening" && <>It then shows its data of {fullTime(last.to)}.</>}
        </p>
      )}
      {last.state === "open" && (
        <p>
          The app shows its data of <strong>{fullTime(last.to)}</strong>, and what people wrote since it
          opened. Taken back by {last.by} on {when(last.startedAt)}.
          {last.undo && <> Undo works until {when(last.undo.until)}.</>}
        </p>
      )}
      {last.state === "undone" && (
        <p>
          The app has the data back that it held on <strong>{fullTime(last.to)}</strong>.
        </p>
      )}
      {last.problem !== null && (
        <p role="alert">
          {last.problem}
          {last.state === "failed" && " The data did not change."}
        </p>
      )}
      {last.shapeProblem !== null && (
        <p>Some old rows do not fit the settings of now. People can read them. {last.shapeProblem}</p>
      )}
      {last.missing !== null && last.missing.count > 0 && (
        <details>
          <summary>{plural(last.missing.count, "uploaded file")} of that time cannot come back</summary>
          <ul className="mono">
            {last.missing.names.map((name, index) => (
              <li key={`${index}/${name}`}>{name}</li>
            ))}
            {last.missing.count > last.missing.names.length && (
              <li>and {last.missing.count - last.missing.names.length} more</li>
            )}
          </ul>
        </details>
      )}
    </div>
  );
}

const KIND: Record<WaitingWork["kind"], string> = { call: "Hook", schedule: "Schedule", event: "New row" };
const fateText = (fate: WaitingWork["fate"]) =>
  fate === "unsent"
    ? "It never went out."
    : fate === "unsure"
      ? "It may have gone out already."
      : `It went out on ${when(fate)}, before the app went back.`;

function Waiting({
  work,
  decide,
  reload,
}: {
  readonly work: readonly WaitingWork[];
  readonly decide: (id: string, action: "run" | "drop") => Promise<void>;
  readonly reload: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const act = async (id: string, action: "run" | "drop") => {
    setBusy(id);
    setProblem(null);
    try {
      await decide(id, action);
    } catch (error) {
      setProblem(messageOf(error));
      // Someone else can have decided on it.
      reload();
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="site-time-waiting">
      <p>
        <strong>{plural(work.length, "call")} waited at that time.</strong> Nothing runs until you say so.
      </p>
      {problem !== null && <p role="alert">{problem}</p>}
      <ul aria-label="Waiting work">
        {work.map((each) => (
          <li key={each.id}>
            <div>
              <Tag tone="stone">{KIND[each.kind]}</Tag> <strong className="mono">{each.name}</strong>
              <p className="muted">
                Waited since {when(each.since)}. {fateText(each.fate)}
              </p>
            </div>
            <div className="site-time-row">
              {(["run", "drop"] as const).map((action) => (
                <Button
                  key={action}
                  size="sm"
                  disabled={busy !== null}
                  aria-label={`${action === "run" ? "Run" : "Drop"} ${each.name} of ${fullTime(each.since)}`}
                  onClick={() => void act(each.id, action)}
                >
                  {action === "run" ? "Run" : "Drop"}
                </Button>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const Always = () => (
  <>
    <li>The app closes for a moment. Access, address, release and settings stay as they are now.</li>
    <li>
      Mails and webhooks that went out stay sent. Those that waited then come back as a list. None runs by
      itself.
    </li>
    <li>Uploaded files are not part of it. A file that was deleted since then stays deleted.</li>
  </>
);

const AGO = { "10m": 10 * MINUTE, "1h": 60 * MINUTE, "1d": DAY } as const;
type Choice = keyof typeof AGO | "other";

/** The value of a `datetime-local` input: the local time with seconds. */
const localValue = (at: number) =>
  new Date(at - new Date(at).getTimezoneOffset() * MINUTE).toISOString().slice(0, 19);

function GoBackDialog({
  earliest,
  onClose,
  start,
}: {
  readonly earliest: number;
  readonly onClose: () => void;
  readonly start: (to: number) => Promise<void>;
}) {
  // The time that the dialog shows is the time that it sends.
  const [opened] = useState(() => Date.now());
  const [choice, setChoice] = useState<Choice>("10m");
  const [other, setOther] = useState(() => localValue(opened - 10 * MINUTE));
  const to = choice === "other" ? new Date(other).getTime() : opened - AGO[choice];
  const problem = !Number.isFinite(to)
    ? "Choose a date and a time."
    : to > opened
      ? "Choose a time in the past."
      : to <= earliest
        ? "Cloudflare keeps 30 days. Choose a later time."
        : null;
  return (
    <Confirm
      heading="Go back to…"
      action="Go back with passkey"
      ready={problem === null}
      onClose={onClose}
      run={() => start(to)}
    >
      <span className="label">How far back</span>
      <Segmented<Choice>
        label="How far back"
        options={[
          { value: "10m", label: "10 min" },
          { value: "1h", label: "1 hour" },
          { value: "1d", label: "1 day" },
          { value: "other", label: "Other time" },
        ]}
        value={choice}
        onChange={setChoice}
      />
      {choice === "other" && (
        <Field
          type="datetime-local"
          step={1}
          label={`Time · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`}
          min={localValue(earliest + MINUTE)}
          max={localValue(opened)}
          value={other}
          onChange={(event) => setOther(event.target.value)}
          error={problem}
        />
      )}
      {problem === null && (
        <p>
          The app will show its data of <strong>{fullTime(to)}</strong>.
        </p>
      )}
      <ul>
        <li>Everything written after that time leaves the app. Undo brings it back for 30 days.</li>
        <Always />
      </ul>
    </Confirm>
  );
}

function Confirm({
  heading,
  action,
  ready = true,
  onClose,
  run,
  children,
}: {
  readonly heading: string;
  readonly action: string;
  readonly ready?: boolean;
  readonly onClose: () => void;
  readonly run: () => Promise<void>;
  readonly children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Dialog
      open
      busy={busy}
      className="site-time-dialog"
      heading={heading}
      onClose={onClose}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || !ready}
            onClick={async () => {
              setBusy(true);
              setProblem(null);
              try {
                await run();
                onClose();
              } catch (error) {
                setProblem(messageOf(error));
                setBusy(false);
              }
            }}
          >
            {busy ? "Starting…" : action}
          </Button>
        </>
      }
    >
      {children}
      {problem !== null && <p role="alert">{problem}</p>}
    </Dialog>
  );
}
