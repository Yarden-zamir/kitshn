// What an owner sees after kitshn came back from a copy. Until the first Resume it says what is gone, who can control
// everything and what waits, with Resume always on the screen. After it, the same dialog lists what is left to do, and
// Health opens it. An owner reads this once in years, so every line says what it means for them.
import { ASKED } from "../lib/op.ts";
import type {
  CardId,
  OpInput,
  PlaceLive,
  ReturnedCopy,
  ReturnedMember,
  ReturnedState,
} from "@kitshn/core/client";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { plural } from "../lib/format.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import type { IconName } from "../primitives/Icons.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Row } from "../views/Row.tsx";
import { copyTime } from "./copies.ts";
import { sshInstallCommand } from "./join-progress.ts";
import { Loaded, messageOf, useLoad } from "./load.tsx";
import type { SetPause } from "./PauseDialog.tsx";
import {
  TakeOutRefused,
  leftToDo,
  type ReturnedSource,
  type TakeOut,
  type TakeOutCall,
  type WebhookToken,
} from "./returned.ts";
import "./return-dialog.css";

const RESUME: OpInput<"pause.set"> = { paused: false };
const HOUR = 60 * 60_000;

/** A read without an answer counts as failed after this long, so it never keeps kitshn closed. */
const ANSWER_MS = 10_000;

function answered<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("kitshn did not answer.")), ANSWER_MS);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/** A webhook that got a new token here. The dialog keeps it, because no other screen shows the token. */
interface MadeToken extends WebhookToken {
  readonly webhook: Webhook;
}
type Webhook = ReturnedCopy["webhooks"][number];
const webhookKey = ({ cardId, action }: Webhook) => `${cardId} ${action}`;

/** `less than an hour`, `5 hours`, `3 days`. */
const span = (ms: number) =>
  ms < HOUR
    ? "less than an hour"
    : ms < 48 * HOUR
      ? plural(Math.floor(ms / HOUR), "hour")
      : plural(Math.floor(ms / (24 * HOUR)), "day");

export interface ReturnDialogProps {
  readonly source: ReturnedSource;
  /** undefined: nothing is left. */
  readonly returned: ReturnedState | undefined;
  readonly viewer: string;
  readonly now: number;
  /** Grows with each change of the map, so a thing that somebody did leaves the list. */
  readonly tick: number;
  readonly setPause: SetPause;
  /** How to take this Member out of the present map. `whole: false`: kitshn refused to remove them as a whole. */
  readonly takeOut: (member: ReturnedMember, whole: boolean) => TakeOut;
  /** Runs it, reloads the map and says why it did not work. */
  readonly onTakeOut: (calls: readonly TakeOutCall[]) => Promise<void>;
  /** What a machine that is connected says. */
  readonly liveOf: (cardId: CardId) => PlaceLive | undefined;
  readonly onConnectAgain: (cardId: CardId) => (() => void) | undefined;
  readonly onOpenCard: (cardId: CardId) => void;
  readonly onOpenSettings: () => void;
  readonly onOpenCopies: () => void;
  readonly onClose: () => void;
}

