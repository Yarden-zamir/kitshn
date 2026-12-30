// The Health view: one list of what needs somebody, "Fix now" first and "Can wait" below it, then what uses the free
// plan. It never says that all is well when it could not check: a read that failed, or that only an owner may make,
// says so.
import { isOwner, type CardId, type Graph } from "@kitshn/core/client";
import { useState, type ReactNode } from "react";
import { plural } from "../lib/format.ts";
import type { CloudflarePlan } from "@kitshn/core/usage";
import { messageOf, when } from "../panels/load.tsx";
import type { PanelsSource } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { updateGate, UpdateNow } from "../rooms/CardWaits.tsx";
import { CardChip } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { MenuButton } from "../viewers/MenuButton.tsx";
import { kindLabel, rulesHiding, type Issue, type Takeover } from "./health.ts";
import { Responsible } from "./Responsible.tsx";
import { IssueAction, whoFixes, type FixProps, type IssuePage, type Opened } from "./IssueAction.tsx";
import { ProblemMark, WhatToDo } from "./Problems.tsx";
import { Facts, Row } from "./Row.tsx";
import { UsageSection } from "./UsageSection.tsx";
import { ViewFrame } from "./ViewFrame.tsx";

interface HealthViewProps extends IssuePage {
  /** Offers Connect again on a machine when it answers. */
  readonly onConnectAgain: (placeId: CardId) => (() => void) | undefined;
}

/** "Can wait" shows this many rows until somebody opens the rest. */
const LATER_ROWS = 5;

type ListProps = HealthViewProps & FixProps;

export function HealthView(props: HealthViewProps) {
  const { health, panels, source, graph, snapshot, nav } = props;
  const [all, setAll] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const { envMissesSince } = health;
  const partial = health.gaps.length > 0 || envMissesSince !== null || !snapshot.admin;
  const list = {
    ...props,
    onOpen: setOpened,
    onNotice: setNotice,
    onPlan: (plan: CloudflarePlan) => namePlan(plan),
  };
  const hidden = Math.max(health.ignored.length, health.rules.length);
  const later = all ? health.later : health.later.slice(0, LATER_ROWS);
  const close = () => setOpened(null);
  const namePlan = async (plan: CloudflarePlan) => {
    try {
      await panels.setPlan(plan);
      setNotice(`kitshn now takes the ${plan} plan.`);
      health.readUsage();
    } catch (error) {
      setNotice(`Could not set the plan: ${messageOf(error)}`);
    }
  };
  return (
    <ViewFrame
      view="health"
      notice={notice}
      onNotice={setNotice}
      toolbar={
        <>
          {health.loading && <span className="label">Checking…</span>}
          {!snapshot.admin && (
            <span className="muted view-note">
              {isOwner(graph, snapshot.viewer, props.now)
                ? "Your share needs an approval of somebody else, so not all machines and Cloudflare show here."
                : "Only owners see all machines and Cloudflare."}
            </span>
          )}
          {health.more > 0 && (
            <span className="muted view-note">
              {plural(health.more, "more Cloudflare problem")} not listed. Fix these first.
            </span>
          )}
          {hidden > 0 && (
            <Button size="sm" pressed={showIgnored} onClick={() => setShowIgnored((open) => !open)}>
              {hidden} ignored
            </Button>
          )}
        </>
      }
    >
      <div className="view-page">
        {health.gaps.length > 0 && (
          <div className="panel-note" role="alert">
            <p>Some checks did not run: {health.gaps.join(" · ")}</p>
            <Button size="sm" onClick={health.retry}>
              Retry
            </Button>
          </div>
        )}
        {envMissesSince !== null && (
          <div className="row-buttons" role="status">
            <span className="muted view-note">
              Changes to the env of the apps since {when(envMissesSince)} are not read yet.
            </span>
            <Button size="sm" onClick={health.readEnv}>
              Retry
            </Button>
          </div>
        )}
        <section aria-labelledby="health-now">
          <h2 id="health-now" className="row-list-head">
            Fix now {health.now.length > 0 && <Tag tone="coral">{String(health.now.length)}</Tag>}
          </h2>
          <ul className="rows whole">
            {health.now.map((issue) => (
              <IssueRow key={issue.id} {...list} issue={issue} />
            ))}
            {health.now.length === 0 && (
              <Row
                icon={health.loading || partial ? "search" : "check"}
                tone={health.loading || partial ? "stone" : "green"}
                name={health.loading ? "Checking…" : partial ? "Nothing found" : "All good"}
                text={health.loading ? "" : partial ? "Not everything was checked." : "Nothing to fix now."}
                now={props.now}
              />
            )}
          </ul>
        </section>
        {health.later.length > 0 && (
          <section aria-labelledby="health-later">
            <h2 id="health-later" className="row-list-head">
              Can wait <Tag tone="stone">{String(health.later.length)}</Tag>
            </h2>
            <ul className="rows whole">
              {later.map((issue) => (
                <IssueRow key={issue.id} {...list} issue={issue} />
              ))}
            </ul>
            {health.later.length > LATER_ROWS && (
              <Button size="sm" className="rows-more" aria-expanded={all} onClick={() => setAll(!all)}>
                {all ? "Show fewer" : `Show ${health.later.length - LATER_ROWS} more`}
              </Button>
            )}
          </section>
        )}
        {showIgnored && hidden > 0 && <Ignored {...list} />}
        {health.usage !== null && (
          <UsageSection usage={health.usage} graph={graph} nav={nav} onPlan={namePlan} />
        )}
      </div>
      {opened?.kind === "take-over" && (
        <TakeOver takeover={opened.takeover} graph={graph} panels={panels} onClose={close} />
      )}
      {opened?.kind === "update" && (
        <UpdateNow
          card={opened.card}
          update={opened.update}
          gate={updateGate(graph, snapshot, opened.card, props.now, props.gateOptions)}
          jobs={source.jobs}
          onClose={close}
        />
      )}
    </ViewFrame>
  );
}

