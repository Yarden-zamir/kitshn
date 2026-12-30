// The Member Inspector of the Who panel: who a Member is, what it reaches (by Room and card, from the core audience
// engine), its account and groups or, for an account or a group, its sign-ins or members, and its revoke or delete.
// Every change shows its matrix diff (`MatrixDiff`) and the local K-105 check before it runs.
import {
  isStandardVerifier,
  DEPLOY_SET_ID,
  EVERYONE_MEMBER_ID,
  isGuest,
  isSelfReportedSet,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  SIGNED_IN_LINE,
  childrenOf,
  type Graph,
  type IdentityMember,
  type Level,
  type Member,
  type MemberId,
  type OwnerNo,
  type RoomId,
  type SetMember,
  type Target,
  type Wire,
  type Asks,
  AT_PAGE,
  askedMember,
  isView,
  isOwnView,
  isActive,
  holdsQuestions,
  mayDo,
  screenOf,
} from "@kitshn/core/client";
import { useState, type KeyboardEvent, type PointerEvent, type ReactNode, useSyncExternalStore } from "react";
import { capital } from "../ask/consequences.ts";
import { wants, type AskView } from "../ask/model.ts";
import { resultNotice } from "../lib/plugin-op.ts";
import { isPausedView, pauseView, watchQuestions } from "../lib/page-questions.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { cx } from "../primitives/cx.ts";
import { Dot } from "../primitives/Dot.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Menu, type MenuItem } from "../primitives/Menu.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { kernelCall, wireSetInput } from "../rooms/apply.ts";
import type { DevicesSource } from "../rooms/devices.ts";
import { CardChip, MemberChip, RoomSwatch, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace, memberName } from "../rooms/face.ts";
import { kernelGate, worstGate } from "../rooms/impact.ts";
import { MatrixDiff, WireTags, memberIcon, timeLeft } from "../rooms/MatrixDiff.tsx";
import { canApprove, canJoin, isConnectedApp, LEVEL_MARK, opensToAnyone } from "../rooms/model.ts";
import { TargetChip, TargetPicker, targetLabel, type NewMemberLaunch } from "../rooms/NewMemberWizard.tsx";
import type { Call, RoomsSnapshot } from "../rooms/source.ts";
import type { PendingAction } from "../rooms/pending-actions.ts";
import type { RoomsStore } from "../rooms/store.ts";
import {
  AsksPicker,
  EXPIRY_OPTIONS,
  EXPIRY_PRESETS,
  LEVEL_OPTIONS,
  OpsField,
  WireEditor,
  passkeyHelps,
} from "../rooms/WireEditor.tsx";
import {
  callImpact,
  groupEditImpact,
  holds,
  memberAccessView,
  memberDeleteImpact,
  memberGroupsOf,
  pendingAsksOf,
  placeCardOf,
  setPreview,
  SIGNED_IN_TEXT,
  signInCandidates,
  whoKindOf,
  type CallImpact,
  type HolderMember,
  type ReachWire,
  type WhoKind,
} from "../rooms/who-model.ts";
import { useDraftHold, useHold } from "../lib/reload.ts";
import { plural } from "../lib/format.ts";

/** This viewer may not see the address, so the change leaves it out and the login stays. */
const shown = (externalId: string) => (externalId === "" ? {} : { externalId });

export const KIND_LABEL: Record<WhoKind, string> = {
  everyone: "Public",
  oauth: "Connected app",
  proxy_token: "Proxy token",
  identity: "Account",
  set: "Group",
  person: "Person",
  token: "Token",
  place: "Machine",
  repo: "Repo",
  view: "View",
};

/** The tile of a Member kind, as the directory and the Inspector show it. */
export function KindTile({ graph, member, large }: { graph: Graph; member: Member; large?: boolean }) {
  const card = placeCardOf(graph, member);
  return (
    <span className={cx("who-tile", `k-${whoKindOf(member)}`, large && "lg")} aria-hidden="true">
      <Icon name={memberIcon(member)} />
      {card !== null && (
        <span className="who-tile-pin">
          <Dot state={cardFace(card).status} />
        </span>
      )}
    </span>
  );
}

/** The inline editor that is open, one at a time. Escape closes it before it closes the panel. */
type Open =
  | { readonly kind: "grant" }
  | { readonly kind: "rename" }
  | { readonly kind: "add-group" }
  | { readonly kind: "danger" }
  | { readonly kind: "wire"; readonly wire: Wire }
  | { readonly kind: "leave"; readonly set: HolderMember }
  | { readonly kind: "join"; readonly set: HolderMember };

export interface WhoInspectorProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly member: Member;
  readonly store: RoomsStore;
  /** A change of this Member, or of a Wire that it holds, under way (`memberPending`). */
  readonly changing?: PendingAction | null | undefined;
  readonly devices: DevicesSource;
  readonly asks: readonly AskView[];
  readonly focused: boolean;
  readonly headingId: string;
  readonly onSelect: (memberId: MemberId) => void;
  readonly onToggleFocus: () => void;
  readonly onOpenNewMember: (launch: NewMemberLaunch) => void;
  readonly onEditMember: (memberId: MemberId) => void;
  readonly onOpenInbox: () => void;
  readonly onJumpRoom: (roomId: RoomId) => void;
  readonly nav: EntityNav;
  /** A press on the name and icon: a drag of them wires the Member onto the map (map-views/member-drag.tsx). */
  readonly onDragMember?: ((memberId: MemberId, event: PointerEvent<HTMLElement>) => void) | undefined;
}