export function ReturnDialog(props: ReturnDialogProps) {
  const { source, returned, now, tick, setPause, onClose } = props;
  const waits = returned === "waits";
  const read = useLoad(() => answered(source.read()), returned ?? "", tick);
  /** The last answer stays on the screen while a later read fails. */
  const [last, setLast] = useState<ReturnedCopy | null | undefined>(undefined);
  if (read.state.status === "ready" && read.state.data !== last) setLast(read.state.data);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  /** How many people are on their way out. Resume waits for each answer, and so does Close. */
  const [leaving, setLeaving] = useState(0);
  const [made, setMade] = useState<readonly MadeToken[]>([]);
  useEffect(() => source.prepare(), [source]);
  // Resume makes another text of this one, so it starts at its top. The focus stays off Close.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    top.current?.focus();
    top.current?.scrollIntoView({ block: "start" });
  }, [waits]);

  const resume = async () => {
    setSending(true);
    setFailed(null);
    try {
      const result = await setPause(RESUME, true);
      if (!result.ok) setFailed("askId" in result ? ASKED : result.error.message);
    } catch (error) {
      setFailed(messageOf(error));
    }
    setSending(false);
  };
  const onTakeOut = (calls: readonly TakeOutCall[]) => {
    setLeaving((count) => count + 1);
    return props
      .onTakeOut(calls)
      .then(() => top.current?.focus({ preventScroll: true }))
      .finally(() => setLeaving((count) => count - 1));
  };
  const busy = sending || leaving > 0;
  const done =
    returned === undefined || last === null || (!waits && last !== undefined && leftToDo(last) === 0);
  // Nothing is left, but the tokens that somebody made here still stand where they made them.
  const list = last ?? null;
  const part = { ...props, onTakeOut, sending, onReload: read.reload };

  return (
    <Dialog
      open
      busy={busy}
      className="return-dialog"
      onClose={onClose}
      heading={waits ? "kitshn came back from a copy" : "After the return"}
      footer={
        <>
          {/* An answer can get lost after kitshn opened, so the map decides whether this still holds. */}
          {waits && failed !== null && (
            <p className="return-failed" role="alert">
              {failed} kitshn is still closed.
            </p>
          )}
          <Button disabled={busy} onClick={onClose}>
            Close
          </Button>
          {waits && (
            <Button
              variant="primary"
              disabled={busy || read.state.status === "loading"}
              onClick={() => void resume()}
            >
              {sending ? "Resuming…" : "Resume kitshn"}
            </Button>
          )}
        </>
      }
    >
      <div ref={top} tabIndex={-1} className="return-body">
        {(last === undefined || read.state.status === "failed") && (
          <Loaded state={read.state} what="what came back" onRetry={read.reload}>
            {() => null}
          </Loaded>
        )}
        {waits && list !== null && <Before {...part} copy={list} />}
        {waits && last === null && <p>Nothing changes until you resume.</p>}
        {!waits && done && <p>kitshn runs again. Nothing is left to do.</p>}
        {!waits && !done && list !== null && (
          <p>
            kitshn runs again, from the copy of {copyTime(list.madeAt, now, true)}.{" "}
            {plural(leftToDo(list), "thing is", "things are")} left to do. Each one leaves this list when it
            is done.
          </p>
        )}
        <Work
          {...part}
          copy={done ? null : list}
          made={made}
          onMade={(token) => setMade((all) => [...all, token])}
        />
        {!done && list !== null && <GoodToKnow {...part} copy={list} />}
      </div>
    </Dialog>
  );
}

type PartProps = ReturnDialogProps & {
  readonly copy: ReturnedCopy;
  /** Resume is on its way, so nobody can take anybody out any more. */
  readonly sending: boolean;
  readonly onReload: () => void;
};

