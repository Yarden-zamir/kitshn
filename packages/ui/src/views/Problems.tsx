// The small "!" that stands wherever kitshn shows that something is wrong, and the note that it opens: what is wrong,
// what to do, the command, Copy, and the button that Health has for it. Mark a place with `<ProblemMark cardId={…} />`
// for the problems of a card, or with `issue` for one problem.
import type { CardId } from "@kitshn/core/client";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { ProblemSign, type ProblemTone } from "../primitives/ProblemSign.tsx";
import { cardFace } from "../rooms/face.ts";
import { adviceFor, pluginOf, problemText, type AdviceReader } from "./advice.ts";
import { kindLabel, type Issue } from "./health.ts";
import { IssueAction, whoFixes, type FixProps, type IssuePage } from "./IssueAction.tsx";
import "./problems.css";

/** What a mark shows: the worst problem of a card. */
interface Mark {
  readonly tone: ProblemTone;
  readonly text: string;
}
/** `issue`: the problem to show first. Without one, the worst of the card. */
interface Asked {
  readonly cardId: CardId | null;
  readonly issue?: Issue;
}
const Marks = createContext<ReadonlyMap<CardId, Mark>>(new Map());
const Opener = createContext<((asked: Asked) => void) | null>(null);

const markOf = ({ when, text }: Issue): Mark => ({ tone: when === "now" ? "coral" : "warning", text });

/** Opens the note, for the frame of the views. null: this page has none. */
export const useOpenProblem = () => useContext(Opener);

export function ProblemMark(
  props: { readonly cardId: CardId } | { readonly issue: Issue | null | undefined },
) {
  const marks = useContext(Marks);
  const open = useContext(Opener);
  const issue = "issue" in props ? props.issue : undefined;
  const cardId = "cardId" in props ? props.cardId : (issue?.cardId ?? null);
  const mark = "cardId" in props ? marks.get(props.cardId) : issue ? markOf(issue) : undefined;
  if (!mark) return null;
  return <ProblemSign {...mark} onPress={() => open?.({ cardId, ...(issue ? { issue } : {}) })} />;
}

/** Holds the marks and the note. `page`: null until the map loads. */
export function Problems({
  issues,
  page,
  onOpenHealth,
  children,
}: {
  readonly issues: readonly Issue[];
  readonly page: IssuePage | null;
  readonly onOpenHealth: () => void;
  readonly children: ReactNode;
}) {
  const [asked, setAsked] = useState<Asked | null>(null);
  // The same marks keep the same map, because each tile of the map reads it. The first issue of a card is the worst.
  const key = JSON.stringify(
    issues.flatMap((each) => (each.cardId !== null ? [[each.cardId, markOf(each)]] : [])),
  );
  const marks = useMemo(() => new Map((JSON.parse(key) as [CardId, Mark][]).toReversed()), [key]);
  const known = asked ? issues.filter((each) => each.cardId !== null && each.cardId === asked.cardId) : [];
  const first =
    asked?.issue === undefined
      ? known[0]
      : (issues.find((each) => each.id === asked.issue?.id) ?? asked.issue);
  const close = () => setAsked(null);
  const fix =
    page === null
      ? null
      : {
          ...page,
          // These need the room of Health.
          onOpen: () => {
            close();
            onOpenHealth();
          },
          onPlan: async () => onOpenHealth(),
          onNotice: () => {},
        };
  return (
    <Opener value={setAsked}>
      <Marks value={marks}>
        {children}
        {asked && fix && (
          <Note
            key={`${asked.cardId} ${asked.issue?.id}`}
            issue={first}
            others={known.filter((each) => each !== first && each.id !== first?.id)}
            page={fix}
            onClose={close}
          />
        )}
      </Marks>
    </Opener>
  );
}

/** What is wrong. The words of a plugin come with its name, so nobody takes them for those of kitshn. */
function ProblemText({ issue }: { readonly issue: Issue }) {
  const plugin = pluginOf(issue);
  return (
    <p>
      {plugin !== null && <span className="problem-stranger">The plugin {plugin} reports: </span>}
      <bdi>{issue.text}</bdi>
    </p>
  );
}

/** What this viewer can do about it. The note and the row in Health both show this, so they never say two things. */
export function WhatToDo({ issue, reader }: { readonly issue: Issue; readonly reader: AdviceReader }) {
  const advice = adviceFor(issue, reader);
  const run = advice.command;
  const there = run?.on === undefined ? undefined : reader.graph.cards.get(run.on);
  const commands: readonly (readonly [string | null, string])[] =
    advice.commands ??
    (run
      ? [
          [
            advice.plugin !== undefined
              ? "Command of the plugin. Check it before you run it"
              : there
                ? `On ${cardFace(there).title} itself`
                : null,
            run.text,
          ],
        ]
      : []);
  return (
    <>
      {advice.plugin !== undefined && (
        <p className="problem-stranger">
          The plugin <strong>{advice.plugin}</strong> says this, and not kitshn:
        </p>
      )}
      <ol>
        {advice.steps.map((step, index) => (
          <li key={`${index} ${step}`} dir="auto">
            {step}
          </li>
        ))}
      </ol>
      {commands.map(([label, text]) => (
        <div key={`${label} ${text}`}>
          {label !== null && <span className="label">{label}</span>}
          <div className="problem-command">
            <code>{text}</code>
            <CopyButton
              text={text}
              label={advice.commands ? `Copy the command: ${label}` : "Copy the command"}
              icon
            />
          </div>
        </div>
      ))}
    </>
  );
}

function Note({
  issue,
  others,
  page,
  onClose,
}: {
  readonly issue: Issue | undefined;
  readonly others: readonly Issue[];
  readonly page: FixProps;
  readonly onClose: () => void;
}) {
  const [status, setStatus] = useState<ReactNode>(null);
  const { graph, snapshot, now, gateOptions, health } = page;
  if (!issue)
    return (
      <Dialog
        open
        heading="Solved"
        className="problem-note"
        onClose={onClose}
        footer={<Button onClick={onClose}>Close</Button>}
      >
        <p>Nothing is wrong here any more.</p>
      </Dialog>
    );
  const reader: AdviceReader = { graph, snapshot, now, gateOptions, version: health.version };
  const { mine } = whoFixes(issue, page);
  const text = problemText(
    issue,
    // The text of another problem can name a person, and nobody reads it again before they paste it.
    others.map((each) => kindLabel(each.kind)),
    reader,
  );
  // A button that leaves the page closes the note first.
  const left: FixProps = {
    ...page,
    onOpenActivity: (cardId) => {
      onClose();
      page.onOpenActivity(cardId);
    },
    nav: {
      ...page.nav,
      onOpenCard: (cardId) => {
        onClose();
        page.nav.onOpenCard?.(cardId);
      },
    },
  };
  return (
    <Dialog
      open
      goesOn
      heading={issue.name}
      className="problem-note"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <CopyButton text={text} label={`Copy all about ${issue.name}`} idle="Copy all" />
          {/* The steps say whom to ask. The same words beside the buttons would look like one more. */}
          {mine && <IssueAction {...left} issue={issue} onStatus={setStatus} />}
        </>
      }
    >
      <div className="problem-text">
        <ProblemText issue={issue} />
      </div>
      <WhatToDo issue={issue} reader={reader} />
      {others.length > 0 && (
        <div>
          <span className="label">Also</span>
          <ul>
            {others.map((each) => (
              <li key={each.id}>
                <ProblemText issue={each} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {status !== null && <p role="status">{status}</p>}
    </Dialog>
  );
}
