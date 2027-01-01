// Activated installations review every edit against the same revision, including
// ordinary invitations and removals. Only legacy maps send direct Wire operations.
import {
  canonicalJson,
  describedConditions,
  mayAskThemselves,
  LEVELS,
  isAddress,
  localTimeZone,
  normalAddress,
  personAt,
  cardTarget,
  duplicateNames,
  roomTarget,
  normalizeWireRequirements,
  parseWireRequirements,
  wireLimit,
  type WireId,
  type WireRequirement,
  receivesWire,
  getLeaf,
  leavesOf,
  type Graph,
  type Level,
  type Member,
  type MemberId,
  type Target,
  type Wire,
  KERNEL_SETS,
  SIGNED_IN_LINE,
  signedInWireProblem,
  takesSignedIn,
  type Asks,
  AT_PAGE,
  screenOf,
  askedMember,
  isAppRight,
} from "@kitshn/core/client";
import { Address } from "../primitives/Address.tsx";
import { Portrait } from "../primitives/Portrait.tsx";
import { IllustratedHeader } from "../primitives/IllustratedHeader.tsx";
import { Requirements, AT_PAGE_SAYS } from "./Requirements.tsx";
import { requirementError, type IdentityEdit, type IdentitySharing } from "../ask/identity-sharing.ts";
import { conditions, nameOf, titleOf, lifetime } from "./sharing.ts";
import { useState, type ReactNode } from "react";
import { MenuPopover } from "../primitives/Menu.tsx";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import { wireSetInput } from "./apply.ts";
import type { ShareInput } from "./GuestShare.tsx";
import { canApprove, canAssignMember, LEVEL_MARK, holdsEveryone, onTopRoom, opensToAnyone } from "./model.ts";
import type { Call } from "./source.ts";
import { useDraftHold } from "../lib/reload.ts";
import { UploadStarts } from "./UploadStarts.tsx";

/** An address that can be whole. One whose domain has no dot is still being typed, so it waits for a tap. */
const COMPLETE = /@.+\.[^.]{2,}$/;
const MINUTE = 60_000;
/** The levels that every form of a Wire offers. */
const LEVEL_NAME = { view: "View", use: "Use", control: "Control" } as const;
export const LEVEL_OPTIONS = LEVELS.map((level) => ({ value: level, label: LEVEL_MARK[level] }));

export const EXPIRY_PRESETS = [
  { value: "permanent", label: "Permanent", ms: null },
  { value: "15m", label: "15m", ms: 15 * MINUTE },
  { value: "1h", label: "1h", ms: 60 * MINUTE },
  { value: "24h", label: "24h", ms: 24 * 60 * MINUTE },
  { value: "7d", label: "7d", ms: 7 * 24 * 60 * MINUTE },
] as const;
export const EXPIRY_OPTIONS = EXPIRY_PRESETS.map(({ value, label }) => ({ value, label }));
/** A share for somebody who is not made yet. */
export interface NewShare {
  readonly target: Target;
  readonly level: Level;
  /** Empty: the full level. */
  readonly ops: readonly string[];
  readonly needsPasskey: boolean;
  readonly asks: Asks;
  /** `custom`: it ends at `end`. */
  readonly expiry: (typeof EXPIRY_PRESETS)[number]["value"] | "custom";
  readonly end: number | null;
}
/** `keep`: an edit leaves the end time of the Wire as it is. */
type Expiry = (typeof EXPIRY_PRESETS)[number]["value"] | "keep" | "custom" | (typeof EXTEND)[number]["label"];

const EXTEND = [
  { label: "+15m", ms: 15 * MINUTE },
  { label: "+1h", ms: 60 * MINUTE },
] as const;

/** The rule of an `ops` entry in the OpRegistry (`OpPattern` in packages/core/src/ops.ts): an op, `card.*` or `*`. */
const OP_NAME = /^(?:\*|[a-z][a-z0-9-]*\.(?:\*|[a-z][a-z0-9_]*))$/;
/** The largest `ops` list that the OpRegistry takes. */
const MAX_OPS = 50;
/**
 * Op names to offer before any Wire names one. Limit: the browser cannot read the plugin registry, so this list can
 * miss ops. Revisit when `/api/state` lists the op names of the installed plugins.
 */
const COMMON_OPS = ["exec.run", "compose.logs", "deploy.start", "secrets.read.*"] as const;

