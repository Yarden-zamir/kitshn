// What an owner sees after kitshn came back from a copy. Until the first Resume it says what is gone, who can control
// everything and what waits, with Resume always on the screen. After it, the same dialog lists what is left to do, and
// Health opens it. An owner reads this once in years, so every line says what it means for them.
import type { CardId, OpInput, ReturnedCopy, ReturnedMember, ReturnedState } from "@kitshn/core/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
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
  leftToDo,
  type ReturnedSource,
  type TakeOut,
  type TakeOutCall,
  type WebhookToken,
} from "./returned.ts";
import "./return-dialog.css";

const RESUME: OpInput<"pause.set"> = { paused: false };
const HOUR = 60 * 60_000;

/** `less than an hour`, `5 hours`, `3 days`. */
const span = (ms: number) =>
  ms < HOUR
    ? "less than an hour"
    : ms < 48 * HOUR
      ? plural(Math.round(ms / HOUR), "hour")
      : plural(Math.round(ms / (24 * HOUR)), "day");

export interface ReturnDialogProps {
  readonly source: ReturnedSource;
  /** undefined: nothing is left. */
  readonly returned: ReturnedState | undefined;
  readonly viewer: string;
  readonly now: number;
  /** Grows with each change of the map, so a thing that somebody did leaves the list. */
  readonly tick: number;
  readonly setPause: SetPause;
  /** How to take this Member out, or null for one who has to stay for now. */
  readonly takeOut: (member: ReturnedMember) => TakeOut | null;
  /** Runs it, reloads the map and says why it did not work. */
  readonly onTakeOut: (calls: readonly TakeOutCall[]) => Promise<void>;
  /** The OS of a machine that is connected. */
  readonly osOf: (cardId: CardId) => string | undefined;
  readonly onConnectAgain: (cardId: CardId) => (() => void) | undefined;
  readonly onOpenCard: (cardId: CardId) => void;
  readonly onOpenSettings: () => void;
  readonly onOpenCopies: () => void;
  readonly onClose: () => void;
}

export function ReturnDialog(props: ReturnDialogProps) {
  const { source, returned, now, tick, setPause, onClose } = props;
  const waits = returned === "waits";
  const read = useLoad(source.read, returned ?? "", tick);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  /** Kept over each reload, also when this was the last thing on the list. */
  const [tokens, setTokens] = useState<readonly (WebhookToken & { readonly name: string })[]>([]);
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
      if (!result.ok) setFailed("askId" in result ? "This waits for an approval." : result.error.message);
    } catch (error) {
      setFailed(messageOf(error));
    }
    setSending(false);
  };
  const copy = read.state.status === "ready" ? read.state.data : null;
  const done =
    returned === undefined ||
    (read.state.status === "ready" && (copy === null || (!waits && leftToDo(copy) === 0)));

  return (
    <Dialog
      open
      busy={sending}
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
          <Button disabled={sending} onClick={onClose}>
            Close
          </Button>
          {waits && (
            <Button
              variant="primary"
              disabled={sending || read.state.status === "loading"}
              onClick={() => void resume()}
            >
              {sending ? "Resuming…" : "Resume kitshn"}
            </Button>
          )}
        </>
      }
    >
      <div ref={top} tabIndex={-1} className="return-body">
        <Loaded state={read.state} what="what came back" onRetry={read.reload}>
          {(data) => (
            <>
              {waits && data !== null && <Before {...props} copy={data} onReload={read.reload} />}
              {waits && data === null && <p>Nothing changes until you resume.</p>}
              {!waits && (done || data === null) && <p>kitshn runs again. Nothing is left to do.</p>}
              {!waits && !done && data !== null && (
                <p>
                  kitshn runs again, from the copy of {copyTime(data.madeAt, now, true)}.{" "}
                  {plural(leftToDo(data), "thing is", "things are")} left to do. Each one leaves this list
                  when it is done.
                </p>
              )}
              {tokens.map(({ name, url, token }) => (
                <section key={token} className="return-token" aria-label={`New token for ${name}`}>
                  <h3>New token for {name}</h3>
                  <p>Give both to the service that calls it.</p>
                  <code className="ops-secret mono">{url}</code>
                  <CopyButton text={url} label="Copy the address" idle="Copy the address" />
                  <code className="ops-secret mono">{token}</code>
                  <CopyButton text={token} label="Copy the token" idle="Copy the token" />
                </section>
              ))}
              {data !== null && !done && (
                <Work
                  {...props}
                  copy={data}
                  onReload={read.reload}
                  onToken={(made) => setTokens((all) => [made, ...all])}
                />
              )}
              {waits && data !== null && <GoodToKnow {...props} copy={data} onReload={read.reload} />}
            </>
          )}
        </Loaded>
      </div>
    </Dialog>
  );
}

