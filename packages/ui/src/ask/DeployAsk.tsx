// The first deploy of an app on the /ask page (`deploy.ensure_card`): the approver keeps, changes or drops each part
// of the recipe's `suggest` on its own: the Room (a missing one defaults to Create), each Wire (on or off, its level,
// a new Member for an email or a repo), Wires of their own, and the machine. Creating a card is one-shot, so there is
// no Duration strip. What the app then gets and opens comes from `newAppPage`, as on the page for several approvers.
import {
  EMAIL_PATTERN,
  newAppPage,
  said,
  type ApprovedRoom,
  type ApprovedWire,
  type Level,
  type MemberId,
  type RoomId,
} from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { cx } from "../primitives/cx.ts";
import { selectedPath, roomMenuItems } from "../primitives/room-path.tsx";
import { MenuButton } from "../viewers/MenuButton.tsx";
import type { DeployRender } from "./ApprovalCard.tsx";
import { isOpen } from "./consequences.ts";
import type { DeployPart, SuggestedWire, TransitionPart } from "./model.ts";
import "../styles/controls.css";
import "./deploy-ask.css";
import { useDraftHold } from "../lib/reload.ts";

const LEVELS: readonly Level[] = ["view", "use", "control"];
const WHO_ICON: Record<SuggestedWire["whoKind"], IconName> = {
  everyone: "globe",
  member: "people",
  email: "person",
  machine: "machine",
  repo: "branch",
};

export type RoomPick =
  | { readonly kind: "create"; readonly name: string; readonly custom?: boolean }
  | { readonly kind: "pick"; readonly roomId: RoomId };

/** One Wire of the approval: a suggested one, or one that the approver added. */
export interface WireDraft extends SuggestedWire {
  readonly key: string;
  readonly on: boolean;
  /** The approval creates the leaf Member of `create`. Off: the Wire is dropped. */
  readonly createMember: boolean;
  readonly custom: boolean;
}

export const draftOf = (wire: SuggestedWire, position = wire.index): WireDraft => ({
  ...wire,
  // One machine suggestion may resolve to several recipients with the same label.
  key: `s${position}`,
  on: wire.skipped === null,
  createMember: wire.create !== null,
  custom: false,
});

/** A Wire that the approval makes: on, not skipped, and with a Member that exists or that it creates. */
export const kept = (wire: WireDraft) =>
  wire.on && wire.skipped === null && (wire.memberId !== null || (wire.create !== null && wire.createMember));

/** The `ask.answer` Wires of the drafts. */
export function approvedWires(wires: readonly WireDraft[]): ApprovedWire[] {
  return wires.filter(kept).map((wire) => ({
    who: wire.memberId !== null ? { memberId: wire.memberId } : { create: wire.create! },
    level: wire.level,
    ops: wire.ops,
    needsPasskey: wire.needsPasskey,
    asks: wire.asks,
    expiresIn: wire.expiresIn,
  }));
}

export const approvedRoom = (room: RoomPick): ApprovedRoom =>
  room.kind === "create" ? { create: room.name.trim() } : { roomId: room.roomId };

/** The Room that the strip starts at: the approved Room once answered, else create a missing suggested Room, else the Ask's Room. */
export function defaultRoom(deploy: DeployPart): RoomPick {
  if (deploy.approvedRoom !== null) {
    return "create" in deploy.approvedRoom
      ? {
          kind: "create",
          name: deploy.approvedRoom.create,
          custom: deploy.approvedRoom.create !== deploy.missingRoom,
        }
      : { kind: "pick", roomId: deploy.approvedRoom.roomId };
  }
  return deploy.missingRoom !== null
    ? { kind: "create", name: deploy.missingRoom }
    : { kind: "pick", roomId: deploy.roomId };
}

function roomName(deploy: DeployPart, room: RoomPick) {
  if (room.kind === "create") return room.name;
  return selectedPath(deploy.rooms, room.roomId) ?? deploy.roomName;
}

/** A light check before the Worker decodes the new Member: `owner/name`. */
const isRepo = (text: string) => {
  const parts = text.split("/");
  return parts.length === 2 && parts.every((part) => part !== "" && !part.includes(" "));
};

