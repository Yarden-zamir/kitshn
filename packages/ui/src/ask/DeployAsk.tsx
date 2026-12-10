// The first deploy of an app on the /ask page (`deploy.ensure_card`): the approver keeps, changes or drops each part
// of the recipe's `suggest` on its own: the Room (a missing one defaults to Create), each Wire (on or off, its level,
// a new Member for an email or a repo), Wires of their own, and the machine. Creating a card is one-shot, so there is
// no Duration strip. The page loads this module only for such an Ask, so the route-own code stays inside its budget
// (bundle-guard.ts), as MoveDiff does.
import {
  buildGraph,
  type ApprovedRoom,
  type ApprovedWire,
  type CardId,
  type Graph,
  type GraphInput,
  type Level,
  type MemberId,
  type RoomId,
  type WireId,
  type Card,
} from "@kitshn/core/client";
import { useEffect, useState } from "react";
import type { ViewerMap } from "../lib/map.ts";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { cx } from "../primitives/cx.ts";
import { RoomColors } from "../rooms/EntityText.tsx";
import { tierDiff } from "../rooms/impact.ts";
import { MatrixDiff } from "../rooms/MatrixDiff.tsx";
import { roomColors } from "../rooms/model.ts";
import { MenuButton } from "../viewers/MenuButton.tsx";
import type { DeployRender } from "./ApprovalCard.tsx";
import type { AskView, DeployPart, SuggestedWire, TransitionPart } from "./model.ts";
import "./deploy-ask.css";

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
export interface WireDraft {
  readonly key: string;
  readonly label: string;
  readonly icon: IconName;
  readonly on: boolean;
  readonly level: Level;
  readonly memberId: MemberId | null;
  readonly create: SuggestedWire["create"];
  /** The approval creates the leaf Member of `create`. Off: the Wire is dropped. */
  readonly createMember: boolean;
  readonly ops: readonly string[] | null;
  readonly needsPasskey: boolean;
  readonly asks: MemberId | null;
  readonly expiresIn: string | null;
  readonly skipped: string | null;
  readonly custom: boolean;
}

