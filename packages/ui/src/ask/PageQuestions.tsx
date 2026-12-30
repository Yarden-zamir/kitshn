// The question to the person at the page, drawn by kitshn over whatever asks (`access/person-at-page`). One shows at a time.
// Its buttons rest first, so a press that was meant for a view answers nothing, and only a press on Yes is a yes.
import {
  endsIn,
  localTimeZone,
  wantWords,
  type AskDecision,
  type OpResult,
  type PageQuestion,
  type QuietWay,
} from "@kitshn/core/client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { callOp, OpTransportError } from "../lib/op.ts";
import {
  askerOf,
  hostQuestions,
  lookAt,
  openQuestions,
  pauseView,
  resendLike,
  watchQuestions,
  type OpenQuestion,
} from "../lib/page-questions.ts";
import { useHold } from "../lib/reload.ts";
import { Button } from "../primitives/Button.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import {
  accessText,
  capital,
  careOf,
  changesOf,
  commandMusts,
  decisionOf,
  detailsOf,
  differsOf,
  exactly,
  hasRows,
  inputsOf,
  leadOf,
  rowsOf,
  undoable,
  warningsOf,
} from "./consequences.ts";
import { Decision, Pill, useSettled } from "./Decision.tsx";
import { plain } from "./RequestText.tsx";
import "./page-question.css";

const setWire = ({ wireId, endsAt, needsPasskey, ops, level, who, ...on }: QuietWay["wires"][number]) =>
  callOp("wire.set", {
    ...(on.targetKind === "card"
      ? { targetKind: on.targetKind, targetId: on.targetId }
      : { targetKind: on.targetKind, targetId: on.targetId }),
    wireId,
    who,
    level,
    ops,
    needsPasskey,
    asks: null,
    endsAt,
  });
const whyNot = (result: OpResult<"wire.set">) =>
  result.ok ? null : "error" in result ? result.error.message : "Somebody has to approve that first.";