/** The Wires on the first screen before the rest folds into Details. */
const GETS_SHOWN = 5;

type DeployAskProps = DeployRender;

/** A small one-of-a-few group in the `.seg` look. `Segmented` lives in the page chunk, so this chunk keeps its own. */
function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly T[];
  readonly onChange: (value: T) => void;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option} type="button" aria-pressed={option === value} onClick={() => onChange(option)}>
          {option}
        </button>
      ))}
    </div>
  );
}

const DRIVER: Record<TransitionPart["from"], string> = {
  "cf-worker": "Worker",
  compose: "Compose app",
};

/**
 * An existing card that moves from a Worker or a Compose app to a site: one-shot, with the driver and place before and
 * after and the hostnames. What it retires and deletes shows in `mustsOf`. The card keeps its Room and Wires, so there
 * is nothing to pick.
 */
function MoveAsk({
  deploy,
  transition,
  screen,
  onApprove,
}: DeployAskProps & { readonly transition: TransitionPart }) {
  return screen({
    approve: "Approve · Move",
    onApprove: () => onApprove({ room: { roomId: deploy.roomId }, wires: [] }),
    // The picture and the hint say them.
    changes: [],
    children: (
      <div className="deploy-move" data-testid="deploy-move">
        <span>
          <Icon name={transition.from === "compose" ? "stack" : "cloud"} />
          <strong>{DRIVER[transition.from]}</strong> {transition.fromPlaceName ?? "No place"}
        </span>
        <span aria-hidden="true">→</span>
        <span>
          <Icon name="globe" />
          <strong>Site</strong> {transition.toPlaceName}
        </span>
        <div className="move-hosts" aria-label="Hostnames">
          {transition.hostnames.length === 0
            ? "No hostname"
            : transition.hostnames.map((host) => (
                <a key={host} href={`https://${host}/`} rel="noreferrer" target="_blank">
                  {host}
                  <span aria-hidden="true"> ↗</span>
                </a>
              ))}
        </div>
      </div>
    ),
    details: (
      <>
        <p className="deploy-hint">
          Keeps the Room {deploy.roomName}, the card, its Wires and its keys
          {transition.from === "compose" && ", and the volumes"}.
        </p>
      </>
    ),
  });
}

export default function DeployAsk(props: DeployAskProps) {
  return props.deploy.transition === null ? (
    <FirstDeployAsk {...props} />
  ) : (
    <MoveAsk {...props} transition={props.deploy.transition} />
  );
}

