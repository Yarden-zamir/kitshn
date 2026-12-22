// The Health view: one list of what needs somebody, "Fix now" first and "Can wait" below it, then what uses the free
// plan. It never says that all is well when it could not check: a read that failed, or that only an owner may make,
// says so.
import type { Card, CardId, Graph, RoomId } from "@kitshn/core/client";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { plural } from "../lib/format.ts";
import { resultNotice } from "../lib/plugin-op.ts";
import type { PluginOpResult } from "../lib/op.ts";
import { messageOf, when } from "../panels/load.tsx";
import { RekeyCommand } from "../panels/MachineDetail.tsx";
import type { PanelsSource, RekeyCode } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { ActionGate } from "../rooms/ActionGate.tsx";
import type { GateCall } from "../rooms/app-ops.ts";
import { redeployed, RedeployResult } from "../rooms/CardDeployments.tsx";
import { CardChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { cardOpGate, type GateOptions } from "../rooms/impact.ts";
import type { RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { accountsOf, httpAccounts, type AccountSlot } from "../viewers/AccountsPanel.tsx";
import { MenuButton } from "../viewers/MenuButton.tsx";
import { kindLabel, rulesHiding, type Fix, type Issue, type Takeover } from "./health.ts";
import { Responsible } from "./Responsible.tsx";
import { responsibilityFor } from "./responsibility.ts";
import { Facts, Row } from "./Row.tsx";
import { UsageSection } from "./UsageSection.tsx";
import type { Health } from "./useHealth.ts";
import { ViewFrame } from "./ViewFrame.tsx";

const AccountsLoginModal = lazy(() => import("../viewers/AccountsLoginModal.tsx"));

interface HealthViewProps {
  readonly health: Health;
  readonly panels: PanelsSource;
  readonly source: Pick<RoomsSource, "apps" | "accounts">;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly onOpenActivity: (cardId: CardId) => void;
  readonly onOpenSettings: () => void;
  readonly onResume: () => void;
  /** Back to the map, at the Room. */
  readonly onOpenRoom: (roomId: RoomId) => void;
  readonly nav: EntityNav;
}

/** "Can wait" shows this many rows until somebody opens the rest. */
const LATER_ROWS = 5;

/** The dialog that a button of the list opened. */
type Opened =
  | { readonly kind: "reset-key"; readonly card: Card }
  | { readonly kind: "take-over"; readonly takeover: Takeover }
  | { readonly kind: "sign-in"; readonly card: Card; readonly slot: AccountSlot };

type ListProps = HealthViewProps & {
  readonly onOpen: (opened: Opened) => void;
  readonly onNotice: (notice: string) => void;
};

export function HealthView(props: HealthViewProps) {
  const { health, panels, source, graph, snapshot, nav } = props;
  const [all, setAll] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const partial = health.gaps.length > 0 || !snapshot.admin;
  const list = { ...props, onOpen: setOpened, onNotice: setNotice };
  const hidden = Math.max(health.ignored.length, health.rules.length);
  const later = all ? health.later : health.later.slice(0, LATER_ROWS);
  const close = () => setOpened(null);
  return (
    <ViewFrame
      view="health"
      notice={notice}
      onNotice={setNotice}
      toolbar={
        <>
          {health.loading && <span className="label">Checking…</span>}
          {!snapshot.admin && (
            <span className="muted view-note">Only owners see all machines and Cloudflare.</span>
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
        <section aria-labelledby="health-now">
          <h2 id="health-now" className="row-list-head">
            Fix now {health.now.length > 0 && <Tag tone="coral">{String(health.now.length)}</Tag>}
          </h2>
          <ul className="rows">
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
            <ul className="rows">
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
        {health.usage !== null && <UsageSection usage={health.usage} graph={graph} nav={nav} />}
      </div>
      {opened?.kind === "reset-key" && (
        <ResetKey card={opened.card} graph={graph} panels={panels} onClose={close} />
      )}
      {opened?.kind === "take-over" && (
        <TakeOver takeover={opened.takeover} graph={graph} panels={panels} onClose={close} />
      )}
      {opened?.kind === "sign-in" && (
        <Suspense fallback={null}>
          <AccountsLoginModal
            card={opened.card}
            slot={opened.slot}
            machineName={machineOf(graph, opened.card)}
            authOrigins={accountsOf(opened.card).authOrigins}
            source={source.accounts ?? httpAccounts}
            onClose={close}
          />
        </Suspense>
      )}
    </ViewFrame>
  );
}

const machineOf = (graph: Graph, card: Card) => {
  const host = card.placeId === null ? undefined : graph.cards.get(card.placeId);
  return host === undefined ? "its machine" : cardFace(host).title;
};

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
  const who = issue.target === null ? null : responsibilityFor(graph, issue.target, viewer, now, admin);
  // A button that runs one operation follows the grant of that operation, which a share can give alone. `complete`: a
  // Wire that this map does not show gives nothing here, so the row then names who can.
  const op = issue.fix.kind in FIX_OP ? FIX_OP[issue.fix.kind as keyof typeof FIX_OP][0] : null;
  const strict = { ...props.gateOptions, complete: true };
  const may =
    op !== null &&
    card !== undefined &&
    cardOpGate(graph, viewer, card, "control", op, now, strict).kind !== "deny";
  const mine = may || (who === null ? admin : who.viewerCan);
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
        mine ? (
          <FixButton {...props} fix={issue.fix} onStatus={setStatus} />
        ) : (
          <span className="row-ask">Ask {who?.people[0]?.name ?? "an owner"}</span>
        )
      }
    >
      {issue.detail !== null && <p>{issue.detail}</p>}
      {issue.since !== null && <p className="muted">Since {when(issue.since)}</p>}
      {issue.kind === "machine_offline" && admin && card && (
        <div className="row-buttons">
          <span>Is it on, and still offline?</span>
          <Button size="sm" onClick={() => props.onOpen({ kind: "reset-key", card })}>
            Reset key…
          </Button>
        </div>
      )}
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

/** The op behind each button that changes something, for its gate. */
const FIX_OP = {
  restart: ["compose.restart", "Restart"],
  redeploy: ["deploy.redeploy", "Redeploy"],
  "allow-run": ["github.rerun_on_allow", "Allow"],
  "sign-in": ["accounts.login", "Sign in"],
} as const;

function FixButton(props: ListProps & { readonly fix: Fix; readonly onStatus: (status: ReactNode) => void }) {
  const { fix, health, panels, source, graph, snapshot, now, gateOptions, nav, onStatus } = props;
  const [busy, setBusy] = useState(false);
  const card = "cardId" in fix ? graph.cards.get(fix.cardId) : undefined;
  const open = (label: string, onClick: () => void) => (
    <Button size="sm" onClick={onClick}>
      {label}
    </Button>
  );
  switch (fix.kind) {
    case "link":
      return (
        <a className="btn sm" href={fix.href} target="_blank" rel="noreferrer">
          {fix.label} ↗
        </a>
      );
    case "room":
      return open("Show Room", () => props.onOpenRoom(fix.roomId));
    case "settings":
      return open("Settings", props.onOpenSettings);
    case "resume":
      return open("Resume…", props.onResume);
    case "take-over":
      return open("Take over…", () => props.onOpen({ kind: "take-over", takeover: fix.takeover }));
    case "activity":
      return open("See why", () => props.onOpenActivity(fix.cardId));
    case "card":
      return open(fix.label ?? "Open card", () => nav.onOpenCard?.(fix.cardId));
  }
  if (card === undefined) return null;
  const name = cardFace(card).title;
  const slot =
    fix.kind === "sign-in" ? accountsOf(card).slots.find((each) => each.id === fix.slotId) : undefined;
  if (fix.kind === "sign-in" && slot === undefined) return open("Open card", () => nav.onOpenCard?.(card.id));
  const run = async (opts: GateCall): Promise<ReactNode> => {
    switch (fix.kind) {
      case "restart":
        return outcome(await source.apps.restart(card.id, opts), `Restarted ${name}.`);
      case "redeploy":
        return (
          <RedeployResult title={name} result={redeployed(name, await source.apps.redeploy(card.id, opts))} />
        );
      case "allow-run":
        await panels.allowRun(card.id, fix.runId);
        health.ranAgain(fix.runId);
        props.onNotice("Allowed. GitHub runs it again now.");
        return null;
      case "sign-in":
        props.onOpen({ kind: "sign-in", card, slot: slot! });
        return null;
    }
  };
  const [op, label] = FIX_OP[fix.kind];
  return (
    <ActionGate
      size="sm"
      variant="primary"
      gate={cardOpGate(graph, snapshot.viewer, card, "control", op, now, gateOptions)}
      disabled={busy}
      onRun={(passkey, intent) => {
        setBusy(true);
        onStatus(null);
        void run({ passkey, intent })
          .catch((error: unknown) => `It did not work: ${messageOf(error)}`)
          .then((status) => {
            onStatus(status);
            setBusy(false);
          });
      }}
    >
      {label}
    </ActionGate>
  );
}

/** What an op answered: done, why not, or the approval that it waits for. */
const outcome = (result: PluginOpResult, done: string): ReactNode =>
  !result.ok && "askId" in result ? (
    <a href={`/ask/${encodeURIComponent(result.askId)}`} target="_blank" rel="noreferrer">
      Waits for an approval ↗
    </a>
  ) : (
    (resultNotice(result) ?? done)
  );

/** The review before a machine loses its key, then the one command that gives it a new one. */
function ResetKey(props: {
  readonly card: Card;
  readonly graph: Graph;
  readonly panels: PanelsSource;
  readonly onClose: () => void;
}) {
  const { card, graph, panels, onClose } = props;
  const [rekey, setRekey] = useState<RekeyCode | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const name = cardFace(card).title;
  const hosted = [...graph.cards.values()].filter((each) => each.placeId === card.id);
  const reset = async () => {
    setSending(true);
    setProblem(null);
    try {
      setRekey(await panels.resetKey(card.id));
    } catch (error) {
      setProblem(messageOf(error));
    }
    setSending(false);
  };
  if (rekey !== null)
    return (
      <Dialog open onClose={onClose} heading={`New key for ${name}`}>
        <RekeyCommand name={name} rekey={rekey} onDone={onClose} />
      </Dialog>
    );
  return (
    <Dialog
      open
      busy={sending}
      onClose={onClose}
      heading={`Reset the key of ${name}?`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" disabled={sending} onClick={() => void reset()}>
            Reset key
          </Button>
        </>
      }
    >
      <p>
        <strong>The key that {name} holds now stops working.</strong> It stays offline until you run one
        command on it.
      </p>
      {hosted.length > 0 && (
        <div className="row-buttons">
          <span>Down until then:</span>
          {hosted.map((each) => (
            <CardChip key={each.id} card={each} />
          ))}
        </div>
      )}
      <p className="muted">Is it only asleep? Turn it on. It connects by itself.</p>
      {problem !== null && (
        <p className="panel-note" role="alert">
          Could not reset the key: {problem}
        </p>
      )}
    </Dialog>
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
      <ul className="rows">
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
