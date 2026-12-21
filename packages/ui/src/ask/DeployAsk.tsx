// The first deploy of an app on the /ask page (`deploy.ensure_card`): the approver keeps, changes or drops each part
// of the recipe's `suggest` on its own: the Room (a missing one defaults to Create), each Wire (on or off, its level,
// a new Member for an email or a repo), Wires of their own, and the machine. Creating a card is one-shot, so there is
// no Duration strip. A Compose app that asks for host access lists each exact setting (`K-818`), and an app that calls
// proxies names them, with a public spend risk called out.
import {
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
import { AskDoes, AskSays, CallerDetails } from "./AskParts.tsx";
import type { DeployRender } from "./ApprovalCard.tsx";
import {
  targetName,
  type AskView,
  type DeployPart,
  type SuggestedWire,
  type TransitionPart,
} from "./model.ts";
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

export const draftOf = (wire: SuggestedWire, position = wire.index): WireDraft => ({
  // One machine suggestion may resolve to several recipients with the same label.
  key: `s${position}`,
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

function roomName(deploy: DeployPart, room: RoomPick) {
  if (room.kind === "create") return room.name;
  return selectedPath(deploy.rooms, room.roomId) ?? deploy.roomName;
}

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

/** One proxy that the app calls, as the Worker resolves it for the Ask. */
export interface DeployProxy {
  readonly cardId: string;
  readonly name: string;
  /** An active Wire of everyone lets anyone call it, so anyone spends its key. */
  readonly publicSpend: boolean;
}

/**
 * The containment parts of a deploy Ask (protocol 4.6). The Worker adds them to the deploy view when the recipe asks
 * for host access or names proxies; an older Worker sends none, and the Ask shows nothing of them.
 */
export interface DeployContainment {
  /** The exact host-access settings of the Compose file that the approval allows (`hostAccess` of the recipe). */
  readonly hostAccess: readonly string[];
  readonly proxies: readonly DeployProxy[];
  /** The guard of the machine when the Ask picks none; the picked machine's `composeGuard` wins. */
  readonly composeGuard: boolean | null;
}

const isRecordLike = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function containmentOf(deploy: DeployPart): DeployContainment {
  const raw = deploy as unknown as Record<string, unknown>;
  const access = Array.isArray(raw.hostAccess) ? raw.hostAccess : [];
  const proxies = Array.isArray(raw.proxies) ? raw.proxies : [];
  return {
    hostAccess: access.filter((each): each is string => typeof each === "string" && each !== ""),
    proxies: proxies.flatMap((each): DeployProxy[] =>
      isRecordLike(each) && typeof each.cardId === "string"
        ? [
            {
              cardId: each.cardId,
              name: typeof each.name === "string" && each.name !== "" ? each.name : each.cardId,
              publicSpend: each.publicSpend === true,
            },
          ]
        : [],
    ),
    composeGuard: typeof raw.composeGuard === "boolean" ? raw.composeGuard : null,
  };
}

/** What each guarded Compose setting lets the app do, in plain words. `<name>:<value>` names the exact value. */
const HOST_ACCESS: Readonly<Record<string, (value: string | null) => string>> = {
  devices: (value) =>
    value === null ? "Direct hardware device access" : `Direct access to the host device ${value}`,
  privileged: () => "Full root privileges on host",
  bind: (value) => `Host filesystem mount ${value ?? ""}`.trim(),
  file: (value) => `Host file mount ${value ?? ""}`.trim(),
  link: (value) => `A symlink that points at the host path ${value ?? ""}`.trim(),
  nested: (value) => `A host path mounted inside another mount ${value ?? ""}`.trim(),
  network_mode: (value) =>
    value === null || value === "host" ? "Shared host network stack" : `Network mode ${value}`,
  network: (value) => `Joins the outside Docker network ${value ?? ""}`.trim(),
  volume: (value) => `Uses the Docker volume ${value ?? ""} from outside the app`.replace("  ", " "),
  container_name: () => "A fixed container name, which other apps on the machine can collide with",
  image: (value) => (value === null ? "An image setting that the guard flags" : `The image ${value}`),
  labels: () => "Docker Compose labels that can steer other projects on the machine",
  build: (value) => `A build setting (${value ?? "extra contexts, secrets, SSH or privileges"})`,
  cap_add: (value) => (value === null ? "Extra Linux capabilities" : `The Linux capability ${value}`),
  security_opt: () => "Relaxed security options (seccomp or AppArmor)",
  pid: () => "Shares the host's process namespace",
  ipc: () => "Shares the host's IPC namespace",
  userns_mode: () => "A changed user namespace mapping",
  sysctls: () => "Sets kernel parameters",
  cgroup_parent: () => "Chooses its own cgroup parent",
  ports: (value) =>
    value === null
      ? "Publishes ports on the host's network"
      : `Publishes port ${value} on the host's network`,
  volumes_from: () => "Mounts the volumes of another container",
  use_api_socket: () => "Access to the Docker API socket, which equals root on the host",
  provider: () => "Runs a Compose provider plugin on the host",
  post_start: () => "Runs a command after its container starts",
  pre_stop: () => "Runs a command before its container stops",
};

/** The plain words of one exact host-access setting, such as `bind:/data/media` or `devices`. */
export function hostAccessText(setting: string): string {
  const colon = setting.indexOf(":");
  const name = colon < 0 ? setting : setting.slice(0, colon);
  const value = colon < 0 ? null : setting.slice(colon + 1);
  const dot = name.indexOf(".");
  const base = dot < 0 ? name : name.slice(0, dot);
  const known = HOST_ACCESS[name] ?? HOST_ACCESS[base];
  if (known === undefined) return `The host setting ${setting}`;
  return known(dot < 0 ? value : name.slice(dot + 1) + (value === null ? "" : `:${value}`));
}

/** The guard of the picked machine: its own report, else the Ask's, else unknown. */
function guardOf(ask: AskView, placeLabel: string | null, fallback: boolean | null): boolean | null {
  const choices = ask.choices ?? [];
  const picked =
    choices.find((each) => each.id === ask.chosenPlaceId) ??
    choices.find((each) => each.label === placeLabel);
  const reported = (picked as { readonly composeGuard?: unknown } | undefined)?.composeGuard;
  return typeof reported === "boolean" ? reported : fallback;
}

/** The host access, machine guard and proxies of a deploy, when the recipe asks for any. */
function Containment({ ask, deploy, placeLabel }: Pick<DeployAskProps, "ask" | "deploy" | "placeLabel">) {
  const part = containmentOf(deploy);
  const guard = guardOf(ask, placeLabel, part.composeGuard);
  const unguarded = guard === false || (guard === null && part.hostAccess.length > 0);
  if (part.hostAccess.length === 0 && part.proxies.length === 0 && guard !== false) return null;
  return (
    <>
      {(part.hostAccess.length > 0 || unguarded) && (
        <section className="ask-part" aria-label="Host access">
          <span className="label">Host access</span>
          {part.hostAccess.length > 0 && (
            <>
              <strong className="everyone-danger">
                The app asks for {plural(part.hostAccess.length, "host setting")} beyond its own containers
              </strong>
              <ul className="deploy-wires" aria-label="Requested host settings">
                {part.hostAccess.map((setting) => (
                  <li key={setting} className="deploy-wire deploy-host-access">
                    <Icon name="warn" />
                    <span className="deploy-who">
                      <span className="clip">{hostAccessText(setting)}</span>
                    </span>
                    <code className="chip-tag mono">{setting}</code>
                  </li>
                ))}
              </ul>
              <p className="deploy-hint">
                Approving allows exactly these settings on {placeLabel ?? "the machine"}, and nothing else. A
                move to another machine drops them.
              </p>
            </>
          )}
          {unguarded && (
            <p className="deploy-hint" role="note">
              <Tag tone="warning">Unguarded</Tag>{" "}
              {guard === false
                ? `${placeLabel ?? "The machine"} runs an older daemon that does not check Compose files, so the app could use any host setting.`
                : "kitshn cannot confirm that the machine checks Compose files: its daemon did not report the guard."}
            </p>
          )}
        </section>
      )}
      {part.proxies.length > 0 && (
        <section className="ask-part" aria-label="Proxies">
          <span className="label">Proxies the app calls</span>
          <ul className="deploy-wires" aria-label="Linked proxies">
            {part.proxies.map((proxy) => (
              <li key={proxy.cardId} className="deploy-wire">
                <Icon name="plug" />
                <span className="deploy-who">
                  <span className="clip">{proxy.name}</span>
                </span>
                {proxy.publicSpend ? (
                  <Tag tone="coral">Public spend risk</Tag>
                ) : (
                  <Tag tone="plain">proxy.call</Tag>
                )}
                {proxy.publicSpend && (
                  <span className="deploy-sub">
                    <span className="deploy-why">
                      Anyone on the internet can already call this proxy and spend its key.
                    </span>
                  </span>
                )}
              </li>
            ))}
          </ul>
          <p className="deploy-hint">
            The deploy links the app to these proxies. You must be able to call each one.
          </p>
        </section>
      )}
    </>
  );
}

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
 * after, what kitshn retires, and the hostnames. The card keeps its Room and Wires, so there is nothing to pick.
 */
function MoveAsk({
  ask,
  deploy,
  transition,
  open,
  busy,
  stamp,
  onApprove,
  onDeny,
}: DeployAskProps & {
  readonly transition: TransitionPart;
}) {
  return (
    <>
      <div className="ask-body move-review">
        {stamp}
        <RecipeProposal deploy={deploy} />
        <section className="ask-part" aria-label="Move">
          <div className="deploy-row">
            <h2>Move {targetName(ask)}</h2>
            <Tag tone="violet">{ask.level}</Tag>
            <Tag>Once</Tag>
          </div>
          {transition.cardName !== transition.cardId && (
            <span className="mono muted">{transition.cardId}</span>
          )}
          <div className="deploy-move" data-testid="deploy-move">
            <div>
              <Tag>
                <Icon name={transition.from === "compose" ? "stack" : "cloud"} />
                {DRIVER[transition.from]}
              </Tag>
              {transition.fromPlaceName ?? "No place"}
            </div>
            <span aria-hidden="true">→</span>
            <div>
              <Tag tone="green">
                <Icon name="globe" />
                Site
              </Tag>
              {transition.toPlaceName}
            </div>
          </div>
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
        </section>
        <section className="ask-part move-impact" aria-label="What changes">
          <div className="deploy-row">
            <Icon name="check" />
            <strong>Keep</strong>
            <Tag>Room · {deploy.roomName}</Tag>
            <span>Card ID, Wires, keys{transition.from === "compose" && ", volumes"}</span>
          </div>
          <div className="deploy-row">
            <Icon name="box" />
            <strong>Retire</strong>
          </div>
          <span className="mono">{transition.retire}</span>
          {transition.additionalEffects.length > 0 && (
            <ul className="ask-effects" aria-label="Additional changes">
              {transition.additionalEffects.map((effect) => (
                <li key={effect}>{effect}</li>
              ))}
            </ul>
          )}
        </section>
        {transition.deletes.length > 0 && (
          <section className="ask-part move-danger" aria-label="Deletes" data-testid="deploy-deletes">
            <div className="deploy-row">
              <Icon name="warn" />
              <strong>Delete</strong>
              <Tag tone="coral">cannot be undone</Tag>
            </div>
            <ul>
              {transition.deletes.map((each) => (
                <li key={each}>{each}</li>
              ))}
            </ul>
          </section>
        )}
        <section className="ask-part move-requester" aria-label="Who and where">
          <div className="deploy-row">
            <span className="label">Requested by</span>
            {ask.caller.verifier && <Tag>{ask.caller.verifier}</Tag>}
            <span className="muted">Approver · {ask.approver}</span>
          </div>
          <strong>{ask.caller.name}</strong>
          <CallerDetails ask={ask} />
        </section>
        <AskSays ask={ask} />
        <details className="move-details">
          <summary>Command and permissions</summary>
          <AskDoes ask={ask} />
        </details>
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
            {busy ? "Pending…" : "Approve · Move"}
            {ask.needsPasskey && <span className="tag plain">🔑 Passkey</span>}
          </Button>
        </div>
      </footer>
    </>
  );
}

// Only the request projection is authorized here. Stored deployments are unrelated to this pending proposal.
function RecipeProposal({ deploy }: { deploy: DeployPart }) {
  const [show, setShow] = useState(false);
  const move = deploy.transition;
  const added = move
    ? [
        "Site on " + move.toPlaceName,
        ...move.hostnames.map((host) => "Host · " + host),
        ...move.additionalEffects,
      ]
    : [
        "Room · " + (deploy.missingRoom ?? deploy.roomName),
        ...deploy.wires
          .filter((w) => !w.skipped)
          .map((w) =>
            [
              w.label,
              w.level,
              w.ops?.join(", "),
              w.needsPasskey ? "passkey" : null,
              w.asks ? "approval by " + (w.asksName ?? w.asks) : null,
              w.expiresIn,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        ...deploy.envSummary.map((e) => [e.key, e.kind, e.optional ? "optional" : "required"].join(" · ")),
        ...(deploy.hostAccess ?? []).map((h) => "Host access · " + h),
        ...(deploy.proxies ?? []).map((p) => "Proxy · " + p.name + (p.publicSpend ? " · public spend" : "")),
      ];
  return (
    <details className="recipe-proposal" onToggle={(e) => setShow(e.currentTarget.open)}>
      <summary>Proposed recipe changes</summary>
      {show && (
        <>
          <p>
            Original request only. Review your selections below before approving. Source code and environment
            values are omitted.
          </p>
          {move &&
            [move.retire, ...move.deletes].map((line, i) => (
              <div className="retire" key={i}>
                − <bdi>{line}</bdi>
              </div>
            ))}
          {added.map((line, i) => (
            <div key={i}>
              + <bdi>{line}</bdi>
            </div>
          ))}
          {!move &&
            deploy.wires
              .filter((w) => w.skipped)
              .map((w) => (
                <p key={w.index}>
                  Skipped · {w.label} · {w.skipped}
                </p>
              ))}
        </>
      )}{" "}
    </details>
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
  const { ask, deploy, open, busy, intro, stamp, machine, placeLabel, placeOk, onApprove, onDeny } = props;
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
  const [offered] = useState(draft);
  useDraftHold(draft, open ? offered : draft);
  const update = (key: string, patch: Partial<WireDraft>) =>
    setWires((current) => current.map((wire) => (wire.key === key ? { ...wire, ...patch } : wire)));
  const pickRoom = deploy.rooms.find((each) => room.kind === "pick" && each.id === room.roomId);
  const roomOk =
    room.kind === "create" ? room.name.trim() !== "" : pickRoom === undefined || pickRoom.canPlace;
  const approvable = open && roomOk && placeOk;
  const summary = deploySummary(ask, deploy, room, wires, placeLabel);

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
      ? member !== undefined
      : adding.who === "email"
        ? isEmail(adding.text.trim())
        : isRepo(adding.text.trim()));

  return (
    <>
      <div className="ask-body">
        {intro}
        {stamp}
        <RecipeProposal deploy={deploy} />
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
                  <Icon name={wire.icon} />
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
                  wireMembers.length > 0
                    ? (["member", "email", "repo"] as const)
                    : (["email", "repo"] as const)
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
                  {distinguish(adding.memberId) && (
                    <code className="deploy-member-id">{adding.memberId}</code>
                  )}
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
          {ask.state.status === "pending" && (
            <div className="ask-effects" role="group" aria-label="Access after the change">
              <span className="label">Access after the change</span>
              <div>{ask.caller.name} · permanent control</div>
              {(room.kind === "create" ? deploy.inherited : pickRoom?.inherited)?.map((line) => (
                <div key={line}>Inherited · {line}</div>
              ))}
              {wires.filter(kept).map((wire) => (
                <div key={wire.key}>
                  {wire.memberId === "everyone" && wire.level !== "view" ? (
                    <strong className="everyone-danger">
                      Anyone on the internet gets {wire.level.toUpperCase()}
                    </strong>
                  ) : (
                    <>
                      <strong>{wire.label}</strong>
                      {distinguish(wire.memberId) && (
                        <code className="deploy-member-id"> · {wire.memberId}</code>
                      )}{" "}
                      · {wire.level}
                    </>
                  )}{" "}
                  {wire.ops?.join(", ")} {wire.needsPasskey && "· passkey"}{" "}
                  {wire.asks && "· asks " + wire.asks} · {wire.expiresIn ?? "permanent"}
                </div>
              ))}
            </div>
          )}
        </section>

        {machine}

        <Containment ask={ask} deploy={deploy} placeLabel={props.placeLabel} />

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
            <span className="deploy-hint">The deploy needs these keys from the stores.</span>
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
            {busy ? "Pending…" : "Approve · Create"}
            {ask.needsPasskey && <span className="tag plain">🔑 Passkey</span>}
          </Button>
        </div>
      </footer>
    </>
  );
}