/** Hides or shows issues, and says why when kitshn refuses. */
const muting = async (
  { health, onNotice }: ListProps,
  keys: readonly (readonly [kind: string, cardId: string | null])[],
  until: "forever" | null,
) => {
  try {
    for (const [kind, cardId] of keys) await health.mute(kind, cardId, until);
  } catch (error) {
    onNotice(`Could not save it: ${messageOf(error)}`);
  }
};

function IssueRow(props: ListProps & { readonly issue: Issue }) {
  const { issue, graph, snapshot, now, nav } = props;
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ReactNode>(null);
  const card = issue.cardId === null ? undefined : graph.cards.get(issue.cardId);
  const { viewer, admin } = snapshot;
  const { mine } = whoFixes(issue, props);
  const { gateOptions, health } = props;
  const connectAgain =
    issue.kind === "machine_offline" && card !== undefined ? props.onConnectAgain(card.id) : undefined;
  const ignore = (cardId: CardId | null) => void muting(props, [[issue.kind, cardId]], "forever");
  return (
    <Row
      icon={issue.icon}
      tone={issue.when === "now" ? "coral" : "warning"}
      name={issue.name}
      text={issue.text}
      at={issue.since}
      now={now}
      open={open}
      onToggle={() => setOpen(!open)}
      status={status}
      action={
        <>
          <ProblemMark issue={issue} />
          <IssueAction {...props} onStatus={setStatus} />
        </>
      }
    >
      {issue.detail !== null && <p>{issue.detail}</p>}
      {issue.since !== null && <p className="muted">Since {when(issue.since)}</p>}
      {connectAgain && (
        <div className="row-buttons">
          <span>Set up again, replaced or lost?</span>
          <Button size="sm" onClick={connectAgain}>
            Connect again…
          </Button>
        </div>
      )}
      <WhatToDo issue={issue} reader={{ graph, snapshot, now, gateOptions, version: health.version }} />
      <Facts facts={issue.facts} />
      {!mine && (
        <Responsible
          graph={graph}
          target={issue.target}
          viewer={viewer}
          now={now}
          complete={admin}
          nav={nav}
        />
      )}
      <div className="row-buttons">
        {card && <CardChip card={card} nav={nav} />}
        <MenuButton
          label={`Ignore ${issue.name}`}
          items={[
            ...(card === undefined
              ? []
              : [{ id: "card", label: `Only on ${issue.name}`, onSelect: () => ignore(card.id) }]),
            { id: "kind", label: `Every “${kindLabel(issue.kind)}”`, onSelect: () => ignore(null) },
          ]}
        >
          Ignore
        </MenuButton>
      </div>
    </Row>
  );
}