/** The op names to offer: the common ones and every op that a Wire of the graph names. */
export function opSuggestions(graph: Graph): string[] {
  const named = [...graph.wires.values()].flatMap((wire) => wire.ops ?? []);
  return [...new Set([...COMMON_OPS, ...named])].filter((op) => !isAppRight(op)).sort();
}

/** Whether any leaf of `who` can prove a passkey (guardrail 1: only a person can). */
export const passkeyHelps = (graph: Graph, who: MemberId) =>
  [...leavesOf(graph, who)].some((leaf) =>
    receivesWire({ needsPasskey: true }, getLeaf(graph, leaf).verifier),
  );

const endsAtOf = (expiry: Expiry, current: number | null, now: number): number | null => {
  if (expiry === "keep") return current;
  const extension = EXTEND.find((item) => item.label === expiry);
  if (extension) return Math.max(now, current ?? now) + extension.ms;
  const ms = EXPIRY_PRESETS.find((preset) => preset.value === expiry)?.ms ?? null;
  return ms === null ? null : now + ms;
};

const fieldsOf = ({ who, level, ops, needsPasskey, asks, endsAt }: Wire) => ({
  who,
  level,
  ops,
  needsPasskey,
  asks,
  endsAt,
});

/** The `ops` scope of a Wire: chips, a text input and quick-add buttons. Empty means the full level. */
export function OpsField({
  graph,
  ops,
  sent,
  onChange,
}: {
  readonly graph: Graph;
  readonly ops: readonly string[];
  /** The change was sent and is kept, so a name that nobody added holds nothing any more. */
  readonly sent?: boolean | undefined;
  readonly onChange: (ops: readonly string[]) => void;
}) {
  const [opText, setOpText] = useState("");
  useDraftHold(opText, sent ? opText : "");
  const opError =
    opText.trim() === "" || OP_NAME.test(opText.trim())
      ? ops.length >= MAX_OPS
        ? `A Wire names at most ${MAX_OPS} ops.`
        : null
      : "An op name looks like compose.logs. card.* names every card op, and * every op.";
  const addOp = (name: string) => {
    if (OP_NAME.test(name) && !ops.includes(name) && ops.length < MAX_OPS) onChange([...ops, name]);
  };
  return (
    <>
      <span className="label">Ops · empty means the full level</span>
      <div className="chips" role="list" aria-label="Ops">
        {ops.map((name) => (
          <span key={name} role="listitem" className="chip op-chip">
            <span className="mono">{name}</span>
            <button
              type="button"
              className="chip-x"
              aria-label={`Remove ${name}`}
              onClick={() => onChange(ops.filter((each) => each !== name))}
            >
              ✕
            </button>
          </span>
        ))}
        <input
          className="field op-input"
          aria-label="Add an op"
          aria-invalid={opError === null ? undefined : true}
          placeholder="compose.logs"
          value={opText}
          onChange={(event) => setOpText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== ",") return;
            event.preventDefault();
            const name = opText.trim();
            if (OP_NAME.test(name)) {
              addOp(name);
              setOpText("");
            }
          }}
        />
      </div>
      {opError !== null && <span className="field-error">{opError}</span>}
      <div className="pick" role="group" aria-label="Common ops">
        {opSuggestions(graph)
          .filter((name) => !ops.includes(name))
          .map((name) => (
            <Button key={name} size="sm" className="mono" onClick={() => addOp(name)}>
              + {name}
            </Button>
          ))}
      </div>
    </>
  );
}