export function WhoInspector(props: WhoInspectorProps) {
  const { graph, snapshot, now, member, store } = props;
  const [open, setOpen] = useState<Open | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [showIds, setShowIds] = useState(false);
  const everyone = member.id === EVERYONE_MEMBER_ID;
  const view = memberAccessView(graph, member.id, now);
  const pending = pendingAsksOf(member, props.asks);
  const placeCard = placeCardOf(graph, member);
  const close = () => {
    setOpen(null);
    setAlert(null);
  };

  /** Runs calls after the local checks; closes the editor when they all ran. */
  const send = async (calls: readonly Call[], done?: () => void) => {
    const refusal = callImpact(graph, snapshot, calls, [], now).refusal;
    if (refusal !== null) {
      setAlert(refusal);
      return false;
    }
    setSending(true);
    const results = await store.runBatch(calls);
    setSending(false);
    const failed = results.find((result) => !result.ok);
    if (failed !== undefined || results.length < calls.length) {
      setAlert(failed === undefined ? "The change did not run." : resultNotice(failed));
      return false;
    }
    close();
    done?.();
    return true;
  };

  const leaf = member.kind === "leaf" ? member : null;
  const guest = isGuest(member) ? member : null;
  const external = leaf?.verifier === "token" || leaf?.verifier === "place" ? leaf.externalId : null;
  const group = member.kind === "set" ? member : null;
  const account = member.kind === "identity" ? member : null;
  /** An account or a group: the Inspector edits its children. */
  const holder = account ?? group;
  /** An automated set (`all:people`, `place:docker`): its keeper holds its members, so nothing here edits it. */
  const app = isConnectedApp(member);
  /** `member.set` never writes these: nobody signs in as a view, and a proxy token is issued anew. */
  const fixed = isView(member) || leaf?.verifier === "proxy_token";
  const automated = group?.managedBy !== undefined;
  const dragMember = props.onDragMember;
  /** A `place` set holds what each daemon reports of itself: it picks machines and takes no Wire. */
  const reported = isSelfReportedSet(group ?? undefined);
  const menu: MenuItem[] = [
    ...((leaf !== null || account !== null) && !everyone && canJoin(member)
      ? [{ id: "join", label: "Add to group…", onSelect: () => setOpen({ kind: "add-group" }) }]
      : []),
    ...(!everyone && !automated && !app && !fixed
      ? [{ id: "edit", label: "Edit identity…", onSelect: () => props.onEditMember(member.id) }]
      : []),
    {
      id: "copy",
      label: "Copy member ID",
      onSelect: () => void navigator.clipboard?.writeText(member.id).catch(() => {}),
    },
    ...(leaf?.verifier === "token"
      ? [
          {
            id: "revoke",
            label: "Revoke device / token…",
            danger: true,
            onSelect: () => setOpen({ kind: "danger" }),
          },
        ]
      : []),
    ...(!everyone &&
    !automated &&
    member.id !== DEPLOY_SET_ID &&
    leaf?.verifier !== "place" &&
    !(isView(member) && isOwnView(member)) &&
    leaf?.verifier !== "token"
      ? [
          {
            id: "delete",
            label: group
              ? "Delete group…"
              : account
                ? "Delete account…"
                : app
                  ? "Disconnect app…"
                  : "Delete member…",
            danger: true,
            onSelect: () => setOpen({ kind: "danger" }),
          },
        ]
      : []),
  ];

  // `wire.set` needs control on the target, which the composer picks; a Pause refuses it on every target.
  const paused = snapshot.pauseMode !== "off";
  const grantButton = reported ? (
    <span className="muted">{`${member.name} picks machines for runOn and holds no Wire.`}</span>
  ) : (
    <Button
      size="sm"
      variant="primary"
      disabled={paused}
      pressed={open?.kind === "grant"}
      onClick={() => setOpen(open?.kind === "grant" ? null : { kind: "grant" })}
    >
      + Grant access
    </Button>
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || open === null) return;
    event.stopPropagation();
    close();
  };

  return (
    <div className="who-insp-body" onKeyDown={onKeyDown}>
      <header className="who-insp-head">
        <div className="who-ident">
          <span
            className={cx("who-ident-icon", dragMember && "who-drag-handle")}
            onPointerDown={(event) => dragMember?.(member.id, event)}
          >
            <KindTile graph={graph} member={member} large />
          </span>
          <div className="who-ident-text">
            <div className="who-title-row">
              <h3
                id={props.headingId}
                tabIndex={-1}
                className={cx(dragMember && "who-drag-handle")}
                onPointerDown={(event) => dragMember?.(member.id, event)}
              >
                {member.name}
              </h3>
              <Tag tone={everyone ? "green" : group ? "violet" : account ? "accent" : "plain"}>
                {KIND_LABEL[whoKindOf(member)]}
              </Tag>
              {guest && <Tag tone="violet">Guest</Tag>}
              {placeCard !== null && (
                <Tag tone={cardFace(placeCard).status === "online" ? "green" : "coral"}>
                  {cardFace(placeCard).status}
                </Tag>
              )}
            </div>
            {external === null && (
              <span className="who-ext">
                {app ? (
                  "It signs in with its own connection. Its Wires say what it may do."
                ) : everyone ? (
                  "Built-in identity"
                ) : member.id === KERNEL_SETS.signedIn.id ? (
                  SIGNED_IN_TEXT
                ) : group ? (
                  `${plural(group.memberIds.length, "member")} · ${setPreview(graph, group)}`
                ) : account ? (
                  `${plural(account.leafIds.length, "sign-in")} · ${setPreview(graph, account)}`
                ) : leaf?.externalId === "" ? (
                  "Only they and whoever manages all Members see the address."
                ) : (
                  <>
                    <span className="mono clip">{leaf?.externalId}</span>
                    {leaf && <CopyButton text={leaf.externalId} label={`Copy ${leaf.externalId}`} />}
                  </>
                )}
              </span>
            )}
            <div>
              <Button size="sm" aria-expanded={showIds} onClick={() => setShowIds(!showIds)}>
                {showIds ? "Hide" : "Show"} {external === null ? "member ID" : "IDs"}
              </Button>
              {showIds && (
                <>
                  <div className="who-ext">
                    <span>
                      Member ID <span className="mono">{member.id}</span>
                    </span>
                    <CopyButton text={member.id} label="Copy member ID" />
                  </div>
                  {external !== null && (
                    <div className="who-ext">
                      <span>
                        External ID <span className="mono">{external}</span>
                      </span>
                      <CopyButton text={external} label="Copy external ID" />
                    </div>
                  )}
                </>
              )}
            </div>
            {props.changing && (
              <span className="who-pending" role="status">
                {props.changing.passkey ? "🔑 Updating: waits for your passkey…" : "⏳ Updating…"}
              </span>
            )}
          </div>
        </div>
        <div className="who-actions" role="group" aria-label="Actions">
          {paused && grantButton ? <Tooltip content="kitshn is paused.">{grantButton}</Tooltip> : grantButton}
          <Button size="sm" pressed={props.focused} onClick={props.onToggleFocus}>
            Focus on map
          </Button>
          {!everyone && !automated && !app && !fixed && (
            <Button size="sm" pressed={open?.kind === "rename"} onClick={() => setOpen({ kind: "rename" })}>
              Rename
            </Button>
          )}
          <Menu label="More actions" items={menu} />
        </div>
        {open?.kind === "rename" && (
          <RenameForm
            member={member}
            sending={sending}
            onCancel={close}
            onSave={(call) => void send([call])}
          />
        )}
      </header>

      {pending.length > 0 && (
        <div className="panel-note" role="note">
          <strong>{plural(pending.length, "pending request")}</strong>
          {pending.map((ask) => (
            <p key={ask.id}>
              {`${memberName(graph, ask.caller.id, ask.caller.name)} wants to ${wants(ask)} · ${timeLeft(ask.expiresAt, now)} left`}
            </p>
          ))}
          <Button size="sm" onClick={props.onOpenInbox}>
            Review in Inbox
          </Button>
        </div>
      )}

      {alert !== null && (
        <p className="matrix-alert" role="alert">
          {alert}
        </p>
      )}

      <Noes key={member.id} {...props} />

      {leaf !== null && (
        <Questions
          graph={graph}
          member={member}
          now={now}
          sending={sending}
          onSet={(call) => void send([call])}
        />
      )}

      <section className="who-section" aria-label="What they can reach">
        <div className="who-sec-head">
          <span className="label">What they can reach</span>
        </div>
        {open?.kind === "grant" && (
          <GrantComposer
            graph={graph}
            snapshot={snapshot}
            now={now}
            member={member}
            sending={sending}
            onCancel={close}
            onGrant={(call) => void send([call])}
          />
        )}
        {view.global.length > 0 && (
          <div className="who-reach global" role="group" aria-label="Global · via kitshn">
            <div className="who-reach-head">
              <Icon name="admin" />
              <strong>Global · via kitshn</strong>
              <Tag tone="accent">ALL</Tag>
            </div>
            <p className="muted">Reaches every Room and Card on the map.</p>
            <WireChips
              graph={graph}
              now={now}
              wires={view.global}
              everyone={everyone}
              onWire={(wire) => setOpen({ kind: "wire", wire })}
              onVia={props.onSelect}
            />
          </div>
        )}
        {view.rooms.map((reach) => (
          <div
            key={reach.room.id}
            className={cx("who-reach", `reach-${reach.level}`)}
            role="group"
            aria-label={`Reach in ${reach.room.name}`}
          >
            <div className="who-reach-head">
              <RoomSwatch room={reach.room} />
              <strong className="clip">{reach.room.name}</strong>
              <Tag tone={reach.level === "control" ? "coral" : reach.level === "use" ? "warning" : "info"}>
                {LEVEL_MARK[reach.level]}
              </Tag>
              <Button size="sm" onClick={() => props.onJumpRoom(reach.room.id)}>
                Focus ↗
              </Button>
            </div>
            {reach.wires.length > 0 && (
              <WireChips
                graph={graph}
                now={now}
                wires={reach.wires}
                everyone={everyone}
                onWire={(wire) => setOpen({ kind: "wire", wire })}
                onVia={props.onSelect}
              />
            )}
            {reach.cards.length > 0 && (
              <div className="who-reach-cards">
                {reach.cards.map(({ card, wires }) => (
                  <div key={card.id} className="who-reach-card">
                    <CardChip card={card} nav={props.nav} />
                    <WireChips
                      graph={graph}
                      now={now}
                      wires={wires}
                      everyone={everyone}
                      onWire={(wire) => setOpen({ kind: "wire", wire })}
                      onVia={props.onSelect}
                    />
                  </div>
                ))}
              </div>
            )}
            {reach.inherited.length > 0 && <InheritedCards cards={reach.inherited} nav={props.nav} />}
          </div>
        ))}
        {view.global.length === 0 && view.rooms.length === 0 && open?.kind !== "grant" && (
          <div className="panel-note">
            <p>
              {!snapshot.admin
                ? "Nothing that you can see. They can have access where you do not look."
                : member.kind === "identity"
                  ? "No wires on this account yet. Grant access on a Room or Card, or add this account to a group (linked sign-ins below may still hold their own wires)."
                  : "No active access yet. Grant access on a Room or Card, or add this member to a group."}
            </p>
            {grantButton}
          </div>
        )}
        {open?.kind === "wire" && (
          <WireEdit
            graph={graph}
            wire={open.wire}
            now={now}
            onSend={(call) => void send([call])}
            onClose={close}
          />
        )}
      </section>

      {holder !== null && member.id !== KERNEL_SETS.signedIn.id && (
        <GroupEditor
          // A saved edit starts a fresh draft.
          key={childrenOf(holder).join(" ")}
          graph={graph}
          snapshot={snapshot}
          now={now}
          group={holder}
          readOnly={automated}
          sending={sending}
          onSelect={props.onSelect}
          onSave={(call) => send([call])}
          onOpenNewMember={props.onOpenNewMember}
        />
      )}
      {guest && (
        <section className="who-section" aria-label="Guest">
          <div className="who-sec-head">
            <span className="label">Guest</span>
            <Button
              size="sm"
              disabled={sending}
              onClick={() => {
                const { id: memberId, name, externalId } = guest;
                void send([
                  {
                    name: "member.set",
                    input: {
                      memberId,
                      name,
                      kind: "leaf",
                      verifier: "person",
                      ...shown(externalId),
                      guest: false,
                    },
                  },
                ]);
              }}
            >
              Make a full Member
            </Button>
          </div>
          <p className="matrix-note">
            They get only what is shared with them, and leave with their last share. A full Member stays, and
            also gets everything that All people can open.
          </p>
        </section>
      )}
      {group === null && !everyone && canJoin(member) && (
        <LeafGroups
          graph={graph}
          snapshot={snapshot}
          now={now}
          member={member}
          open={open}
          sending={sending}
          onOpen={setOpen}
          onCancel={close}
          onSelect={props.onSelect}
          onApply={(call) => void send([call])}
          onOpenNewMember={props.onOpenNewMember}
        />
      )}

      <DangerZone
        graph={graph}
        snapshot={snapshot}
        now={now}
        member={member}
        open={open?.kind === "danger"}
        sending={sending}
        nav={props.nav}
        onOpen={() => setOpen({ kind: "danger" })}
        onCancel={close}
        onSelectWire={(wire) => setOpen({ kind: "wire", wire })}
        onDelete={(call) => void send([call])}
        onRevoke={async () => {
          setSending(true);
          try {
            const { serviceTokenDeleted } = await props.devices.revoke(member.id);
            if (!serviceTokenDeleted)
              store.setNotice(
                `${member.name} is gone from kitshn, but its Access service token stays. Delete it in Cloudflare Zero Trust (Service Auth) unless something else uses it.`,
              );
            close();
          } catch (error) {
            setAlert(error instanceof Error ? error.message : String(error));
          }
          setSending(false);
        }}
      />
    </div>
  );
}