/** What happened, and who can control everything after Resume. */
function Before(props: PartProps) {
  const { copy, now, viewer } = props;
  const { from, addresses } = copy;
  const control = copy.members.filter((member) => member.fullControl !== "no");
  const others = copy.members.filter((member) => member.fullControl === "no");
  const [open, setOpen] = useState(false);
  const row = { now, pill: null };
  return (
    <>
      <div className="return-lead">
        <p>
          <strong>Everything after {copyTime(copy.madeAt, now, true)} is gone.</strong> The copy was{" "}
          {span(copy.returnedAt - copy.madeAt)} old when it came back.
          {from.address === ""
            ? !from.sameAccount && " It is from another Cloudflare account."
            : (!from.sameAccount || from.address !== window.location.host) &&
              ` It is from ${from.address}${from.sameAccount ? "" : ", in another Cloudflare account"}.`}
        </p>
        <p>
          People you removed since then may be back: take them out here. Apart from that, nothing changes
          until you resume, and only you get in.
          {addresses.state === "closed" && " Public pages are closed."}
          {addresses.state === "closing" && " Public pages are closing now."}
        </p>
      </div>
      {(!copy.checked || addresses.state === "unmanaged") && (
        <ul className="rows">
          {!copy.checked && (
            <Row
              {...row}
              icon="warn"
              tone="coral"
              name="Nobody could check this copy"
              text="It came back without the recovery key, so somebody may have changed it. Resume only if you know everybody below."
            />
          )}
          {addresses.state === "unmanaged" && (
            <Row
              {...row}
              icon="globe"
              tone="warning"
              name="Public pages may still be open"
              text="kitshn does not manage the addresses here, so it could not close them."
            />
          )}
        </ul>
      )}
      <section aria-labelledby="return-control">
        <h3 id="return-control">
          Can control everything <Tag>{String(control.length)}</Tag>
        </h3>
        <ul className="rows">
          {control.map((member) => (
            <Person
              key={member.memberId}
              {...props}
              member={member}
              you={member.memberId === viewer}
              added={copy.owners.some((owner) => owner.memberId === member.memberId && owner.added)}
            />
          ))}
        </ul>
      </section>
      {others.length > 0 && (
        <section aria-labelledby="return-others">
          <h3 id="return-others">
            Others <Tag>{String(others.length)}</Tag>
          </h3>
          <div className="return-line">
            <p>They come back with the access that they had.</p>
            <Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? "Hide names" : "Show names"}
            </Button>
          </div>
          {open && (
            <>
              {others.some((member) => member.kind === "machine") && (
                <p className="muted">Machines can go after Resume.</p>
              )}
              <ul className="rows">
                {others.map((member) => (
                  <Person key={member.memberId} {...props} member={member} you={false} added={false} />
                ))}
              </ul>
            </>
          )}
        </section>
      )}
    </>
  );
}

const KIND: Record<ReturnedMember["kind"], readonly [IconName, string]> = {
  person: ["person", "Person"],
  agent: ["bot", "Agent"],
  machine: ["machine", "Machine"],
  repository: ["branch", "GitHub repository"],
  token: ["token", "Token"],
};

function Person(
  props: PartProps & { readonly member: ReturnedMember; readonly you: boolean; readonly added: boolean },
) {
  const { member, you, added, now, sending, onTakeOut, onReload } = props;
  const [asked, setAsked] = useState(false);
  /** Why kitshn refused to remove them as a whole. The question then offers what still works. */
  const [refused, setRefused] = useState<string | null>(null);
  /** What is on its way. The question stands still until the answer. */
  const [sent, setSent] = useState<TakeOut | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** The button that opened the question gets the focus back. */
  const [kept, setKept] = useState(false);
  const [icon, kind] = KIND[member.kind];
  const control = member.fullControl !== "no";
  // A machine without full control has nothing to lose here: its Member goes with the machine.
  const may = !you && (control || member.kind !== "machine");
  // From the present map, so another try leaves out what is gone already.
  const plan = asked ? (sent ?? props.takeOut(member, refused === null)) : null;
  const alert = failed ?? (plan !== null && "refusal" in plan ? refused : null);
  const run = async (next: Extract<TakeOut, { calls: unknown }>) => {
    setSent(next);
    setFailed(null);
    try {
      await onTakeOut(next.calls);
      setAsked(false);
    } catch (error) {
      if (error instanceof TakeOutRefused && next.all) setRefused(error.message);
      else setFailed(messageOf(error));
    }
    setSent(null);
    onReload();
  };
  return (
    <Row
      icon={icon}
      tone={control && !you ? "warning" : "stone"}
      name={member.name}
      text={
        <>
          {member.email === null ? kind : <Email address={member.email} />}
          {member.fullControl === "asks" && ", needs an approval each time"}
        </>
      }
      pill={
        (you || added) && (
          <span className="return-tags">
            {you && <Tag tone="green">You</Tag>}
            {added && <Tag tone="info">Added by the installer</Tag>}
          </span>
        )
      }
      now={now}
      {...(may &&
        plan === null && {
          action: (
            <Button
              size="sm"
              aria-label={`Take out ${member.name}`}
              autoFocus={kept}
              disabled={sending}
              onClick={() => {
                setAsked(true);
                setRefused(null);
                setFailed(null);
              }}
            >
              Take out…
            </Button>
          ),
        })}
      status={
        plan === null ? null : (
          <>
            {alert !== null && <span role="alert">{alert}</span>}
            <span>{"refusal" in plan ? plan.refusal : consequence(member.name, plan, refused === null)}</span>
            <div className="row-buttons">
              {"calls" in plan && (
                <Button
                  size="sm"
                  variant="danger"
                  aria-label={`Take out ${member.name}`}
                  disabled={sent !== null || sending}
                  onClick={() => void run(plan)}
                >
                  {sent !== null ? "Taking out…" : "Take out"}
                </Button>
              )}
              <Button
                size="sm"
                autoFocus
                disabled={sent !== null}
                onClick={() => {
                  setAsked(false);
                  setKept(true);
                }}
              >
                Keep
              </Button>
            </div>
          </>
        )
      }
    />
  );
}