const PAGE = 6;
function MemberChoices({
  members,
  selected,
  choose,
  label,
  graph,
  icon,
  guest,
}: {
  members: readonly Member[];
  selected: MemberId | null;
  choose: (id: MemberId) => void;
  label: string;
  graph?: Graph;
  icon?: (id: MemberId) => IconName;
  /** Takes an address that none of `members` has. The search then always shows. */
  guest?: { readonly address: string | null; readonly choose: (address: string | null) => void } | undefined;
}) {
  const [query, setQuery] = useState(guest?.address ?? "");
  const [limit, setLimit] = useState(PAGE);
  const crowded = members.length > PAGE || guest !== undefined;
  const [collapsed, setCollapsed] = useState<"initial" | "picked" | false>(
    selected !== null ? "initial" : false,
  );
  const select = (id: MemberId) => {
    choose(id);
    setCollapsed("picked");
  };
  const needle = query.trim().toLowerCase();
  const matches = members.filter((m) =>
    [
      m.name,
      m.id,
      m.kind === "leaf" ? m.verifier : m.kind,
      m.kind === "leaf" && m.verifier === "person" ? m.externalId : "",
    ].some((value) => value.toLowerCase().includes(needle)),
  );
  const current = members.find((m) => m.id === selected);
  /** Whom a whole address names: a person among `members`, or somebody new. */
  const named = (text: string) => {
    const address = normalAddress(text);
    if (!guest || !isAddress(address)) return null;
    const id = personAt(members, address);
    return id === null ? { address } : { id };
  };
  const typed = named(query);
  const unknown = typed?.address ?? null;
  /** A complete address is chosen as it is typed, and goes with the next letter that makes it another one. */
  const type = (text: string) => {
    const next = named(text);
    if (next?.address && COMPLETE.test(next.address)) guest?.choose(next.address);
    else if (next?.id) choose(next.id);
    else if (guest?.address || (typed?.id && typed.id === selected)) guest?.choose(null);
    setQuery(text);
    setLimit(PAGE);
  };
  const duplicates = duplicateNames(members);
  const choice = (m: Member) => (
    <Button
      key={m.id}
      size="sm"
      className={graph && holdsEveryone(graph, m.id) ? "everyone" : undefined}
      pressed={m.id === selected}
      onClick={() => select(m.id)}
    >
      {icon && <Portrait id={m.id} kind={icon(m.id)} size={22} />}
      <span>{m.name}</span>
      {duplicates.has(m.name.trim().toLowerCase()) && (
        <small className="mono">
          {m.kind === "leaf" ? m.verifier : m.kind} · {m.id}
        </small>
      )}
    </Button>
  );
  if (crowded && current && collapsed)
    return (
      <>
        {choice(current)}
        <Button size="sm" autoFocus={collapsed === "picked"} onClick={() => setCollapsed(false)}>
          Change recipient
        </Button>
      </>
    );
  const page = matches.slice(0, limit);
  return (
    <>
      {crowded && (
        <div className="member-search">
          <Field
            type="search"
            autoFocus={!!current}
            label={label}
            placeholder={guest ? "dana@example.com" : "Name, type or ID"}
            value={query}
            onChange={(e) => type(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.stopPropagation();
                e.preventDefault();
                type("");
              }
              // A whole address never means another person whose address holds it.
              const match = typed ? typed.id : matches.length === 1 ? matches[0]!.id : undefined;
              if (e.key === "Enter" && (typed || match)) {
                e.preventDefault();
                if (match) select(match);
                else if (unknown) guest?.choose(unknown);
              }
            }}
          />
          <span role="status" className="matrix-note">
            {matches.length
              ? matches.length + (matches.length === 1 ? " match" : " matches")
              : unknown
                ? "New here"
                : guest
                  ? "No matches. Type a whole email address to invite somebody new."
                  : "No matches"}
          </span>
        </div>
      )}
      {unknown && (
        <Button size="sm" pressed={guest?.address === unknown} onClick={() => guest?.choose(unknown)}>
          <Address address={unknown} />
          <Tag tone="violet">New guest</Tag>
        </Button>
      )}
      {current && !needle && !page.includes(current) && choice(current)}
      {page.map(choice)}
      {matches.length > limit && (
        <Button size="sm" onClick={() => setLimit(limit + PAGE)}>
          Show more ({matches.length - limit})
        </Button>
      )}
    </>
  );
}

/** A machine or a token has no eyes to read a request, so only people and their groups are offered. */
const hasPerson = (graph: Graph, id: MemberId) =>
  [...leavesOf(graph, id)].some((leaf) => {
    const member = graph.members.get(leaf);
    return member?.kind === "leaf" && member.verifier === "person";
  });