function FirstDeployAsk(props: DeployAskProps) {
  const { ask, deploy, open, machine, place, screen, onApprove } = props;
  const [roomState, setRoom] = useState<RoomPick>(() => defaultRoom(deploy));
  // An answered Ask shows the Room that was approved even if the answer landed while this card was open.
  const room = !open && deploy.approvedRoom !== null ? defaultRoom(deploy) : roomState;
  const [wires, setWires] = useState<readonly WireDraft[]>(
    () =>
      deploy.approvedWires?.map((wire, index) => {
        const who = wire.who;
        const memberId = "memberId" in who ? who.memberId : null;
        const create = "create" in who ? who.create : null;
        const label = create?.externalId ?? deploy.members.find((m) => m.id === memberId)?.name ?? memberId!;
        return draftOf({
          ...wire,
          index,
          label,
          memberId,
          create,
          whoKind: "member",
          asksName: null,
          skipped: null,
        });
      }) ?? deploy.wires.map(draftOf),
  );
  const [adding, setAdding] = useState<{
    readonly who: "member" | "email" | "repo";
    readonly memberId: MemberId | null;
    readonly text: string;
    readonly level: Level;
  } | null>(null);
  const draft = [roomState, wires, adding];
  useDraftHold(draft, open ? undefined : draft);
  const update = (key: string, patch: Partial<WireDraft>) =>
    setWires((current) => current.map((wire) => (wire.key === key ? { ...wire, ...patch } : wire)));
  const pickRoom = deploy.rooms.find((each) => room.kind === "pick" && each.id === room.roomId);
  const roomOk =
    room.kind === "create" ? room.name.trim() !== "" : pickRoom === undefined || pickRoom.canPlace;
  const making = wires.filter(kept);
  const isPublic = (wire: WireDraft) =>
    !wire.needsPasskey && deploy.members.some((each) => each.id === wire.memberId && each.open);
  // Everyone first: the list on the first screen is short.
  const shown = [...making].sort((a, b) => Number(isPublic(b)) - Number(isPublic(a)));
  const inRoom = room.kind === "create" ? deploy : pickRoom;
  const proxies = deploy.proxies ?? [];
  const hostAccess = deploy.hostAccess ?? [];
  const guard = place?.composeGuard ?? null;
  const page = newAppPage(
    {
      roomId: room.kind === "create" ? room.name : room.roomId,
      openRoom: inRoom?.open === true,
      inherited: inRoom?.inherited ?? [],
      wires: making.map((wire) => ({ ...wire, open: isPublic(wire) })),
      hostAccess,
      unguarded: guard === false || (guard === null && hostAccess.length > 0),
      proxies: proxies.map(({ cardId }) => cardId),
      env: deploy.envSummary,
    },
    {
      room: () => said`${roomName(deploy, room)}`,
      card: (id) => said`${proxies.find(({ cardId }) => cardId === id)?.name ?? id}`,
      spends: (id) => proxies.some(({ cardId, publicSpend }) => cardId === id && publicSpend),
      member: (id) => said`${deploy.members.find((each) => each.id === id)?.name ?? id}`,
    },
  );

  const roomItems = [
    ...(deploy.missingRoom !== null
      ? [
          {
            id: "suggested",
            label: `Create new Room “${deploy.missingRoom}”`,
            onSelect: () => setRoom({ kind: "create", name: deploy.missingRoom! }),
          },
        ]
      : []),
    ...roomMenuItems(deploy.rooms, pickRoom?.id, (each) => ({
      id: each.id,
      label: each.name,
      disabled: !each.canPlace,
      ...(each.canPlace ? {} : { hint: "You may not place cards here." }),
      onSelect: () => setRoom({ kind: "pick", roomId: each.id }),
    })),
    {
      id: "other",
      label: "New Room with another name…",
      onSelect: () => setRoom({ kind: "create", name: "", custom: true }),
    },
  ];
  const wireMembers = deploy.members.filter((member) => member.verifier !== "oauth");
  const firstByName = new Map<string, MemberId>();
  const showIds = new Set<MemberId>();
  for (const member of wireMembers) {
    const first = firstByName.get(member.name);
    if (first !== undefined) showIds.add(first);
    else firstByName.set(member.name, member.id);
    if (first !== undefined || member.verifier === "place") showIds.add(member.id);
  }
  for (const wire of deploy.wires) {
    if (wire.whoKind === "machine" && wire.memberId !== null) showIds.add(wire.memberId);
  }
  const distinguish = (id: MemberId | null) => id !== null && showIds.has(id);
  const recipient = (wire: WireDraft) =>
    distinguish(wire.memberId) ? wire.label + " (" + wire.memberId + ")" : wire.label;
  const member = wireMembers.find((each) => each.id === adding?.memberId);
  const addWire = () => {
    if (adding === null) return;
    if (adding.who === "member" && !member) return;
    const text = adding.text.trim();
    const existing = adding.who === "member" ? member! : null;
    const draft: WireDraft = {
      ...draftOf({
        index: 0,
        label: existing?.name ?? text,
        whoKind: existing?.verifier === "everyone" ? "everyone" : adding.who,
        memberId: existing?.id ?? null,
        create: existing ? null : { verifier: adding.who === "email" ? "person" : "repo", externalId: text },
        level: adding.level,
        ops: null,
        needsPasskey: false,
        asks: null,
        asksName: null,
        expiresIn: null,
        skipped: null,
      }),
      key: `c${Date.now()}`,
      custom: true,
    };
    setWires((current) => [...current, draft]);
    setAdding(null);
  };
  const addReady =
    adding !== null &&
    (adding.who === "member"
      ? member !== undefined
      : adding.who === "email"
        ? EMAIL_PATTERN.test(adding.text.trim())
        : isRepo(adding.text.trim()));

  const details = (
    <>
      <section className="ask-part deploy-room" aria-label="Room">
        <div className="deploy-row">
          <span className="label">Room</span>
          <MenuButton
            label="Room of the card"
            items={roomItems}
            disabled={!open}
            aria-label={`Room: ${room.kind === "create" ? `Create new Room ${room.name}` : roomName(deploy, room)}`}
          >
            {room.kind === "create" ? `Create new Room “${room.name || "…"}”` : roomName(deploy, room)}
          </MenuButton>
        </div>
        {room.kind === "create" && room.custom === true && (
          <Field
            label="Name of the new Room"
            value={room.name}
            disabled={!open}
            onChange={(event) => setRoom({ kind: "create", name: event.target.value, custom: true })}
          />
        )}
        <p className="deploy-hint">
          {room.kind === "create"
            ? room.custom !== true && room.name === deploy.missingRoom
              ? `The deploy will create this Room without Room-wide Wires.`
              : "The deploy will create the Room and add Wires only on the card."
            : pickRoom !== undefined && !pickRoom.canPlace
              ? "You may not place cards in this Room."
              : deploy.missingRoom !== null
                ? `The suggested Room “${deploy.missingRoom}” is not created.`
                : "The Room that the recipe suggests."}
        </p>
      </section>

      <section className="ask-part" aria-label="Wires">
        <div className="deploy-row">
          <span className="label">
            Wires{" "}
            <span className="ask-part-note">
              · {wires.filter(kept).length} of {wires.length} kept
            </span>
          </span>
          <Button
            size="sm"
            className="deploy-add"
            disabled={!open || adding !== null}
            onClick={() =>
              setAdding({
                who: wireMembers.length > 0 ? "member" : "email",
                memberId: null,
                text: "",
                level: "view",
              })
            }
          >
            <Icon name="plus" />
            Add wire
          </Button>
        </div>
        <ul className="deploy-wires" aria-label="Wires of the new card">
          {wires.map((wire) => (
            <li
              key={wire.key}
              className={cx("deploy-wire", !kept(wire) && "off", wire.skipped !== null && "skipped")}
            >
              <label className="toggle deploy-switch">
                <input
                  type="checkbox"
                  role="switch"
                  className="switch"
                  checked={wire.on && wire.skipped === null}
                  disabled={!open || wire.skipped !== null}
                  aria-label={`Grant ${recipient(wire)} ${wire.level}`}
                  onChange={(event) => update(wire.key, { on: event.target.checked })}
                />
              </label>
              <span className="deploy-who">
                <Icon name={WHO_ICON[wire.whoKind]} />
                <span className="clip">{wire.label}</span>
              </span>
              <span className="deploy-right">
                {wire.skipped !== null ? (
                  <span className="tag warning">skipped</span>
                ) : (
                  <MenuButton
                    label={`Level for ${recipient(wire)}`}
                    aria-label={`Level for ${recipient(wire)}: ${wire.level}`}
                    disabled={!open}
                    items={LEVELS.map((level) => ({
                      id: level,
                      label: level,
                      onSelect: () => update(wire.key, { level }),
                    }))}
                  >
                    {wire.level}
                  </MenuButton>
                )}
                {wire.custom && (
                  <Button
                    size="sm"
                    icon
                    aria-label={`Remove ${recipient(wire)}`}
                    disabled={!open}
                    onClick={() => setWires((current) => current.filter((each) => each.key !== wire.key))}
                  >
                    <Icon name="x" />
                  </Button>
                )}
              </span>
              {(distinguish(wire.memberId) ||
                wire.skipped !== null ||
                wire.ops !== null ||
                wire.needsPasskey ||
                wire.expiresIn !== null ||
                wire.asks !== null ||
                wire.create !== null ||
                wire.custom) && (
                <span className="deploy-sub">
                  {distinguish(wire.memberId) && <code className="deploy-member-id">{wire.memberId}</code>}
                  {wire.skipped !== null && (
                    <span className="deploy-why">{wire.skipped}: kitshn cannot make this Wire.</span>
                  )}
                  {wire.ops !== null && <span className="chip-tag">ops {wire.ops.join(", ")}</span>}
                  {wire.needsPasskey && (
                    <span className="chip-tag">
                      <Icon name="key" />
                      passkey
                    </span>
                  )}
                  {wire.expiresIn !== null && (
                    <span className="chip-tag">ends {wire.expiresIn} after creation</span>
                  )}
                  {wire.asks !== null && (
                    <span className="chip-tag">
                      asks {deploy.wires.find((each) => each.asks === wire.asks)?.asksName ?? wire.asks}
                    </span>
                  )}
                  {wire.custom && <span className="tag accent">yours</span>}
                  {wire.create !== null && wire.skipped === null && (
                    <Button
                      size="sm"
                      pressed={wire.createMember}
                      disabled={!open || !wire.on}
                      onClick={() => update(wire.key, { createMember: !wire.createMember })}
                    >
                      {wire.createMember ? "✓ Create Member" : "+ Create Member"}
                    </Button>
                  )}
                  {wire.create !== null && wire.skipped === null && !wire.createMember && (
                    <span className="deploy-why">No Member, so this Wire is dropped.</span>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
        {adding !== null && (
          <div className="deploy-adding" role="group" aria-label="New Wire">
            <Choice
              label="Who"
              value={adding.who}
              options={
                wireMembers.length > 0 ? (["member", "email", "repo"] as const) : (["email", "repo"] as const)
              }
              onChange={(who) => setAdding({ ...adding, who, memberId: null, text: "" })}
            />
            {adding.who === "member" ? (
              <>
                <MenuButton
                  label="Member"
                  items={wireMembers.map((member) => ({
                    id: member.id,
                    label: member.name,
                    hint:
                      (member.verifier ?? (member.kind === "identity" ? "account" : "set")) +
                      (distinguish(member.id) ? " · " + member.id : ""),
                    onSelect: () => setAdding({ ...adding, memberId: member.id }),
                  }))}
                >
                  {member?.name ?? "Pick a Member"}
                </MenuButton>
                {distinguish(adding.memberId) && <code className="deploy-member-id">{adding.memberId}</code>}
              </>
            ) : (
              <Field
                label={
                  adding.who === "email"
                    ? "Email (a new person Member)"
                    : "Repo owner/name (a new repo Member)"
                }
                placeholder={adding.who === "email" ? "alice@example.com" : "owner/repo"}
                value={adding.text}
                onChange={(event) => setAdding({ ...adding, text: event.target.value })}
              />
            )}
            <Choice
              label="Level"
              value={adding.level}
              options={LEVELS}
              onChange={(level) => setAdding({ ...adding, level })}
            />
            <div className="deploy-row">
              <Button size="sm" variant="primary" disabled={!addReady} onClick={addWire}>
                Add Wire
              </Button>
              <Button size="sm" onClick={() => setAdding(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </section>

      {machine}

      <section className="ask-part" aria-label="What the new app gets">
        <span className="label">What the new app gets</span>
        <ul className="ask-effects">
          {page.gets.map(({ text }) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      </section>
    </>
  );

  return screen({
    title: (
      <>
        Create {ask.card?.name ?? "the app"} in {room.kind === "create" && "the new Room "}
        {roomName(deploy, room) || "…"}
      </>
    ),
    musts: [
      isOpen(page.opens),
      { title: "Reaches outside its own containers", icon: "machine", tone: "coral", lines: page.reaches },
    ],
    children: shown.length > 0 && (
      <ul className="deploy-gets" aria-label="Who gets access">
        {shown.slice(0, GETS_SHOWN).map((wire) => (
          <li key={wire.key}>
            <Icon name={WHO_ICON[wire.whoKind]} />
            <strong>{wire.label}</strong>
            <Tag tone={isPublic(wire) ? "coral" : "violet"}>{wire.level}</Tag>
            {wire.expiresIn !== null && <Tag tone="info">for {wire.expiresIn}</Tag>}
            {wire.memberId === null && <Tag tone="green">new Member</Tag>}
          </li>
        ))}
        {shown.length > GETS_SHOWN && <li>{shown.length - GETS_SHOWN} more in Details</li>}
      </ul>
    ),
    detailsLabel: "Change it or see details",
    details,
    blocked: roomOk
      ? null
      : room.kind === "create"
        ? "Name the new Room in Details."
        : "You may not place cards in this Room. Pick another one in Details.",
    approve: "Approve · Create",
    onApprove: () => onApprove({ room: approvedRoom(room), wires: approvedWires(wires) }),
  });
}