/** Ways to stop the question, the smallest first. Each says all that it allows, before anybody chooses it. */
function QuietWays(props: {
  readonly question: PageQuestion;
  readonly done: () => void;
  readonly back: () => void;
}) {
  const { question, done, back } = props;
  const asker = askerOf(question);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const rested = useSettled("quiet", true);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const choose = async (way: QuietWay) => {
    setBusy(true);
    try {
      for (const wire of way.wires) {
        const refused = whyNot(await setWire(wire));
        if (refused !== null) return setFailed(refused);
      }
      done();
    } catch (error) {
      setFailed(error instanceof OpTransportError ? error.message : "The change did not reach kitshn.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="page-quiet" aria-label="Do not ask again">
      <h3 ref={heading} tabIndex={-1}>
        Without asking, it may:
      </h3>
      {question.quiet.map((way) => {
        const words = capital(plain(way.says.join(", and ")));
        return (
          <Button key={words} disabled={busy || !rested} onClick={() => void choose(way)}>
            {words}
          </Button>
        );
      })}
      <p className="muted">
        Your choice also does this now. You can change it later under Who
        {asker && ` → ${question.view ? "Views → " : ""}${plain(asker.name)}`}.
      </p>
      {failed !== null && <p role="alert">{failed}</p>}
      <Button size="sm" disabled={busy} onClick={back}>
        Back
      </Button>
    </section>
  );
}

/** The texts can hold names that somebody else chose, and times of another zone. */
function shown(decision: AskDecision): AskDecision {
  const text = (each: string) => plain(endsIn(each, localTimeZone()));
  return {
    ...decision,
    headline: decision.headline === null ? null : text(decision.headline),
    lines: decision.lines.map((line) => ({
      ...line,
      text: text(line.text),
      ...(line.row === undefined ? {} : { row: text(line.row) }),
    })),
    ...(decision.things && {
      things: decision.things.map((thing) => ({
        ...thing,
        name: plain(thing.name),
        short: plain(thing.short),
        ...(thing.news === undefined ? {} : { news: plain(thing.news) }),
      })),
    }),
  };
}

function Question({ open, more }: { readonly open: OpenQuestion; readonly more: number }) {
  const { question, again, answer } = open;
  const { view, caller, op, target, command } = question;
  const asker = askerOf(question);
  const [quiet, setQuiet] = useState(false);
  const decision = shown(decisionOf(question));
  const { headline } = decision;
  const name = asker ? plain(asker.name) : "Your own share";
  const place = plain(target.name);
  const access = accessText(decision.access, op);
  const details = detailsOf(decision);
  const exact =
    command === undefined && headline === null ? [exactly(op, plain(question.text), decision)] : [];
  const allowed = () => {
    answer(true);
    resendLike(open);
  };
  if (quiet) return <QuietWays question={question} done={allowed} back={() => setQuiet(false)} />;
  return (
    <Decision
      arriving
      who={{
        id: asker?.id ?? "you",
        name,
        // The face of a program, whatever it signs in with.
        verifier: view ? "view" : caller ? "oauth" : "person",
        from: view
          ? "wants to do this for you"
          : caller
            ? "wants to do this on your page"
            : "asks you before this",
      }}
      title={headline ?? `${capital(wantWords(op, { kind: target.kind }))} ${place}`}
      lead={leadOf(decision)}
      pills={
        <>
          {!caller && <Pill icon={target.kind === "card" ? "card" : "box"}>{place}</Pill>}
          {access && (
            <Pill icon="clock" tone="info">
              {access}
            </Pill>
          )}
          {undoable(decision) && (
            <Pill icon="undo" tone="green">
              Can be undone
            </Pill>
          )}
        </>
      }
      musts={
        hasRows(decision)
          ? [
              inputsOf(decision),
              ...(command ? commandMusts(command, name) : []),
              ...rowsOf(decision, op),
              ...careOf(decision),
            ]
          : [
              ...(command?.service ? [inputsOf(decision)] : []),
              differsOf(decision),
              ...warningsOf(decision),
              ...(command ? commandMusts(command, name) : exact),
              ...(command ? [] : [inputsOf(decision)]),
            ]
      }
      changes={changesOf(decision)}
      details={
        details.length > 0 && (
          <ul className="decision-changes">
            {details.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        )
      }
      counts={null}
      notice={
        again && <div role="status">Something of this changed since your yes. Look at it once more.</div>
      }
      actions={[
        { label: "No", run: () => answer(false) },
        { label: "Yes, do it", variant: "primary", needsReading: true, run: () => answer(true) },
      ]}
      below={
        (question.quiet.length > 0 || asker) && (
          <div className="page-question-more">
            {question.quiet.length > 0 && (
              <Button size="sm" onClick={() => setQuiet(true)}>
                Do not ask again…
              </Button>
            )}
            {asker && (
              <Button size="sm" onClick={() => pauseView(asker.id)}>
                {more > 0 ? `No to all ${more + 1}, and pause ` : "No, and pause "}
                {view ? "this view" : name}
              </Button>
            )}
          </div>
        )
      }
    />
  );
}

/**
 * What nobody pressed for, such as a change of a view that works by itself. It stands with the other notices and takes no
 * focus. Its person looks at it when they like, and until then nothing changes.
 */
function WaitingLines({ open }: { readonly open: readonly OpenQuestion[] }) {
  const byAsker = [...Map.groupBy(open, ({ question }) => askerOf(question)?.id).values()];
  if (byAsker.length === 0) return null;
  return (
    <ToastRegion>
      {byAsker.map((all) => {
        const [first] = all;
        const asker = askerOf(first!.question);
        const name = plain(asker?.name ?? "Your own share");
        const id = asker?.id;
        return (
          <Toast
            key={id ?? name}
            action={{ label: "Look at it", onClick: () => lookAt(first!) }}
            onDismiss={() => all.forEach((each) => each.answer(false))}
          >
            <span className="page-question-line">
              <span>
                {name} wants to change something{all.length > 1 ? `, ${all.length} times` : ""}.
              </span>
              {id && (
                <Button size="sm" onClick={() => pauseView(id)}>
                  Pause it
                </Button>
              )}
            </span>
          </Toast>
        );
      })}
    </ToastRegion>
  );
}

/** Draws the questions of this page, over everything else on it. */
export function PageQuestions() {
  const all = useSyncExternalStore(watchQuestions, openQuestions);
  return (
    <>
      <WaitingLines open={all.filter(({ quiet }) => quiet)} />
      <Questions open={all.filter(({ quiet }) => !quiet)} />
    </>
  );
}

function Questions({ open }: { readonly open: readonly OpenQuestion[] }) {
  const [first] = open;
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(hostQuestions, []);
  useHold(first !== undefined);
  const shows = first !== undefined;
  useEffect(() => {
    const element = dialog.current;
    if (!shows || !element) return;
    opener.current = document.activeElement;
    // A dialog that opens later goes on top, and so does this one.
    element.showModal();
    return () => {
      element.close();
      if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
    };
  }, [shows]);
  if (!first) return null;
  const more = open.filter((each) => each !== first).length;
  const sameView =
    open.filter(({ question }) => askerOf(question)?.id === askerOf(first.question)?.id).length - 1;
  return (
    <dialog
      ref={dialog}
      className="dialog page-question"
      aria-label={`${askerOf(first.question)?.name ?? "Your share"} asks you`}
      onCancel={(event) => {
        event.preventDefault();
        first.answer(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
    >
      {more > 0 && (
        <p className="page-question-count" role="status">
          {more === 1 ? "One more question waits." : `${more} more questions wait.`}
        </p>
      )}
      <Question key={first.id} open={first} more={sameView} />
    </dialog>
  );
}