/** What people said no to, for the Member of a repository. Each holds until somebody lets it ask again. */
function Noes({ graph, snapshot, member, devices }: WhoInspectorProps) {
  const noes = snapshot.noes?.filter(({ memberId }) => memberId === member.id) ?? [];
  const [sending, setSending] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (noes.length === 0 && notice === null) return null;
  const again = async ({ request }: OwnerNo) => {
    setSending(request);
    try {
      await devices.askAgain(request);
      setNotice(`${member.name} can ask again. Nothing else changed.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
    setSending(null);
  };
  return (
    <section className="who-section" aria-label="Somebody who may decide said no">
      <div className="who-sec-head">
        <span className="label">Somebody who may decide said no</span>
      </div>
      {noes.map((no) => (
        <div key={no.request} className="who-no">
          <p>
            {no.text ?? "Something that it asked for."}
            <span className="muted">{` ${new Date(no.at).toLocaleDateString(undefined, { dateStyle: "medium" })}${no.by === null ? "" : `, ${memberName(graph, no.by)}`}`}</span>
          </p>
          {/* kitshn sends the words only to who may take the no back. */}
          {no.text !== null && (
            <Button size="sm" disabled={sending !== null} onClick={() => void again(no)}>
              Let it ask again
            </Button>
          )}
        </div>
      ))}
      {noes.length > 0 && (
        <p className="matrix-note">
          No run asks for this again until somebody lets it, or until its recipe needs something else.
          {noes.some(({ text }) => text === null) &&
            " Ask an owner: they can let it here, or share deploy.ask_again on the Room kitshn with you."}
        </p>
      )}
      {notice !== null && <p role="status">{notice}</p>}
    </section>
  );
}

const onScreenCard = (graph: Graph, wire: Wire) => {
  const card = wire.targetKind === "card" ? graph.cards.get(wire.targetId) : undefined;
  return card !== undefined && screenOf(card) !== null;
};
/** What a share lets a view do, in one short line. */
function shareWords(graph: Graph, wire: Wire): string {
  const place = targetLabel(graph, wire);
  const all = wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID;
  if (wire.ops !== null)
    return wire.ops
      .map((op) => capital(mayDo(op, { kind: wire.targetKind, name: all ? "all of kitshn" : place })))
      .join(", ");
  const [can, everything] = {
    view: ["See", "See everything in kitshn"],
    use: ["Use", "Use everything in kitshn"],
    control: [wire.targetKind === "room" ? "Everything in" : "Everything with", "Everything in kitshn"],
  }[wire.level] as [string, string];
  return all ? everything : `${can} ${place}`;
}

/**
 * Whether kitshn asks its person before a view changes something. "Do not ask again" on a question ends that, and it comes
 * back here. Each share of the view has its own answer.
 */
function Questions(props: {
  readonly graph: Graph;
  readonly member: Member;
  readonly now: number;
  readonly sending: boolean;
  readonly onSet: (call: Call) => void;
}) {
  const { graph, member, now } = props;
  const view = isView(member);
  // Whoever is no view meets a page only on a Screen.
  const wires = [...graph.wires.values()].filter(
    (wire) => wire.who === member.id && isActive(wire, now) && (view || onScreenCard(graph, wire)),
  );
  const pausedNow = useSyncExternalStore(watchQuestions, () => isPausedView(member.id));
  if (wires.length === 0 && !pausedNow) return null;
  return (
    <section className="who-section" aria-label="Questions">
      <div className="who-sec-head">
        <span className="label">Questions</span>
      </div>
      <p className="muted">
        {view
          ? "kitshn can ask you before this view changes something or reads a secret, and shows what it is. It never asks before the view only looks."
          : "kitshn can ask whoever is at the page before this Member opens something there."}
      </p>
      {pausedNow && (
        <div className="who-question">
          <span>You paused {view ? "this view" : "this Member"} in this tab.</span>
          <Button size="sm" onClick={() => pauseView(member.id, false)}>
            Let it go on
          </Button>
        </div>
      )}
      {wires.map((wire) => {
        const { who, level, ops, needsPasskey, endsAt } = wire;
        const set = (asks: Asks) =>
          props.onSet({
            name: "wire.set",
            input: wireSetInput(wire, wire.id, { who, level, ops, needsPasskey, asks, endsAt }),
          });
        const may = shareWords(graph, wire);
        const approver = askedMember(wire.asks);
        return (
          <div key={wire.id} className="who-question">
            <span>{may}</span>
            {view && approver === null && wire.asks === null && !holdsQuestions(wire) ? (
              <span className="muted">Nothing to ask. It only looks.</span>
            ) : approver === null ? (
              <div className="pick" role="group" aria-label={`Questions for ${may}`}>
                <Button
                  size="sm"
                  disabled={props.sending}
                  pressed={wire.asks === AT_PAGE}
                  onClick={() => set(AT_PAGE)}
                >
                  Ask me first
                </Button>
                <Button
                  size="sm"
                  disabled={props.sending}
                  pressed={wire.asks === null}
                  onClick={() => set(null)}
                >
                  Do not ask
                </Button>
              </div>
            ) : (
              <Tag>asks {graph.members.get(approver)?.name ?? "somebody whom you do not see"}</Tag>
            )}
          </div>
        );
      })}
    </section>
  );
}

/** The Wire chips of a reach block: solid for the Member's own Wire (it opens an editor), dashed when inherited. */
function WireChips(props: {
  readonly graph: Graph;
  readonly now: number;
  readonly wires: readonly ReachWire[];
  readonly everyone: boolean;
  readonly onWire: (wire: Wire) => void;
  readonly onVia: (memberId: MemberId) => void;
}) {
  const { graph, now } = props;
  return (
    <div className="who-chips">
      {props.wires.map(({ wire, via, bypass }) => {
        const on =
          wire.targetKind === "room" && graph.rooms.get(wire.targetId)?.parentRoomId != null
            ? (graph.rooms.get(wire.targetId)?.name ?? null)
            : null;
        const body: ReactNode = (
          <>
            <span className="chip-tag">{LEVEL_MARK[wire.level]}</span>
            {on !== null && <span className="chip-tag">on {on}</span>}
            <WireTags graph={graph} wire={wire} via={null} now={now} />
            {props.everyone && (bypass ? <Tag tone="green">BYPASS</Tag> : <Tag tone="warning">SCOPED</Tag>)}
          </>
        );
        if (via === null)
          return (
            <button
              key={wire.id}
              type="button"
              className={cx("chip", props.everyone && "everyone")}
              aria-label={`Edit the ${LEVEL_MARK[wire.level]} Wire on ${targetLabel(graph, wire)}`}
              onClick={() => props.onWire(wire)}
            >
              {body}
            </button>
          );
        return (
          <span key={wire.id} className="chip inherited">
            {body}
            <button type="button" className="chip-tag who-via" onClick={() => props.onVia(via.id)}>
              via {via.name}
            </button>
          </span>
        );
      })}
    </div>
  );
}

function InheritedCards({
  cards,
  nav,
}: {
  readonly cards: readonly Parameters<typeof CardChip>[0]["card"][];
  readonly nav: EntityNav;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="who-reach-cards">
      <Button size="sm" aria-expanded={shown} onClick={() => setShown(!shown)}>
        {`${plural(cards.length, "card")} inherit Room access ${shown ? "▾" : "▸"}`}
      </Button>
      {shown && (
        <div className="who-chips">
          {cards.map((card) => (
            <CardChip key={card.id} card={card} nav={nav} />
          ))}
        </div>
      )}
    </div>
  );
}

function WireEdit(props: {
  readonly graph: Graph;
  readonly wire: Wire;
  readonly now: number;
  readonly onSend: (call: Call) => void;
  readonly onClose: () => void;
}) {
  const { graph, wire } = props;
  return (
    <div className="who-sub" role="group" aria-label={`Wire on ${targetLabel(graph, wire)}`}>
      <div className="who-sub-head">
        <TargetChip graph={graph} target={wire} />
      </div>
      <WireEditor
        graph={graph}
        target={wire}
        wire={wire}
        level={wire.level}
        now={props.now}
        memberIcon={(id) => {
          const member = graph.members.get(id);
          return member ? memberIcon(member) : "person";
        }}
        onSend={props.onSend}
        onClose={props.onClose}
      />
    </div>
  );
}

function RenameForm(props: {
  readonly member: Member;
  readonly sending: boolean;
  readonly onCancel: () => void;
  readonly onSave: (call: Call) => void;
}) {
  const { member } = props;
  const [name, setName] = useState(member.name);
  useDraftHold(name);
  const trimmed = name.trim();
  const ready = trimmed !== "" && trimmed.length <= 80 && trimmed !== member.name;
  const save = () => {
    if (!ready) return;
    const base = { memberId: member.id, name: trimmed };
    if (member.kind === "leaf") {
      if (member.verifier === "everyone" || !isStandardVerifier(member.verifier)) return;
      props.onSave({
        name: "member.set",
        input: { ...base, kind: "leaf", verifier: member.verifier, ...shown(member.externalId) },
      });
      return;
    }
    props.onSave({
      name: "member.set",
      input:
        member.kind === "set"
          ? { ...base, kind: "set", memberIds: [...member.memberIds] }
          : { ...base, kind: "identity", leafIds: [...member.leafIds] },
    });
  };
  return (
    <form
      className="who-rename"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <Field
        label="Name"
        value={name}
        maxLength={80}
        autoFocus
        onChange={(event) => setName(event.target.value)}
      />
      <Button size="sm" variant="primary" type="submit" disabled={!ready || props.sending}>
        Save
      </Button>
      <Button size="sm" onClick={props.onCancel}>
        Cancel
      </Button>
    </form>
  );
}

/** The previews of a change: a coral K-105 or graph refusal, or one matrix diff per target. */
function ImpactBlocks({
  graph,
  snapshot,
  now,
  impact,
}: {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly impact: CallImpact;
}) {
  if (impact.refusal !== null)
    return (
      <p className="matrix-alert" role="alert">
        {impact.refusal.includes("K-105") ? `Blocked by K-105: ${impact.refusal}` : impact.refusal}
      </p>
    );
  if (impact.diffs.length === 0) return <p className="matrix-diff-none">No one gains or loses access.</p>;
  return (
    <>
      {impact.diffs.map(({ target, diff, empty }) => (
        <div
          key={`${target.targetKind}:${target.targetId}`}
          className="who-impact"
          role="group"
          aria-label={`Access of ${targetLabel(graph, target)}`}
        >
          <div className="who-impact-head">
            <TargetChip graph={graph} target={target} />
            {target.targetKind === "room" && target.targetId === KITSHN_ROOM_ID ? (
              <span className="muted">Every Room and card</span>
            ) : (
              empty && <span className="muted">Empty Room · future cards here inherit this Wire.</span>
            )}
          </div>
          <MatrixDiff graph={impact.after ?? graph} diff={diff} now={now} mini partial={!snapshot.admin} />
        </div>
      ))}
    </>
  );
}

/** `+ Grant access`: a target, the Wire fields of the Wire editor, and the matrix diff of the new Wire. */
function GrantComposer(props: {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly member: Member;
  readonly sending: boolean;
  readonly onCancel: () => void;
  readonly onGrant: (call: Call) => void;
}) {
  const { graph, snapshot, now, member } = props;
  const [target, setTarget] = useState<Target | null>(null);
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState<Level>("view");
  const [expiry, setExpiry] = useState<(typeof EXPIRY_PRESETS)[number]["value"]>("permanent");
  const [ops, setOps] = useState<readonly string[]>([]);
  const [asks, setAsks] = useState<Asks>(null);
  const [needsPasskey, setNeedsPasskey] = useState(false);
  useDraftHold([target, level, expiry, ops, asks, needsPasskey]);
  const passkeyOk = passkeyHelps(graph, member.id);
  const approvers = [...graph.members.values()]
    .filter((each) => each.id !== EVERYONE_MEMBER_ID && canApprove(each))
    .sort((a, b) => a.name.localeCompare(b.name));
  const callAt = (at: number): Call | null => {
    if (target === null) return null;
    const ms = EXPIRY_PRESETS.find((preset) => preset.value === expiry)?.ms ?? null;
    return {
      name: "wire.set",
      input: wireSetInput(target, null, {
        who: member.id,
        level,
        ops: ops.length === 0 ? null : ops,
        needsPasskey: needsPasskey && passkeyOk,
        asks,
        endsAt: ms === null ? null : at + ms,
      }),
    };
  };
  const call = callAt(now);
  const impact = call === null ? null : callImpact(graph, snapshot, [call], [target as Target], now);
  const gate =
    call === null
      ? null
      : worstGate([
          kernelGate(graph, snapshot.viewer, kernelCall(call), now, {
            complete: snapshot.admin,
            pauseMode: snapshot.pauseMode,
          }),
        ]);
  return (
    <div className="who-sub" role="group" aria-label="Grant access">
      {target === null ? (
        <TargetPicker
          graph={graph}
          search={search}
          onSearch={setSearch}
          taken={new Set()}
          onPick={setTarget}
        />
      ) : (
        <>
          <div className="who-sub-head">
            <TargetChip graph={graph} target={target} />
            <Button size="sm" onClick={() => setTarget(null)}>
              Change
            </Button>
          </div>
          <span className="label">Level</span>
          <Segmented label="Level" options={LEVEL_OPTIONS} value={level} onChange={setLevel} />
          {member.id === KERNEL_SETS.signedIn.id && (
            <p className="everyone-danger" role="note">
              {SIGNED_IN_LINE.text}
            </p>
          )}
          {opensToAnyone(graph, member.id, level, target) && (
            <p className="everyone-danger" role="note">
              {`Anyone on the internet, signed in or not, gets ${LEVEL_MARK[level]} here.`}
            </p>
          )}
          <span className="label">Expiry</span>
          <Segmented label="Expiry" options={EXPIRY_OPTIONS} value={expiry} onChange={setExpiry} />
          <OpsField graph={graph} ops={ops} onChange={setOps} />
          <AsksPicker members={approvers} asks={asks} onChange={setAsks} />
          <Checkbox
            label="Needs a passkey"
            checked={needsPasskey && passkeyOk}
            disabled={!passkeyOk}
            onChange={(event) => setNeedsPasskey(event.target.checked)}
          />
          {!passkeyOk && <p className="matrix-note">Only a person can prove a passkey.</p>}
          {impact !== null && <ImpactBlocks graph={graph} snapshot={snapshot} now={now} impact={impact} />}
          {gate?.kind === "deny" && (
            <p className="matrix-alert" role="alert">
              {gate.reason}
            </p>
          )}
        </>
      )}
      <div className="matrix-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={call === null || props.sending || impact?.refusal != null || gate?.kind === "deny"}
          onClick={() => {
            const fresh = callAt(Date.now());
            if (fresh !== null) props.onGrant(fresh);
          }}
        >
          Grant Wire
        </Button>
        {gate && <GateTag gate={gate} compact />}
        <Button size="sm" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The groups of a leaf: direct ones with ✕, inherited ones read-only, and `+ Add to group` with its preview. */
function LeafGroups(props: {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly member: Member;
  readonly open: Open | null;
  readonly sending: boolean;
  readonly onOpen: (open: Open) => void;
  readonly onCancel: () => void;
  readonly onSelect: (memberId: MemberId) => void;
  readonly onApply: (call: Call) => void;
  readonly onOpenNewMember: (launch: NewMemberLaunch) => void;
}) {
  const { graph, snapshot, now, member, open } = props;
  const groups = memberGroupsOf(graph, member.id);
  const others = [...graph.members.values()]
    .filter(
      (each): each is SetMember =>
        each.kind === "set" && each.managedBy === undefined && !each.memberIds.includes(member.id),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  // A leaf sits in one account at most, so only a leaf with none may join one.
  const accounts =
    member.kind === "leaf" && groups.account === null
      ? [...graph.members.values()]
          .filter((each): each is IdentityMember => each.kind === "identity")
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];
  const staged =
    open?.kind === "leave"
      ? { set: open.set, next: childrenOf(open.set).filter((id) => id !== member.id), verb: "Remove from" }
      : open?.kind === "join"
        ? { set: open.set, next: [...childrenOf(open.set), member.id], verb: "Add to" }
        : null;
  const impact = staged === null ? null : groupEditImpact(graph, snapshot, staged.set, staged.next, now);
  return (
    <section className="who-section" aria-label="Groups">
      <div className="who-sec-head">
        <span className="label">{`Groups (${groups.direct.length})`}</span>
        <Button
          size="sm"
          pressed={open?.kind === "add-group"}
          onClick={() => props.onOpen({ kind: "add-group" })}
        >
          + Add to group
        </Button>
      </div>
      {groups.account !== null && (
        <div className="who-chips" role="group" aria-label="Account">
          <span className="muted">Account</span>
          <span className="who-group-chip">
            <MemberChip member={groups.account} nav={{ onHighlightMember: props.onSelect }} />
            <Button
              size="sm"
              icon
              aria-label={`Remove from ${groups.account.name}`}
              onClick={() => groups.account && props.onOpen({ kind: "leave", set: groups.account })}
            >
              ✕
            </Button>
          </span>
        </div>
      )}
      <div className="who-chips">
        {groups.direct.length === 0 && groups.indirect.length === 0 && (
          <span className="muted">In no group.</span>
        )}
        {groups.direct.map((set) => (
          <span key={set.id} className="who-group-chip">
            <MemberChip member={set} nav={{ onHighlightMember: props.onSelect }} />
            {set.managedBy === undefined && (
              <Button
                size="sm"
                icon
                aria-label={`Remove from ${set.name}`}
                onClick={() => props.onOpen({ kind: "leave", set })}
              >
                ✕
              </Button>
            )}
          </span>
        ))}
        {groups.indirect.map(({ set, via }) => (
          <span key={set.id} className="chip inherited">
            <Icon name="people" />
            {set.name}
            <button type="button" className="chip-tag who-via" onClick={() => props.onSelect(via.id)}>
              via {via.name}
            </button>
          </span>
        ))}
      </div>
      {open?.kind === "add-group" && (
        <div className="who-sub" role="group" aria-label="Add to group">
          <div className="pick">
            {others.map((set) => (
              <Button key={set.id} size="sm" onClick={() => props.onOpen({ kind: "join", set })}>
                <Icon name="people" /> {set.name}
              </Button>
            ))}
            {others.length === 0 && <span className="muted">Every group holds this Member.</span>}
          </div>
          {accounts.length > 0 && (
            <div className="pick" role="group" aria-label="Link to an account">
              <span className="muted">Link to an account</span>
              {accounts.map((each) => (
                <Button key={each.id} size="sm" onClick={() => props.onOpen({ kind: "join", set: each })}>
                  <Icon name="key" /> {each.name}
                </Button>
              ))}
            </div>
          )}
          <Button
            size="sm"
            onClick={() => props.onOpenNewMember({ initialKind: "set", initialMemberIds: [member.id] })}
          >
            {`+ New group with ${member.name}…`}
          </Button>
        </div>
      )}
      {staged !== null && impact !== null && (
        <div className="who-sub" role="group" aria-label={`${staged.verb} ${staged.set.name}`}>
          <strong>{`${staged.verb} ${staged.set.name}`}</strong>
          <ImpactBlocks graph={graph} snapshot={snapshot} now={now} impact={impact} />
          <div className="matrix-actions">
            <Button
              size="sm"
              variant="primary"
              disabled={impact.refusal !== null || props.sending}
              onClick={() => {
                const [call] = impact.calls;
                if (call) props.onApply(call);
              }}
            >
              Confirm
            </Button>
            <Button size="sm" onClick={props.onCancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * The members of a group, or the sign-ins of an account, as a draft: add and remove, then the staged diff, the K-105
 * check and Save. An account takes only leaves, each from no other account.
 */
function GroupEditor(props: {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly group: HolderMember;
  /** An automated set: its members show, and only its keeper changes them. */
  readonly readOnly: boolean;
  readonly sending: boolean;
  readonly onSelect: (memberId: MemberId) => void;
  readonly onSave: (call: Call) => Promise<boolean>;
  readonly onOpenNewMember: (launch: NewMemberLaunch) => void;
}) {
  const { graph, snapshot, now, group } = props;
  const children = childrenOf(group);
  const account = group.kind === "identity";
  const [draft, setDraft] = useState<readonly MemberId[]>(children);
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const added = draft.filter((id) => !children.includes(id));
  const removed = children.filter((id) => !draft.includes(id));
  // The same members in another order is no change.
  const dirty = added.length > 0 || removed.length > 0;
  useHold(dirty);
  const impact = dirty ? groupEditImpact(graph, snapshot, group, draft, now) : null;
  const parents = memberGroupsOf(graph, group.id);
  const needle = search.trim().toLowerCase();
  /** Why a Member cannot join: a cycle for a group, another account for a sign-in. */
  const candidates: { readonly member: Member; readonly blocked: string | null }[] = account
    ? signInCandidates(graph, group.id).map(({ leaf, takenBy }) => ({
        member: leaf,
        blocked: takenBy === null ? null : `In ${takenBy.name}`,
      }))
    : [...graph.members.values()]
        .filter((each) => each.id !== group.id && canJoin(each))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((each) => ({
          member: each,
          blocked: holds(graph, each.id, group.id) ? "Holds this group (cycle)" : null,
        }));
  const shown = candidates.filter(
    ({ member }) => !draft.includes(member.id) && member.name.toLowerCase().includes(needle),
  );
  const nameOf = (id: MemberId) => graph.members.get(id)?.name ?? id;
  const rows = [...new Set([...children, ...draft])];
  const title = account ? "Sign-ins of this account" : "Members in this group";
  /** Escape closes the tray, then drops the draft, before it reaches the panel. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || (!adding && !dirty)) return;
    event.stopPropagation();
    if (adding) setAdding(false);
    else setDraft(children);
  };
  return (
    <section className="who-section" aria-label={title} onKeyDown={onKeyDown}>
      <div className="who-sec-head">
        <span className="label">{`${title} (${draft.length})`}</span>
        {props.readOnly ? (
          <Tag tone="stone">Kept by kitshn</Tag>
        ) : (
          <Button size="sm" pressed={adding} onClick={() => setAdding(!adding)}>
            {account ? "+ Link a sign-in" : "+ Add a member"}
          </Button>
        )}
      </div>
      <ul className="who-members">
        {rows.length === 0 && (
          <li className="muted">
            {account ? "No sign-ins yet. Link an email, a device or a token." : "Empty group."}
          </li>
        )}
        {rows.map((id) => {
          const member = graph.members.get(id);
          const state = added.includes(id) ? "add" : removed.includes(id) ? "remove" : null;
          return (
            <li key={id} className={cx("who-member-row", state && `staged-${state}`)}>
              {member && <KindTile graph={graph} member={member} />}
              <button type="button" className="who-member-name" onClick={() => props.onSelect(id)}>
                <strong>{nameOf(id)}</strong>
                <span className="muted mono">
                  {member === undefined
                    ? null
                    : member.kind === "leaf"
                      ? member.externalId
                      : plural(childrenOf(member).length, member.kind === "identity" ? "sign-in" : "member")}
                </span>
              </button>
              {id === EVERYONE_MEMBER_ID && <Tag tone="coral">Public · anyone on the internet</Tag>}
              {props.readOnly ? null : state === "remove" ? (
                <Button size="sm" onClick={() => setDraft([...draft, id])}>
                  Keep
                </Button>
              ) : (
                <Button
                  size="sm"
                  icon
                  aria-label={`Remove ${nameOf(id)}`}
                  onClick={() => setDraft(draft.filter((each) => each !== id))}
                >
                  −
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {adding && (
        <div className="who-sub" role="group" aria-label="Add member">
          <input
            className="field"
            type="search"
            aria-label={account ? "Find a sign-in to link" : "Find a Member to add"}
            placeholder={account ? "Find an email, device or token…" : "Find a Member…"}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="pick">
            {shown.map(({ member: each, blocked }) => (
              <Button
                key={each.id}
                size="sm"
                disabled={blocked !== null}
                onClick={() => setDraft([...draft, each.id])}
              >
                <Icon name={memberIcon(each)} /> {each.name}
                {blocked !== null && <span className="muted">{` · ${blocked}`}</span>}
              </Button>
            ))}
            {shown.length === 0 && <span className="muted">No Member matches.</span>}
          </div>
          {!account && (
            <Button size="sm" onClick={() => props.onOpenNewMember({ addToSetId: group.id })}>
              + Create new member & add…
            </Button>
          )}
        </div>
      )}
      {parents.direct.length > 0 && (
        <div className="who-chips" aria-label="Nested inside">
          <span className="muted">Nested inside</span>
          {parents.direct.map((set) => (
            <MemberChip key={set.id} member={set} nav={{ onHighlightMember: props.onSelect }} />
          ))}
        </div>
      )}
      {impact !== null && (
        <div className="who-sub" role="group" aria-label="Staged change">
          <div className="who-chips">
            {added.map((id) => (
              <span key={id} className="chip diff-gain">{`+ ${nameOf(id)}`}</span>
            ))}
            {removed.map((id) => (
              <span key={id} className="chip diff-lose">{`− ${nameOf(id)}`}</span>
            ))}
          </div>
          <ImpactBlocks graph={graph} snapshot={snapshot} now={now} impact={impact} />
          <div className="matrix-actions">
            <Button
              size="sm"
              variant="primary"
              disabled={impact.refusal !== null || props.sending}
              onClick={() => {
                const [call] = impact.calls;
                if (call) void props.onSave(call);
              }}
            >
              {account ? "Save account" : "Save group"}
            </Button>
            <Button size="sm" onClick={() => setDraft(children)}>
              Discard
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Revoke or delete, with the same checks as the kernel and the matrix diff of what goes. */
function DangerZone(props: {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly member: Member;
  readonly open: boolean;
  readonly sending: boolean;
  readonly nav: EntityNav;
  readonly onOpen: () => void;
  readonly onCancel: () => void;
  readonly onSelectWire: (wire: Wire) => void;
  readonly onDelete: (call: Call) => void;
  readonly onRevoke: () => Promise<void>;
}) {
  const { graph, snapshot, now, member } = props;
  if (member.id === EVERYONE_MEMBER_ID)
    return (
      <section className="who-section who-danger" aria-label="Danger zone">
        <p className="panel-note">
          Everyone is a built-in identity. Revoke its Wires above to remove public access.
        </p>
      </section>
    );
  if (isView(member) && isOwnView(member))
    return (
      <section className="who-section who-danger" aria-label="Danger zone">
        <p className="panel-note">
          kitshn brings this view, so it stays. Change or remove its share above: then it may do less.
        </p>
      </section>
    );
  const placeCard = placeCardOf(graph, member);
  if (placeCard !== null)
    return (
      <section className="who-section who-danger" aria-label="Danger zone">
        <p className="panel-note">
          <span>
            Managed by <CardChip card={placeCard} nav={props.nav} />. Remove this machine from the Machines
            panel to revoke its identity.
          </span>
        </p>
      </section>
    );
  if ((member.kind === "set" && member.managedBy !== undefined) || member.id === DEPLOY_SET_ID)
    return (
      <section className="who-section who-danger" aria-label="Danger zone">
        <p className="panel-note">
          {member.id === DEPLOY_SET_ID
            ? "Deploys pick their machines from this set, so it stays. Take machines out of it instead."
            : "kitshn keeps this set, so it stays."}
        </p>
      </section>
    );
  const token = member.kind === "leaf" && member.verifier === "token";
  const app = isConnectedApp(member);
  const verb = token
    ? "Revoke device / token"
    : app
      ? "Disconnect app"
      : member.kind === "set"
        ? "Delete group"
        : member.kind === "identity"
          ? "Delete account"
          : "Delete member";
  if (!props.open)
    return (
      <section className="who-section who-danger" aria-label="Danger zone">
        <Button size="sm" variant="danger" onClick={props.onOpen}>
          {`${verb}…`}
        </Button>
      </section>
    );
  const impact = memberDeleteImpact(graph, snapshot, member, now);
  const approves =
    impact.block?.kind === "approves" || impact.block?.kind === "orphans" ? impact.block.wires : [];
  const blocked = impact.block !== null || impact.refusal !== null;
  const self = member.id === snapshot.viewer;
  return (
    <section className="who-section who-danger" aria-label="Danger zone">
      <div className="who-sub danger" role="group" aria-label={verb}>
        <strong>{verb}</strong>
        <p role="alert">
          {member.kind === "identity" &&
            "Its sign-ins stay as Members of their own, without the Wires of the account. "}
          {app
            ? `${member.name} loses its access at once. Undo does not bring it back: connect it again from the app.`
            : `${member.name}, its Wires and its places in groups go. Undo brings back the Member, its Wires and its group places${token ? ", not its Access service token" : ""}. Its pending requests do not come back.`}
          {token && " kitshn also deletes its Cloudflare Access service token when an invite paired it."}
        </p>
        {self && (
          <p className="matrix-alert">This is you: you lose every access that this Member gives you, now.</p>
        )}
        {approves.length > 0 && (
          <div className="matrix-alert">
            <p>
              {impact.block?.kind === "orphans"
                ? `Without ${member.name}, nobody approves ${plural(approves.length, "Wire")}. Change their approver first:`
                : `${member.name} approves ${plural(approves.length, "Wire")}. Change their approver first:`}
            </p>
            <div className="who-chips">
              {approves.map((wire) => (
                <button key={wire.id} type="button" className="chip" onClick={() => props.onSelectWire(wire)}>
                  {`${graph.members.get(wire.who)?.name ?? wire.who} · ${LEVEL_MARK[wire.level]} on ${targetLabel(graph, wire)}`}
                </button>
              ))}
            </div>
          </div>
        )}
        {impact.block === null && (
          <ImpactBlocks graph={graph} snapshot={snapshot} now={now} impact={impact} />
        )}
        <div className="matrix-actions">
          <Button
            size="sm"
            variant="danger"
            disabled={blocked || props.sending}
            onClick={() =>
              token
                ? void props.onRevoke()
                : props.onDelete({ name: "member.delete", input: { memberId: member.id } })
            }
          >
            {token ? "Revoke for good" : app ? "Disconnect" : "Delete for good"}
          </Button>
          <Button size="sm" onClick={props.onCancel}>
            Keep
          </Button>
        </div>
      </div>
    </section>
  );
}