/** On a narrow phone the line breaks before the `@`, not one letter before the end. */
const Email = ({ address }: { readonly address: string }) =>
  address.split(/(?=@)/).map((part, index) => (
    <Fragment key={part}>
      {index > 0 && <wbr />}
      {part}
    </Fragment>
  ));

const names = (all: readonly string[]) =>
  all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;

function consequence(name: string, plan: Extract<TakeOut, { calls: unknown }>, whole: boolean): string {
  const { calls, all, others, asks, approves } = plan;
  if (calls.length === 0) return `${name} is out already.`;
  if (all) return `${name} loses all access.`;
  return [
    ...(whole ? [] : [`${name} cannot go completely before Resume.`]),
    `${name} loses full control.`,
    ...(others.length === 0
      ? []
      : [`So ${others.length === 1 ? "does" : "do"} ${names(others)}, through the same group.`]),
    ...(asks.length === 0
      ? []
      : [`${names(asks)} then ${asks.length === 1 ? "needs" : "need"} an approval each time.`]),
    approves ? `${name} can still approve requests.` : "Other access stays.",
    "Change that after Resume.",
  ].join(" ");
}

/** What a person has to do after Resume: a number for each, and after Resume the way to do it. */
function Work({
  copy,
  made,
  onMade,
  ...props
}: Omit<PartProps, "copy"> & {
  /** null: nothing is left. */
  readonly copy: ReturnedCopy | null;
  readonly made: readonly MadeToken[];
  readonly onMade: (token: MadeToken) => void;
}) {
  const { returned, source, liveOf, onReload } = props;
  const after = returned !== "waits";
  const { machines = [], webhooks = [], secrets = [], sites = [] } = copy ?? {};
  const again = machines.filter((machine) => machine.state === "connect-again");
  const waiting = machines.filter((machine) => machine.state === "waiting");
  const ssh = machines.filter((machine) => machine.sshAgain);
  const keys = secrets.reduce((sum, secret) => sum + secret.keys.length, 0);
  const count = copy === null ? 0 : leftToDo(copy);
  // A webhook with a new token leaves the answer of kitshn, but keeps its place here.
  const [first, setFirst] = useState(webhooks);
  if (first.length === 0 && webhooks.length > 0) setFirst(webhooks);
  const tokens = new Map(made.map((each) => [webhookKey(each.webhook), each]));
  const open = new Set(webhooks.map(webhookKey));
  const hooks = [
    ...new Map(
      [...first, ...webhooks, ...made.map((each) => each.webhook)].map((each) => [webhookKey(each), each]),
    ),
  ].filter(([key]) => open.has(key) || tokens.has(key));
  const button = (label: string, name: string, onClick: (() => void) | undefined) =>
    onClick && (
      <Button size="sm" aria-label={`${label.replace("…", "")}: ${name}`} onClick={onClick}>
        {label}
      </Button>
    );
  const group = { after, now: props.now };

  if (count === 0 && hooks.length === 0 && (after || copy === null)) return null;
  return (
    <section aria-label={after ? "Left to do" : "To do after Resume"}>
      {!after && (
        <h3>
          To do after Resume <Tag>{String(count)}</Tag>
        </h3>
      )}
      {!after && count === 0 && (
        <p>Nothing. Machines, webhooks, secrets and Sites are as they were in the copy.</p>
      )}
      <ul className="rows return-work">
        {copy !== null && !copy.keySeen && (
          <Row
            icon="key"
            tone={after ? "warning" : "stone"}
            name="A new recovery key"
            text="Copies from now on open only with it. Save it in your password manager."
            now={props.now}
            {...(after && { action: button("Open copies", "recovery key", props.onOpenCopies) })}
          />
        )}
        {again.length > 0 && (
          <Group
            {...group}
            names={again.map((each) => each.name)}
            icon="machine"
            name={plural(again.length, "machine to connect again", "machines to connect again")}
            text={`${again.length === 1 ? "It does" : "They do"} not know this kitshn any more.${waiting.length > 0 ? ` ${waiting.length} more will connect alone.` : ""}`}
          >
            {again.map(({ cardId, name }) => (
              <Item key={cardId} name={name}>
                {after && button("Connect again…", name, props.onConnectAgain(cardId))}
              </Item>
            ))}
          </Group>
        )}
        {ssh.length > 0 && (
          <Group
            {...group}
            names={ssh.map((each) => each.name)}
            icon="command"
            name={`SSH on ${plural(ssh.length, "machine")}`}
            text="SSH through kitshn works again after one command on each."
          >
            {ssh.map(({ cardId, name }) => (
              <Item key={cardId} name={name}>
                {after && <SshCommand live={liveOf(cardId)} name={name} />}
              </Item>
            ))}
          </Group>
        )}
        {hooks.length > 0 && (
          <Group
            {...group}
            names={hooks.map(([, each]) => each.title)}
            icon="plug"
            name={
              webhooks.length === 0
                ? "Webhooks"
                : plural(webhooks.length, "webhook without a token", "webhooks without a token")
            }
            text={
              webhooks.length === 0
                ? "Each has a new token."
                : "The old tokens stopped. Give each service that calls kitshn a new one."
            }
          >
            {hooks.map(([key, webhook]) => {
              const name = `${webhook.title}, ${webhook.name}`;
              const token = tokens.get(key);
              return (
                <Item key={key} name={name}>
                  {token !== undefined ? (
                    <NewToken name={name} token={token} />
                  ) : (
                    after && (
                      <MakeToken
                        name={name}
                        make={async () => {
                          onMade({ ...(await source.webhookToken(webhook.cardId, webhook.action)), webhook });
                          onReload();
                        }}
                      />
                    )
                  )}
                </Item>
              );
            })}
          </Group>
        )}
        {keys > 0 && (
          <Group
            {...group}
            names={secrets.flatMap((secret) => secret.keys)}
            icon="key"
            name={plural(keys, "secret without a value", "secrets without a value")}
            text="They kept their name. Type each value again."
          >
            {secrets.map((secret) => (
              <Item key={secret.cardId} name={secret.name} detail={secret.keys.join(", ")}>
                {after && button("Open", secret.name, () => props.onOpenCard(secret.cardId))}
              </Item>
            ))}
          </Group>
        )}
        {sites.length > 0 && (
          <Group
            {...group}
            names={sites.map((each) => each.name)}
            icon="globe"
            name={plural(sites.length, "Site without files", "Sites without files")}
            text="A copy holds no files. Publish them again."
          >
            {sites.map(({ cardId, name }) => (
              <Item key={cardId} name={name}>
                {after && button("Open", name, () => props.onOpenCard(cardId))}
              </Item>
            ))}
          </Group>
        )}
        {copy?.combinedApprovals === "on" && (
          <Row
            icon="lock"
            tone={after ? "warning" : "stone"}
            name="Combined approvals are off"
            text="They were on. Settings says how they come on again."
            now={props.now}
            {...(after && { action: button("Settings", "combined approvals", props.onOpenSettings) })}
          />
        )}
      </ul>
      {!after && count > 0 && <p className="muted">You find this list in Health afterwards.</p>}
    </section>
  );
}