/** The review before a Worker outside kitshn loses an address: which one, and what visitors notice. */
function TakeOver(props: {
  readonly takeover: Takeover;
  readonly graph: Graph;
  readonly panels: PanelsSource;
  readonly onClose: () => void;
}) {
  const { takeover, graph, panels, onClose } = props;
  const { host, worker, works } = takeover;
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const card = graph.cards.get(takeover.cardId);
  const take = async () => {
    setSending(true);
    setProblem(null);
    try {
      await panels.takeOver(host, worker);
      onClose();
    } catch (error) {
      setProblem(messageOf(error));
      setSending(false);
    }
  };
  return (
    <Dialog
      open
      busy={sending}
      onClose={onClose}
      heading={`Take over ${host}?`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" disabled={sending} onClick={() => void take()}>
            Take over
          </Button>
        </>
      }
    >
      <p>
        <strong>The Worker {worker} loses this address.</strong> So do its previews. The Worker itself stays.
      </p>
      {card && (
        <div className="row-buttons">
          <span>{works ? "Visitors still get:" : "Visitors get from then on:"}</span>
          <CardChip card={card} />
        </div>
      )}
      <p className="muted">
        The address may fail for a moment while Cloudflare switches it. kitshn cannot give it back.
      </p>
      {problem !== null && (
        <p className="panel-note" role="alert">
          Could not take it over: {problem}
        </p>
      )}
    </Dialog>
  );
}

/** What the viewer ignores: each hidden issue, then the rules that hide nothing now. */
function Ignored(props: ListProps) {
  const { health, graph, now } = props;
  const idle = health.rules.filter(
    (rule) =>
      !health.ignored.some(
        (issue) => issue.kind === rule.kind && (rule.cardId === null || rule.cardId === issue.cardId),
      ),
  );
  const show = (name: string, keys: readonly (readonly [string, string | null])[]) => (
    <Button size="sm" aria-label={`Show ${name} again`} onClick={() => void muting(props, keys, null)}>
      Show again
    </Button>
  );
  return (
    <section aria-labelledby="health-ignored">
      <h2 id="health-ignored" className="row-list-head">
        Ignored by you
      </h2>
      <ul className="rows whole">
        {health.ignored.map((issue) => (
          <Row
            key={issue.id}
            icon={issue.icon}
            tone="stone"
            name={issue.name}
            text={issue.text}
            now={now}
            action={show(
              issue.name,
              rulesHiding(issue, health.mutes, now).map((key) => [
                issue.kind,
                key === issue.kind ? null : issue.cardId,
              ]),
            )}
          />
        ))}
        {idle.map((rule) => {
          const card = rule.cardId === null ? undefined : graph.cards.get(rule.cardId as CardId);
          const name = card === undefined ? "Everywhere" : cardFace(card).title;
          return (
            <Row
              key={rule.key}
              icon="eye"
              tone="stone"
              name={kindLabel(rule.kind)}
              text={`${name}. Hides nothing now.`}
              now={now}
              action={show(kindLabel(rule.kind), [[rule.kind, rule.cardId]])}
            />
          );
        })}
      </ul>
    </section>
  );
}