/** People first, then groups. Whoever is picked stays in sight. */
function ApproverChips({
  members,
  picked,
  toggle,
  icon,
}: {
  readonly members: readonly Member[];
  readonly picked: readonly MemberId[];
  readonly toggle: (id: MemberId) => void;
  readonly icon: (id: MemberId) => IconName;
}) {
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const duplicates = duplicateNames(members);
  const group = (m: Member) => (m.kind === "set" ? 1 : 0);
  const sorted = [...members].sort((a, b) => group(a) - group(b) || a.name.localeCompare(b.name));
  const needle = query.trim().toLowerCase();
  const found = sorted.filter((m) => [m.name, m.id].some((text) => text.toLowerCase().includes(needle)));
  const shown = all || needle ? found : found.filter((m, i) => i < PAGE || picked.includes(m.id));
  return (
    <>
      {(all || members.length > 3 * PAGE) && (
        <Field
          type="search"
          label="Find somebody who approves"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      {shown.map((m) => (
        <Button key={m.id} size="sm" pressed={picked.includes(m.id)} onClick={() => toggle(m.id)}>
          <Portrait id={m.id} kind={icon(m.id)} size={22} />
          <span>{m.name}</span>
          {duplicates.has(m.name.trim().toLowerCase()) && <small className="mono">{m.id}</small>}
        </Button>
      ))}
      {shown.length < found.length && (
        <Button size="sm" onClick={() => setAll(true)}>
          Show more ({found.length - shown.length})
        </Button>
      )}
    </>
  );
}

/** Who approves each call of a Wire: nobody (it runs at once), the person at the page, or one Member. */
export function AsksPicker({
  members,
  asks,
  onChange,
}: {
  readonly members: readonly Member[];
  readonly asks: Asks;
  readonly onChange: (asks: Asks) => void;
}) {
  return (
    <>
      <span className="label">Asks</span>
      <div className="pick" role="group" aria-label="Asks">
        <Button size="sm" pressed={asks === null} onClick={() => onChange(null)}>
          Runs at once
        </Button>
        <Button size="sm" pressed={asks === AT_PAGE} onClick={() => onChange(AT_PAGE)}>
          The person at the page
        </Button>
        <MemberChoices
          members={members}
          selected={askedMember(asks)}
          choose={onChange}
          label="Find an approver"
        />
      </div>
      {asks === AT_PAGE && <p className="matrix-note">{AT_PAGE_SAYS}</p>}
    </>
  );
}

export interface WireEditorProps {
  readonly identity?: IdentitySharing | undefined;
  /** `atOnce`: without the review in between. */
  readonly onReviewIdentity?: (edit: IdentityEdit, atOnce?: boolean) => void;
  readonly stale?: boolean;
  /** The change was sent and is kept, so this draft holds nothing any more. */
  readonly sent?: boolean;
  readonly canEdit?: boolean;
  readonly invite?: boolean;
  readonly canRemove?: boolean;
  readonly review?: boolean;
  readonly graph: Graph;
  readonly currentAccess?: ReactNode;
  readonly target: Target;
  /** null: a new Wire. */
  readonly wire: Wire | null;
  /** That Wire as it is now. Somebody can change it while this is open. null: it is gone. */
  readonly current?: Wire | null;
  /** The level of a new Wire: the tier whose `+` opened the editor. */
  readonly level: Level;
  readonly now: number;
  readonly memberIcon: (id: MemberId) => IconName;
  readonly onSend: (call: Call) => void;
  /** Reviews an invitation of an address that nobody on the map has. */
  readonly onShare?: ((share: ShareInput) => void) | undefined;
  readonly onClose: () => void;
  /** Opens the New Member wizard with this target and level, from the end of the Who picker. */
  readonly onNewMember?: ((share: NewShare) => void) | undefined;
}

/** Whether this Member would open things in front of a person: an agent, a device or a machine on a Screen. */
const asksOnScreen = (graph: Graph, target: Target, id: MemberId): boolean => {
  const card = target.targetKind === "card" ? graph.cards.get(target.targetId) : undefined;
  const member = graph.members.get(id);
  return (
    card !== undefined &&
    screenOf(card) !== null &&
    member?.kind === "leaf" &&
    !["person", "everyone", "view"].includes(member.verifier)
  );
};

export function WireEditor(props: WireEditorProps) {
  const { graph, target, wire, now } = props;
  const [selected, setWho] = useState<MemberId | null>(wire?.who ?? null);
  const [personId, setPersonId] = useState("");
  const [guest, setGuest] = useState<string | null>(null);
  const byId = props.invite && props.identity?.manageTrust && props.identity.partial;
  const who = byId && personId.trim() ? (personId.trim() as MemberId) : selected;
  const [level, setLevel] = useState<Level>(wire?.level ?? props.level);
  const [expiry, setExpiry] = useState<Expiry>(
    wire ? (props.review && wire.endsAt !== null && wire.endsAt <= now ? "custom" : "keep") : "permanent",
  );
  const [deadline, setDeadline] = useState("");
  const custom = expiry === "custom";
  const end = custom ? new Date(deadline).getTime() : null;
  const [checkedAt, setCheckedAt] = useState(now);
  const invalidEnd = end !== null && (!Number.isFinite(end) || end <= Math.max(now, checkedAt));
  const [ops, setOps] = useState<readonly string[]>(wire?.ops ?? []);
  const [asks, setAsks] = useState<Asks>(wire?.asks ?? null);
  const [needsPasskey, setNeedsPasskey] = useState(wire?.needsPasskey ?? false);

  const { identity } = props;
  const source = wire ? identity?.wires.get(wire.id) : undefined;
  const [began] = useState(source);
  const [rows, setRows] = useState<readonly WireRequirement[]>(() =>
    source ? normalizeWireRequirements(source) : [],
  );
  /**
   * Somebody shares a Screen with an agent, so the question on the page is the proposal. It stands in the same field where
   * anybody sees and changes it, and never takes the place of what they chose there.
   */
  const proposal = asks === AT_PAGE || (rows.length === 1 && rows[0]!.kind === "page");
  const [proposed, setProposed] = useState(false);
  const propose = (wanted: boolean) => {
    const untouched = proposed ? proposal : asks === null && rows.length === 0;
    if (!untouched || wanted === proposed) return;
    setProposed(wanted);
    setAsks(wanted ? AT_PAGE : null);
    setRows(wanted ? [{ kind: "page" }] : []);
    // View lets nobody open anything there.
    if (wanted && level === "view") setLevel("use");
  };
  const draft = [selected, personId, guest, level, expiry, deadline, ops, asks, needsPasskey, rows];
  useDraftHold(draft, props.sent ? draft : undefined);
  /** What somebody chose here stays, whatever becomes of the Wire meanwhile. */
  const gone = !!wire && props.current === null;
  const current = props.current ?? wire;
  const changed =
    !gone &&
    (canonicalJson(current) !== canonicalJson(wire) ||
      canonicalJson(source ?? null) !== canonicalJson(began ?? null));
  const extended = identity?.extendedWrites && !!props.onReviewIdentity;
  const error = identity && extended ? requirementError(rows, identity) : null;
  // Incomplete rows have an error of their own.
  const limit =
    identity && extended && !error
      ? wireLimit(
          {
            level,
            ops: ops.length ? ops : null,
            requirements: rows,
          },
          identity.trust.defaultAgeMs,
        )
      : null;
  const unsafe = props.stale === true || (!!identity && !extended);
  // A `place:*` set is for runOn only: the Worker refuses it as the holder or approver of a Wire.
  const members = [...graph.members.values()]
    .filter(
      (member) =>
        canAssignMember(member) && (member.id !== KERNEL_SETS.signedIn.id || takesSignedIn(graph, target)),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const memberName = (id: MemberId) => nameOf(graph, id);
  const passkeyOk = guest !== null || (who !== null && graph.members.has(who) && passkeyHelps(graph, who));

  /** A guest and their first Wire are one change, which cannot carry requirements of combined approvals. */
  const guestError =
    guest && extended && rows.length > 0
      ? "Invite this person without requirements. Add those to their Wire afterwards."
      : null;
  /** `access/signed-in`: the Worker takes only a plain view or use for it. */
  const signedInError =
    who === null
      ? null
      : signedInWireProblem(graph, {
          ...target,
          who,
          level,
          ops: ops.length === 0 ? null : ops,
          needsPasskey: extended ? rows.length > 0 : needsPasskey && passkeyOk,
          asks: extended ? null : asks,
        });
  const save = (atOnce = false) => {
    if (
      signedInError !== null ||
      (who === null && guest === null) ||
      guestError ||
      invalidEnd ||
      props.canEdit === false ||
      unsafe ||
      error
    )
      return;
    const at = Date.now();
    if (end !== null && end <= at) {
      setCheckedAt(at);
      return;
    }
    const endsAt = end ?? endsAtOf(expiry, current?.endsAt ?? null, at);
    if (guest !== null) {
      const timeZone = localTimeZone();
      props.onShare?.({
        ...(target.targetKind === "card" ? cardTarget(target.targetId) : roomTarget(target.targetId)),
        who: [{ create: { verifier: "person", externalId: guest } }],
        level,
        ops: ops.length === 0 ? null : ops,
        needsPasskey: !extended && needsPasskey,
        asks: extended ? null : asks,
        endsAt,
        ...(timeZone && { timeZone }),
      });
      return;
    }
    if (who === null) return;
    if (extended) {
      props.onReviewIdentity?.(
        {
          wires: [
            {
              ...(target.targetKind === "card" ? cardTarget(target.targetId) : roomTarget(target.targetId)),
              id: gone || !wire ? (crypto.randomUUID() as WireId) : wire.id,
              who,
              level,
              ops: ops.length ? ops : null,
              endsAt,
              requirements: parseWireRequirements(rows),
            },
          ],
        },
        atOnce,
      );
      return;
    }
    props.onSend({
      name: "wire.set",
      input: wireSetInput(target, wire?.id ?? null, {
        who,
        level,
        ops: ops.length === 0 ? null : ops,
        needsPasskey: needsPasskey && passkeyOk,
        asks,
        endsAt,
      }),
    });
    if (!props.review) props.onClose();
  };
  const blocked =
    (who === null && guest === null) ||
    !!guestError ||
    signedInError !== null ||
    invalidEnd ||
    !!error ||
    props.canEdit === false ||
    (who !== null && !members.some((m) => m.id === who) && !(byId && !graph.members.has(who)));
  const [more, setMore] = useState<{ x: number; y: number } | null>(null);
  /** A quick change of the end time of the existing Wire, sent at once. */
  const setEnd = (endsAt: number | null) => {
    if (!wire) return;
    props.onSend({ name: "wire.set", input: wireSetInput(target, wire.id, { ...fieldsOf(wire), endsAt }) });
  };

  const dismiss = (
    <>
      {wire && !gone && !unsafe && props.canRemove !== false && (
        <Button
          size="sm"
          variant="danger"
          onClick={() => {
            if (extended) {
              props.onReviewIdentity?.({ wires: [{ id: wire.id, delete: true }] });
              return;
            }
            props.onSend({ name: "wire.delete", input: { wireId: wire.id } });
            if (!props.review) props.onClose();
          }}
        >
          {props.review ? "Review removal" : "Revoke"}
        </Button>
      )}
      <Button size="sm" onClick={props.onClose}>
        Cancel
      </Button>
    </>
  );
  if (unsafe)
    return (
      <div className="wire-editor">
        {props.currentAccess}
        <p role="alert">
          {props.stale
            ? "Access changed. Reopen this Wire."
            : "Sharing is read-only for this account or installation."}
        </p>
        {dismiss}
      </div>
    );
  const holder = wire ? graph.members.get(wire.who) : undefined;
  const ofApp = wire?.ops?.some(isAppRight) === true;
  if (wire && (ofApp || props.canEdit === false || !holder || !canAssignMember(holder))) {
    return (
      <div className="wire-editor" role="group" aria-label={`Wire of ${memberName(wire.who)}`}>
        {props.currentAccess}
        {!props.review && <strong>{memberName(wire.who)}</strong>}
        {ofApp && (
          <p className="matrix-note">
            kitshn made this share with the yes to one app, so only its removal is here. The next deploy of
            the app asks again if it needs this.
          </p>
        )}
        <div className="matrix-actions">{dismiss}</div>
      </div>
    );
  }
  const card = target.targetKind === "card" ? graph.cards.get(target.targetId) : undefined;
  const room = card && graph.rooms.get(card.roomId);
  const expiryOptions = [
    ...(wire ? [{ value: "keep" as const, label: "Keep" }] : []),
    ...EXPIRY_OPTIONS,
    ...(props.review && current?.endsAt != null ? EXTEND.map(({ label }) => ({ value: label, label })) : []),
    ...(props.review ? [{ value: "custom" as const, label: "Until…" }] : []),
  ];

  const expiryControl = (
    <Segmented label="Expiry" options={expiryOptions} value={expiry} onChange={setExpiry} />
  );
  return (
    <div
      className={extended ? "wire-editor illustrated-editor" : "wire-editor"}
      role="group"
      aria-label={wire ? `Wire of ${memberName(wire.who)}` : "New Wire"}
    >
      {!extended && props.currentAccess}
      {extended && (
        <IllustratedHeader
          title="Sharing"
          action={
            <button type="button" aria-label="Close editor" onClick={props.onClose}>
              <Icon name="x" />
            </button>
          }
        >
          {room && (
            <>
              <Icon name="folder" />
              <bdi>{room.name}</bdi> ›{" "}
            </>
          )}
          <Icon name={card ? "file" : "folder"} />
          <bdi>{titleOf(graph, target)}</bdi>
        </IllustratedHeader>
      )}
      {gone ? (
        <p role="status">
          Somebody took this share away meanwhile. What you chose is still here, and makes a new share.
        </p>
      ) : changed && current ? (
        <p role="status">
          Somebody changed this share meanwhile. Now it is {LEVEL_NAME[current.level]} ·{" "}
          {conditions(graph, { ...current, ...(source && describedConditions(source)) })}. What you chose is
          still here.
        </p>
      ) : null}
      {wire === null ? (
        <>
          <span className="label">Who</span>
          <div className="pick" role="group" aria-label="Who">
            <MemberChoices
              graph={graph}
              members={members}
              selected={who}
              guest={
                props.invite && props.onShare
                  ? {
                      address: guest,
                      choose: (address) => {
                        setWho(null);
                        setPersonId("");
                        setGuest(address);
                      },
                    }
                  : undefined
              }
              choose={(id) => {
                setPersonId("");
                setGuest(null);
                setWho(id);
                propose(asksOnScreen(graph, target, id));
              }}
              label={props.invite && props.onShare ? "Name or email address" : "Find a Member"}
              icon={props.memberIcon}
            />
            {byId && guest === null && (
              <Field
                label="Invite by exact person ID"
                value={personId}
                onChange={(event) => {
                  setWho(null);
                  setPersonId(event.target.value);
                }}
              />
            )}
            {props.onNewMember && (
              <Button
                size="sm"
                disabled={invalidEnd || rows.length > 0}
                onClick={() =>
                  props.onNewMember?.({
                    target,
                    level,
                    ops,
                    needsPasskey: needsPasskey && (who === null || passkeyOk),
                    asks,
                    // Only an edit has the other choices.
                    expiry: expiry as NewShare["expiry"],
                    end,
                  })
                }
              >
                + Someone new…
              </Button>
            )}
            {props.onNewMember && rows.length > 0 && !guestError && (
              <p className="matrix-note">
                Somebody new starts without requirements. Add those to their Wire afterwards.
              </p>
            )}
          </div>
        </>
      ) : extended ? (
        <div className="recipient">
          <Portrait id={wire.who} kind={props.memberIcon(wire.who)} />
          <div>
            <strong>{memberName(wire.who)}</strong>
            <div className="muted">
              {{ view: "Can view", use: "Can use", control: "Can control" }[level]} {titleOf(graph, target)}
            </div>
          </div>
          <button type="button" onClick={props.onClose}>
            Change <Icon name="down" />
          </button>
        </div>
      ) : (
        !props.review && (
          <strong className="wire-who">
            <Icon name={props.memberIcon(wire.who)} /> {memberName(wire.who)}
          </strong>
        )
      )}

      {extended && props.currentAccess && (
        <details className="current-access">
          <summary>Current access</summary>
          {props.currentAccess}
        </details>
      )}
      <span className="label">{extended ? "Access level" : "Level"}</span>
      <Segmented
        label="Level"
        options={
          extended
            ? LEVELS.map((value) => ({
                ariaLabel: LEVEL_MARK[value],
                value,
                label: (
                  <>
                    <Icon name={value === "view" ? "eye" : value === "use" ? "bolt" : "sliders"} />{" "}
                    {LEVEL_NAME[value]}
                  </>
                ),
              }))
            : LEVEL_OPTIONS
        }
        value={level}
        onChange={setLevel}
      />
      {who === KERNEL_SETS.signedIn.id && (
        <p className="everyone-danger" role="note">
          {SIGNED_IN_LINE.text}
        </p>
      )}
      <UploadStarts
        graph={graph}
        now={now}
        change={
          who === null || ops.length > 0 || (extended ? rows.length > 0 : needsPasskey || asks !== null)
            ? null
            : { grant: { ...target, who: [who], level } }
        }
      />
      {who !== null && opensToAnyone(graph, who, level, target) && (
        <p className="everyone-danger" role="note">
          {`Anyone on the internet, signed in or not, gets ${LEVEL_MARK[level]} here${onTopRoom(target) ? " and on every Room and card" : ""}.`}
        </p>
      )}
      <>
        {extended ? (
          <details className="wire-option">
            <summary>
              <Icon name="clock" /> Expiry{" "}
              <span>
                {expiry === "keep"
                  ? lifetime(current?.endsAt ?? null)
                  : expiryOptions.find((o) => o.value === expiry)?.label}{" "}
                <Icon name="down" />
              </span>
            </summary>
            {expiryControl}
          </details>
        ) : (
          <>
            <span className="label">Expiry</span>
            {expiryControl}
          </>
        )}
        {custom && (
          <Field
            type="datetime-local"
            label={"Share until · " + Intl.DateTimeFormat().resolvedOptions().timeZone}
            value={deadline}
            onChange={(event) => setDeadline(event.target.value)}
            error={deadline && invalidEnd ? "Choose a future time." : null}
          />
        )}
        {!props.review && !identity && wire?.endsAt != null && (
          <div className="matrix-actions" role="group" aria-label="Timer">
            {EXTEND.map(({ label, ms }) => (
              <Button
                key={label}
                size="sm"
                onClick={() => setEnd(Math.max(Date.now(), current?.endsAt ?? now) + ms)}
              >
                {label}
              </Button>
            ))}
            <Button size="sm" onClick={() => setEnd(null)}>
              Make permanent
            </Button>
            {props.canRemove !== false && (
              <Button
                size="sm"
                onClick={() => {
                  setEnd(Date.now());
                }}
              >
                End now
              </Button>
            )}
          </div>
        )}

        {extended && identity ? (
          <>
            <details className="wire-option" open={!!wire?.ops}>
              <summary>
                <Icon name="stack" /> Operations{" "}
                <span>
                  {ops.length
                    ? ops.length + " selected"
                    : limit
                      ? "Limited by requirements"
                      : "All " + level + " operations"}{" "}
                  <Icon name="down" />
                </span>
              </summary>
              <div className="wire-options">
                <OpsField graph={graph} ops={ops} sent={props.sent} onChange={setOps} />
              </div>
            </details>
            <Requirements
              identity={identity}
              rows={rows}
              change={setRows}
              error={error}
              limit={limit}
              mayAsk={(approver) =>
                who !== null &&
                graph.members.has(who) &&
                graph.members.has(approver) &&
                mayAskThemselves(graph, who, approver)
              }
              nameOf={memberName}
              approvers={(picked, toggle) => (
                <ApproverChips
                  members={[...graph.members.values()].filter(
                    (m) => canApprove(m) && (hasPerson(graph, m.id) || picked.includes(m.id)),
                  )}
                  picked={picked}
                  toggle={toggle}
                  icon={props.memberIcon}
                />
              )}
            />
          </>
        ) : (
          <details open={!!wire?.ops || !!wire?.asks || !!wire?.needsPasskey}>
            <summary>Operations, approval and passkey</summary>
            <div className="wire-options">
              <OpsField graph={graph} ops={ops} sent={props.sent} onChange={setOps} />
              <AsksPicker members={members.filter(canApprove)} asks={asks} onChange={setAsks} />

              <Checkbox
                label="Needs a passkey"
                checked={needsPasskey && passkeyOk}
                disabled={!passkeyOk}
                onChange={(event) => setNeedsPasskey(event.target.checked)}
              />
              {who !== null && !passkeyOk && (
                <p className="matrix-note">Only a person can prove a passkey.</p>
              )}
            </div>
          </details>
        )}
      </>

      {guestError && <p role="alert">{guestError}</p>}
      {signedInError && <p role="alert">{signedInError}</p>}
      <div className="matrix-actions">
        <span className="split">
          <Button size="sm" variant="primary" disabled={blocked} onClick={() => save()}>
            {props.review ? "Review access" : wire ? "Save" : "Add Wire"}
            {extended && <span aria-hidden="true"> →</span>}
          </Button>
          {extended && who !== null && (
            <Button
              size="sm"
              variant="primary"
              className="split-more"
              aria-label="More ways to save"
              aria-haspopup="menu"
              disabled={blocked}
              onClick={(event) => {
                const { right, bottom } = event.currentTarget.getBoundingClientRect();
                setMore({ x: right, y: bottom + 4 });
              }}
            >
              ▾
            </Button>
          )}
        </span>
        {more && (
          <MenuPopover
            label="More ways to save"
            anchor={more}
            align="end"
            onClose={() => setMore(null)}
            items={[
              {
                id: "now",
                label: wire ? "Save without review" : "Share without review",
                disabled: opensToAnyone(graph, who!, level, target),
                hint: opensToAnyone(graph, who!, level, target)
                  ? "This opens it to anyone on the internet, so look at it once."
                  : "",
                onSelect: () => save(true),
              },
            ]}
          />
        )}
        {dismiss}
      </div>
    </div>
  );
}