/** What is no work: the way back to the state before, what kitshn could not tell, and what it closed. */
function GoodToKnow({ copy, returned, now, onOpenCopies, onOpenSettings }: PartProps) {
  const waits = returned === "waits";
  const { unknown, state } = copy.addresses;
  const before = waits && copy.before !== null;
  const approvals = copy.combinedApprovals === "unknown";
  if (!before && !approvals && unknown.length === 0) return null;
  return (
    <section aria-labelledby="return-know">
      <h3 id="return-know">Good to know</h3>
      <ul className="rows">
        {before && (
          <Row
            icon="database"
            tone="stone"
            name="What was here before the return"
            text="kitshn kept a copy of it. What is gone may be in it."
            now={now}
            action={
              <Button size="sm" onClick={onOpenCopies}>
                Open copies
              </Button>
            }
          />
        )}
        {approvals && (
          <Row
            icon="lock"
            tone="stone"
            name="Combined approvals are off"
            text={"If you used them, Settings says how they come on again."}
            now={now}
            {...(!waits && {
              action: (
                <Button size="sm" onClick={onOpenSettings}>
                  Settings
                </Button>
              ),
            })}
          />
        )}
        {unknown.length > 0 && (
          <Group
            after={false}
            now={now}
            names={unknown}
            icon="cloud"
            name={plural(unknown.length, "address is not in the copy", "addresses are not in the copy")}
            text={
              state === "closing"
                ? "kitshn is closing them now. A card that gets the address opens it again."
                : "kitshn closed them, and nobody gets in. A card that gets the address opens it again."
            }
          >
            {unknown.map((address) => (
              <Item key={address} name={address} />
            ))}
          </Group>
        )}
      </ul>
    </section>
  );
}