export const draftOf = (wire: SuggestedWire): WireDraft => ({
  key: `s${wire.index}-${wire.label}`,
  label: wire.label,
  icon: WHO_ICON[wire.whoKind],
  on: wire.skipped === null,
  level: wire.level,
  memberId: wire.memberId,
  create: wire.create,
  createMember: wire.create !== null,
  ops: wire.ops,
  needsPasskey: wire.needsPasskey,
  asks: wire.asks,
  expiresIn: wire.expiresIn,
  skipped: wire.skipped,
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

const roomName = (deploy: DeployPart, room: RoomPick) =>
  room.kind === "create"
    ? room.name
    : (deploy.rooms.find((each) => each.id === room.roomId)?.name ?? deploy.roomName);

/** Light checks before the Worker decodes the new Member: one `@` with text around it, and `owner/name`. */
const isEmail = (text: string) =>
  !text.includes(" ") &&
  text.indexOf("@") > 0 &&
  text.indexOf("@") === text.lastIndexOf("@") &&
  !text.endsWith("@");
const isRepo = (text: string) => {
  const parts = text.split("/");
  return parts.length === 2 && parts.every((part) => part !== "" && !part.includes(" "));
};

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** The one line above the bar: where the card goes, on which machine, with how many Wires and new Members. */
export function deploySummary(
  ask: AskView,
  deploy: DeployPart,
  room: RoomPick,
  wires: readonly WireDraft[],
  machine: string | null,
) {
  const made = wires.filter(kept);
  const fresh = made.filter((wire) => wire.memberId === null).length;
  return [
    `${ask.card?.name ?? "the card"} → ${room.kind === "create" ? "new Room " : ""}${roomName(deploy, room) || "…"}`,
    machine,
    plural(made.length, "Wire"),
    fresh > 0 ? plural(fresh, "new Member") : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const expiresMs = (text: string) => Number(text.slice(0, -1)) * UNITS[text.slice(-1) as keyof typeof UNITS];

/**
 * The map before and after Approve, for the matrix diff: the card first sits in a Room of its own with no Wire, then
 * in the picked Room with the kept Wires and their new Members. Null when the graph does not build.
 */
export function deployDiff(
  map: GraphInput,
  ask: AskView,
  deploy: DeployPart,
  room: RoomPick,
  wires: readonly WireDraft[],
  now: number,
) {
  if (ask.card === null) return null;
  const cardId = ask.card.id;
  const alone = "__deploy-before" as RoomId;
  const fresh = "__deploy-room" as RoomId;
  const card: Card = {
    id: cardId,
    placeId: null,
    roomId: alone,
    name: ask.card.name,
    icon: null,
    notes: "",
    links: [],
    tags: [],
    capabilities: { workload: { version: 1, config: { driver: "compose" }, grantedBy: null } },
  };
  const others = map.cards.filter((each) => each.id !== cardId);
  try {
    const before = buildGraph({
      ...map,
      rooms: [...map.rooms, { id: alone, parentRoomId: null, name: "new card" }],
      cards: [...others, { ...card, roomId: alone }],
    });
    const made = wires.filter(kept);
    const after = buildGraph({
      ...map,
      rooms:
        room.kind === "create"
          ? [...map.rooms, { id: fresh, parentRoomId: null, name: room.name }]
          : map.rooms,
      cards: [...others, { ...card, roomId: room.kind === "create" ? fresh : room.roomId }],
      members: [
        ...map.members,
        ...made.flatMap((wire) =>
          wire.memberId === null && wire.create !== null
            ? [
                {
                  kind: "leaf" as const,
                  id: `__new-${wire.key}` as MemberId,
                  name: wire.create.externalId,
                  verifier: wire.create.verifier,
                  externalId: wire.create.externalId,
                },
              ]
            : [],
        ),
      ],
      wires: [
        ...map.wires,
        ...made.map((wire) => ({
          id: `__wire-${wire.key}` as WireId,
          targetKind: "card" as const,
          targetId: cardId,
          who: wire.memberId ?? (`__new-${wire.key}` as MemberId),
          level: wire.level,
          ops: wire.ops,
          needsPasskey: wire.needsPasskey,
          asks: wire.asks,
          endsAt: wire.expiresIn === null ? null : now + expiresMs(wire.expiresIn),
        })),
      ],
    });
    const placed = after.cards.get(cardId as CardId);
    return placed === undefined ? null : { graph: after, diff: tierDiff(before, after, [placed], now) };
  } catch {
    return null;
  }
}

export interface DeployAskProps extends DeployRender {
  /** The map of the viewer, for the access diff. Without it, the Wire list stands alone. */
  readonly loadMap?: (() => Promise<ViewerMap>) | undefined;
}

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

const DRIVER: Record<TransitionPart["from"] | "site", string> = {
  "cf-worker": "Worker",
  compose: "Compose app",
  site: "Site",
};

/**
 * An existing card that moves from a Worker or a Compose app to a site: one-shot, with the driver and place before and
 * after, what kitshn retires, and the hostnames. The card keeps its Room and Wires, so there is nothing to pick.
 */
function MoveAsk({
  ask,
  deploy,
  transition,
  open,
  busy,
  intro,
  stamp,
  onApprove,
  onDeny,
}: DeployAskProps & {
  readonly transition: TransitionPart;
}) {
  return (
    <>
      <div className="ask-body">
        {intro}
        {stamp}
        <section className="ask-part deploy-room" aria-label="Move">
          <div className="deploy-row deploy-move" data-testid="deploy-move">
            <span className="chip-tag">
              {DRIVER[transition.from]} · {transition.fromPlaceName ?? "no place"}
            </span>
            <span aria-hidden="true">→</span>
            <span className="chip-tag">
              {DRIVER.site} · {transition.toPlaceName}
            </span>
          </div>
          <p className="deploy-hint">
            Keeps its id, Room {deploy.roomName}, Wires and keys. Retires the {transition.retire}.
          </p>
        </section>
        {transition.deletes.length > 0 && (
          <section className="ask-part deploy-env" aria-label="Deletes" data-testid="deploy-deletes">
            <span className="label">
              Deletes <span className="tag warning">cannot be undone</span>
            </span>
            <span className="deploy-env-keys">
              {transition.deletes.map((each) => (
                <span key={each} className="chip-tag">
                  {each}
                </span>
              ))}
            </span>
          </section>
        )}
        <section className="ask-part deploy-env" aria-label="Hostnames">
          <span className="label">Hostnames</span>
          <span className="deploy-env-keys">
            {transition.hostnames.length === 0 ? (
              <span className="deploy-hint">none</span>
            ) : (
              transition.hostnames.map((host) => (
                <span key={host} className="chip-tag mono">
                  {host}
                </span>
              ))
            )}
          </span>
        </section>
      </div>
      <footer className="ask-bar deploy-bar">
        <div className="deploy-btns">
          <Button variant="danger" className="ask-deny" disabled={!open} onClick={onDeny}>
            Deny
          </Button>
          <Button
            variant="primary"
            className="ask-approve"
            disabled={!open}
            onClick={() => onApprove({ room: { roomId: deploy.roomId }, wires: [] })}
          >
            {busy ? "Approving…" : "Approve · Move"}
            {ask.needsPasskey && <span className="tag plain">🔑 Passkey</span>}
          </Button>
        </div>
      </footer>
    </>
  );
}

export default function DeployAsk(props: DeployAskProps) {
  return props.deploy.transition === null ? (
    <FirstDeployAsk {...props} />
  ) : (
    <MoveAsk {...props} transition={props.deploy.transition} />
  );
}

function FirstDeployAsk(props: DeployAskProps) {
  const {
    ask,
    deploy,
    now,
    open,
    busy,
    intro,
    stamp,
    machine,
    placeLabel,
    placeOk,
    onApprove,
    onDeny,
    loadMap,
  } = props;
  const [roomState, setRoom] = useState<RoomPick>(() => defaultRoom(deploy));
  // An answered Ask shows the Room that was approved even if the answer landed while this card was open.
  const room = !open && deploy.approvedRoom !== null ? defaultRoom(deploy) : roomState;
  const [wires, setWires] = useState<readonly WireDraft[]>(() => deploy.wires.map(draftOf));
  const [adding, setAdding] = useState<{
    readonly who: "member" | "email" | "repo";
    readonly memberId: MemberId | null;
    readonly text: string;
    readonly level: Level;
  } | null>(null);
  const [map, setMap] = useState<ViewerMap | null>(null);
  useEffect(() => {
    if (loadMap === undefined) return;
    let live = true;
    loadMap().then(
      (read) => {
        if (live) setMap(read);
      },
      (error: unknown) => console.warn("Could not read the map for the access diff", error),
    );
    return () => {
      live = false;
    };
  }, [loadMap]);

  const update = (key: string, patch: Partial<WireDraft>) =>
    setWires((current) => current.map((wire) => (wire.key === key ? { ...wire, ...patch } : wire)));
  const pickRoom = deploy.rooms.find((each) => room.kind === "pick" && each.id === room.roomId);
  const roomOk =
    room.kind === "create" ? room.name.trim() !== "" : pickRoom === undefined || pickRoom.canPlace;
  const approvable = open && roomOk && placeOk;
  const summary = deploySummary(ask, deploy, room, wires, placeLabel);
  const diff = map === null ? null : deployDiff(map.graph, ask, deploy, room, wires, now);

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
    ...deploy.rooms.map((each) => ({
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
  const addWire = () => {
    if (adding === null) return;
    const member = deploy.members.find((each) => each.id === adding.memberId);
    const text = adding.text.trim();
    const draft: WireDraft = {
      key: `c${Date.now()}`,
      label: adding.who === "member" ? (member?.name ?? "") : text,
      icon:
        adding.who === "member"
          ? member?.kind === "set"
            ? "people"
            : member?.verifier === "everyone"
              ? "globe"
              : "person"
          : adding.who === "email"
            ? "person"
            : "branch",
      on: true,
      level: adding.level,
      memberId: adding.who === "member" ? (adding.memberId ?? null) : null,
      create:
        adding.who === "member"
          ? null
          : { verifier: adding.who === "email" ? "person" : "repo", externalId: text },
      createMember: adding.who !== "member",
      ops: null,
      needsPasskey: false,
      asks: null,
      expiresIn: null,
      skipped: null,
      custom: true,
    };
    setWires((current) => [...current, draft]);
    setAdding(null);
  };
  const addReady =
    adding !== null &&
    (adding.who === "member"
      ? adding.memberId !== null
      : adding.who === "email"
        ? isEmail(adding.text.trim())
        : isRepo(adding.text.trim()));

  return (
    <>
      <div className="ask-body">
        {intro}
        {stamp}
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
                ? `Not on this kitshn yet: Approve creates it with the card, with no Wires.`
                : "Approve creates this Room with the card, with no Wires."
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
                  who: deploy.members.length > 0 ? "member" : "email",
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
                    aria-label={`Grant ${wire.label} ${wire.level}`}
                    onChange={(event) => update(wire.key, { on: event.target.checked })}
                  />
                </label>
                <span className="deploy-who">
                  <Icon name={wire.icon} />
                  <span className="clip">{wire.label}</span>
                </span>
                <span className="deploy-right">
                  {wire.skipped !== null ? (
                    <span className="tag warning">skipped</span>
                  ) : (
                    <MenuButton
                      label={`Level for ${wire.label}`}
                      aria-label={`Level for ${wire.label}: ${wire.level}`}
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
                      aria-label={`Remove ${wire.label}`}
                      disabled={!open}
                      onClick={() => setWires((current) => current.filter((each) => each.key !== wire.key))}
                    >
                      <Icon name="x" />
                    </Button>
                  )}
                </span>
                {(wire.skipped !== null ||
                  wire.ops !== null ||
                  wire.needsPasskey ||
                  wire.expiresIn !== null ||
                  wire.asks !== null ||
                  wire.create !== null ||
                  wire.custom) && (
                  <span className="deploy-sub">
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
                  deploy.members.length > 0
                    ? (["member", "email", "repo"] as const)
                    : (["email", "repo"] as const)
                }
                onChange={(who) => setAdding({ ...adding, who, memberId: null, text: "" })}
              />
              {adding.who === "member" ? (
                <MenuButton
                  label="Member"
                  items={deploy.members.map((member) => ({
                    id: member.id,
                    label: member.name,
                    hint: member.verifier ?? (member.kind === "identity" ? "account" : "set"),
                    onSelect: () => setAdding({ ...adding, memberId: member.id }),
                  }))}
                >
                  {deploy.members.find((member) => member.id === adding.memberId)?.name ?? "Pick a Member"}
                </MenuButton>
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
          {diff !== null && (
            <RoomColors value={roomColors(diff.graph)}>
              <MatrixDiff
                graph={diff.graph as Graph}
                diff={diff.diff}
                now={now}
                partial={map !== null && !map.complete}
              />
            </RoomColors>
          )}
        </section>

        {machine}

        {deploy.envSummary.length > 0 && (
          <section className="ask-part deploy-env" aria-label="Env">
            <span className="label">Env</span>
            <span className="deploy-env-keys">
              {deploy.envSummary.map((key) => (
                <span key={key.key} className={cx("chip-tag mono", key.optional && "optional")}>
                  {key.key}
                  {key.optional && "?"}
                </span>
              ))}
            </span>
            <span className="deploy-hint">The deploy starts once the stores give these keys.</span>
          </section>
        )}
      </div>

      <footer className="ask-bar deploy-bar">
        {open && (
          <p className="deploy-sum" aria-live="polite" data-testid="deploy-summary">
            {summary}
          </p>
        )}
        <div className="deploy-btns">
          <Button variant="danger" className="ask-deny" disabled={!open} onClick={onDeny}>
            Deny
          </Button>
          <Button
            variant="primary"
            className="ask-approve"
            disabled={!approvable}
            onClick={() => onApprove({ room: approvedRoom(room), wires: approvedWires(wires) })}
          >
            {busy ? "Approving…" : "Approve · Create"}
            {ask.needsPasskey && <span className="tag plain">🔑 Passkey</span>}
          </Button>
        </div>
      </footer>
    </>
  );
}