type PartProps = ReturnDialogProps & { readonly copy: ReturnedCopy; readonly onReload: () => void };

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
          {(!from.sameAccount || from.address !== window.location.host) &&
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
              <p className="muted">Agents, machines and tokens can go after Resume.</p>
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
  const { member, you, added, now, onTakeOut, onReload } = props;
  const [asked, setAsked] = useState<TakeOut | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [icon, kind] = KIND[member.kind];
  const control = member.fullControl !== "no";
  // While kitshn is closed, nobody can end single Wires of the others, so only whole Members go.
  const may = !you && (control || member.kind === "person" || member.kind === "repository");
  const run = async (calls: readonly TakeOutCall[]) => {
    setBusy(true);
    setFailed(null);
    try {
      await onTakeOut(calls);
      setAsked(null);
    } catch (error) {
      setFailed(messageOf(error));
    }
    setBusy(false);
    onReload();
  };
  return (
    <Row
      icon={icon}
      tone={control && !you ? "warning" : "stone"}
      name={member.name}
      text={[
        member.email ?? kind,
        ...(member.fullControl === "asks" ? ["needs an approval each time"] : []),
      ].join(", ")}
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
        asked === null && {
          action: (
            <Button
              size="sm"
              aria-label={`Take out ${member.name}`}
              onClick={() =>
                setAsked(props.takeOut(member) ?? { refusal: "This can only change after Resume." })
              }
            >
              Take out…
            </Button>
          ),
        })}
      status={
        asked !== null && (
          <>
            <span>{failed ?? ("refusal" in asked ? asked.refusal : consequence(member.name, asked))}</span>
            <div className="row-buttons">
              {"calls" in asked && (
                <Button size="sm" variant="danger" disabled={busy} onClick={() => void run(asked.calls)}>
                  {busy ? "Taking out…" : `Take out ${member.name}`}
                </Button>
              )}
              <Button
                size="sm"
                autoFocus
                disabled={busy}
                onClick={() => {
                  setAsked(null);
                  setFailed(null);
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

const consequence = (name: string, { all, others }: Extract<TakeOut, { calls: unknown }>) => {
  if (all) return `${name} loses all access.`;
  const too =
    others.length === 0
      ? ""
      : ` So ${others.length === 1 ? "does" : "do"} ${others.join(", ")}, through the same group.`;
  return `${name} loses full control.${too} Other access stays until you end it after Resume.`;
};

/** What a person has to do after Resume: a number for each, and after Resume the way to do it. */
function Work(
  props: PartProps & { readonly onToken: (made: WebhookToken & { readonly name: string }) => void },
) {
  const { copy, returned, source, osOf, onReload } = props;
  const after = returned !== "waits";
  const again = copy.machines.filter((machine) => machine.state === "connect-again");
  const waiting = copy.machines.filter((machine) => machine.state === "waiting");
  const ssh = copy.machines.filter((machine) => machine.sshAgain);
  const keys = copy.secrets.reduce((sum, secret) => sum + secret.keys.length, 0);
  const count = leftToDo(copy);
  const open = (label: string, onClick: (() => void) | undefined) =>
    onClick && (
      <Button size="sm" onClick={onClick}>
        {label}
      </Button>
    );
  const group = { after, now: props.now };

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
                {after && open("Connect again…", props.onConnectAgain(cardId))}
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
                {after && <SshCommand os={osOf(cardId)} name={name} />}
              </Item>
            ))}
          </Group>
        )}
        {copy.webhooks.length > 0 && (
          <Group
            {...group}
            names={copy.webhooks.map((each) => each.title)}
            icon="plug"
            name={plural(copy.webhooks.length, "webhook without a token", "webhooks without a token")}
            text="The old tokens stopped. Give each service that calls kitshn a new one."
          >
            {copy.webhooks.map(({ cardId, name, action, title }) => (
              <Item key={`${cardId} ${action}`} name={`${title}, ${name}`}>
                {after && (
                  <NewToken
                    make={async () => {
                      const made = await source.webhookToken(cardId, action);
                      props.onToken({ ...made, name: `${title}, ${name}` });
                      onReload();
                    }}
                  />
                )}
              </Item>
            ))}
          </Group>
        )}
        {keys > 0 && (
          <Group
            {...group}
            names={copy.secrets.flatMap((secret) => secret.keys)}
            icon="key"
            name={plural(keys, "secret without a value", "secrets without a value")}
            text="They kept their name. Type each value again."
          >
            {copy.secrets.map((secret) => (
              <Item key={secret.cardId} name={secret.name} detail={secret.keys.join(", ")}>
                {after && open("Open", () => props.onOpenCard(secret.cardId))}
              </Item>
            ))}
          </Group>
        )}
        {copy.sites.length > 0 && (
          <Group
            {...group}
            names={copy.sites.map((each) => each.name)}
            icon="globe"
            name={plural(copy.sites.length, "Site without files", "Sites without files")}
            text="A copy holds no files. Publish them again."
          >
            {copy.sites.map(({ cardId, name }) => (
              <Item key={cardId} name={name}>
                {after && open("Open", () => props.onOpenCard(cardId))}
              </Item>
            ))}
          </Group>
        )}
        {copy.combinedApprovals !== "off" && (
          <Row
            icon="lock"
            tone={after ? "warning" : "stone"}
            name="Combined approvals are off"
            text={
              copy.combinedApprovals === "on"
                ? "They were on. Turn them on again in Settings."
                : "Turn them on again in Settings if you used them."
            }
            now={props.now}
            {...(after && { action: open("Settings", props.onOpenSettings) })}
          />
        )}
      </ul>
      {!after && count > 0 && <p className="muted">You find this list in Health afterwards.</p>}
    </section>
  );
}

/** What needs nobody: the way back to the state before, and what kitshn found but leaves alone. */
function GoodToKnow({ copy, now, onOpenCopies }: PartProps) {
  const { unknown } = copy.addresses;
  if (copy.before === null && unknown.length === 0) return null;
  return (
    <section aria-labelledby="return-know">
      <h3 id="return-know">Good to know</h3>
      <ul className="rows">
        {copy.before !== null && (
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
        {unknown.length > 0 && (
          <Group
            after={false}
            now={now}
            names={unknown}
            icon="cloud"
            name={plural(unknown.length, "address is not in the copy", "addresses are not in the copy")}
            text="Cloudflare has them, and kitshn leaves them alone."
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

function SshCommand({ os, name }: { readonly os: string | undefined; readonly name: string }) {
  if (os === undefined) return <span className="muted">Connect it first.</span>;
  const { command, where } = sshInstallCommand(os);
  return (
    <>
      <CopyButton text={command} label={`Copy the command for ${name}`} idle="Copy command" />
      <span className="return-wide muted">{where}</span>
    </>
  );
}

function NewToken({ make }: { readonly make: () => Promise<void> }) {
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
      <Button size="sm" disabled={busy} onClick={() => void run()}>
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