/** One kind of work. After Resume its names stand open, because each has its own button. */
function Group(props: {
  readonly icon: IconName;
  readonly name: string;
  /** What it is about. A closed row says the first ones. */
  readonly names: readonly string[];
  readonly text: string;
  readonly after: boolean;
  readonly now: number;
  readonly children: ReactNode;
}) {
  const { icon, name, names, text, after, now, children } = props;
  const [toggled, setToggled] = useState(false);
  const open = toggled !== after;
  const more = names.length > 3 ? ` and ${names.length - 2} more` : "";
  const first = `${names.slice(0, more ? 2 : 3).join(", ")}${more}. `;
  return (
    <Row
      icon={icon}
      tone={after ? "warning" : "stone"}
      name={name}
      text={open ? text : first + text}
      now={now}
      open={open}
      onToggle={() => setToggled(!toggled)}
    >
      <ul className="return-items">{children}</ul>
    </Row>
  );
}

function Item({
  name,
  detail,
  children,
}: {
  readonly name: string;
  readonly detail?: string;
  readonly children?: ReactNode;
}) {
  return (
    <li>
      <span className="return-item">
        <strong>{name}</strong>
        {detail !== undefined && <span className="mono"> {detail}</span>}
      </span>
      {children}
    </li>
  );
}

function SshCommand({ live, name }: { readonly live: PlaceLive | undefined; readonly name: string }) {
  if (live === undefined) return <span className="muted">Connect it first.</span>;
  const { command, where } = sshInstallCommand(live);
  return (
    <>
      <CopyButton text={command} label={`Copy the command for ${name}`} idle="Copy command" />
      <span className="return-wide muted">{where}</span>
    </>
  );
}

function MakeToken({ name, make }: { readonly name: string; readonly make: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await make();
    } catch (error) {
      setFailed(messageOf(error));
    }
    setBusy(false);
  };
  return (
    <>
      <Button size="sm" aria-label={`New token: ${name}`} disabled={busy} onClick={() => void run()}>
        {busy ? "Making…" : "New token"}
      </Button>
      {failed !== null && (
        <span className="return-wide" role="alert">
          {failed}
        </span>
      )}
    </>
  );
}

/** Takes the place of the button that made it, and the focus. */
function NewToken({ name, token: { url, token } }: { readonly name: string; readonly token: WebhookToken }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <div ref={box} tabIndex={-1} className="return-token" role="group" aria-label={`New token: ${name}`}>
      <p>Give both to the service that calls it. The token shows only here.</p>
      <code className="ops-secret mono">{url}</code>
      <CopyButton text={url} label={`Copy the address: ${name}`} idle="Copy the address" />
      <code className="ops-secret mono">{token}</code>
      <CopyButton text={token} label={`Copy the token: ${name}`} idle="Copy the token" />
    </div>
  );
}
