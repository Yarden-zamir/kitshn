// The New Member wizard: one guided dialog that makes a person, a group (Member set), a GitHub repo, a service token,
// a machine identity, or pairs a device (`device.invite`). Step 1 picks the kind, step 2 its details, step 3 optional
// first Wires with a live matrix diff, and step 4 shows the invite of a device. `member.set` runs first, then the
// Wires; the made Member stays locked, so a retry after a failed Wire never makes a second one.
import {
  EVERYONE_MEMBER_ID,
  LEVELS,
  PRIVATE_ROOM_ID,
  buildGraph,
  canUsePasskey,
  childrenOf,
  getLeaf,
  isSelfReportedSet,
  leavesOf,
  roomTarget,
  targetKey,
  type Graph,
  type Level,
  type Member,
  type MemberId,
  type OpInput,
  type SetMember,
  type Target,
} from "@kitshn/core/client";
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import { GateTag } from "./ActionGate.tsx";
import { applyCall, kernelCall, localRefusal, wireSetInput } from "./apply.ts";
import type { DeviceInvite, DevicesSource } from "./devices.ts";
import { CardChip, RoomChip } from "./EntityText.tsx";
import { cardFace } from "./face.ts";
import { kernelGate, wireTargetDiff, worstGate, type Gate } from "./impact.ts";
import { InviteShown } from "./InviteShown.tsx";
import { MatrixDiff, memberIcon } from "./MatrixDiff.tsx";
import { LEVEL_MARK, mapRooms, memberRoomCounts, opsLabel } from "./model.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { RoomsStore } from "./store.ts";
import { reachedTargets, signInCandidates } from "./who-model.ts";
import { AsksPicker, EXPIRY_PRESETS, OpsField, passkeyHelps } from "./WireEditor.tsx";
import "./new-member-wizard.css";

export type WizardKind = "person" | "identity" | "set" | "device" | "repo" | "token" | "place";
type Expiry = (typeof EXPIRY_PRESETS)[number]["value"];

export interface DraftWire {
  /** A local React key. */
  readonly id: string;
  readonly target: Target;
  readonly level: Level;
  /** Empty: the full level. */
  readonly ops: readonly string[];
  readonly needsPasskey: boolean;
  readonly asks: MemberId | null;
  readonly expiry: Expiry;
}

export interface NewMemberWizardProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: RoomsStore;
  readonly devices: DevicesSource;
  /** Skips step 1 and opens step 2 for that kind. Back still returns to step 1. */
  readonly initialKind?: WizardKind | undefined;
  /** Pre-fills one draft Wire in step 3, such as from the Access Matrix of a Room or card. */
  readonly initialTarget?: Target | undefined;
  /** The level of `initialTarget`. Defaults to `view`. */
  readonly initialLevel?: Level | undefined;
  /** Members that a new group starts with. */
  readonly initialMemberIds?: readonly MemberId[] | undefined;
  /**
   * A group that the made Member joins, with a `member.set` of the group after it. A device joins it directly: its
   * token goes into that group, so no group is made.
   */
  readonly addToSetId?: MemberId | undefined;
  /** Opens the Machines panel from the step 1 helper link. */
  readonly onOpenMachines?: (() => void) | undefined;
  /** After the Member (or, for a device, its group) exists and its Wires ran. */
  readonly onCreated?: ((memberId: MemberId) => void) | undefined;
  readonly onClose: () => void;
}

/**
 * How a caller opens the wizard: its initial props, a group that the made Member joins (`addToSetId`, a `member.set`
 * after it), and what to do with the made Member, such as selecting it in the Who panel.
 */
export interface NewMemberLaunch {
  readonly initialKind?: WizardKind;
  readonly initialTarget?: Target;
  readonly initialLevel?: Level;
  readonly initialMemberIds?: readonly MemberId[];
  readonly addToSetId?: MemberId;
  readonly onCreated?: (memberId: MemberId) => void;
}

type Step = "kind" | "details" | "access" | "pair";

const KINDS: readonly {
  readonly kind: Exclude<WizardKind, "place">;
  readonly icon: IconName;
  readonly title: string;
  readonly text: string;
  readonly auth: string;
}[] = [
  {
    kind: "person",
    icon: "person",
    title: "Person",
    text: "Someone who signs in with email.",
    auth: "Access login",
  },
  {
    kind: "identity",
    icon: "key",
    title: "Account",
    text: "One person behind several sign-ins.",
    auth: "Links sign-ins",
  },
  { kind: "set", icon: "people", title: "Group", text: "A reusable set of Members.", auth: "Reusable set" },
  {
    kind: "device",
    icon: "phone",
    title: "Device",
    text: "Pair a phone or desktop app.",
    auth: "QR / 15m link",
  },
  {
    kind: "repo",
    icon: "branch",
    title: "GitHub repo",
    text: "Deploys from GitHub Actions.",
    auth: "Actions OIDC",
  },
  {
    kind: "token",
    icon: "token",
    title: "Service token",
    text: "An agent, a script or CI.",
    auth: "Access token",
  },
];

const KIND_TITLE: Record<WizardKind, string> = {
  person: "Person",
  identity: "Account",
  set: "Group",
  device: "Device",
  repo: "GitHub repo",
  token: "Service token",
  place: "Machine identity",
};

/** Arrow keys on the 2-column grid of kinds. */
const KIND_KEYS: Partial<Record<string, number>> = {
  ArrowRight: 1,
  ArrowDown: 2,
  ArrowLeft: -1,
  ArrowUp: -2,
};

const LEVEL_OPTIONS = LEVELS.map((level) => ({ value: level, label: LEVEL_MARK[level] }));
const EXPIRY_OPTIONS = EXPIRY_PRESETS.map(({ value, label }) => ({ value, label }));

/** `Name` of the OpRegistry, and `DeviceName` of the device plugin. */
const MAX_NAME = 80;
const MAX_DEVICE_NAME = 60;
const MAX_EXTERNAL = 320;
const MAX_SET = 500;
/** `Id` of the OpRegistry, for `serviceTokenId`. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** A GitHub `owner/name`, lower case, as the Worker keeps it (`do.ts`, `github.ts`). */
const REPO = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/;
/** The id that the preview gives the Member before the Worker picks its real one. */
const PLACEHOLDER = "__wizard_new__" as MemberId;

/** An email as Access proves it: `cf-access.ts` lowercases the JWT email and `findLeaf` matches exactly. */
export const normalizeEmail = (text: string) => text.trim().toLowerCase();

export function emailError(text: string): string | null {
  const email = text.trim();
  if (email === "") return null;
  if (email.length > MAX_EXTERNAL) return `At most ${MAX_EXTERNAL} characters.`;
  const at = email.split("@");
  const [local, domain] = at;
  if (at.length !== 2 || !local || !domain || !domain.includes(".") || /\s/.test(email))
    return "An email looks like alex@example.com.";
  return null;
}

/** `owner/name` from a pasted `https://github.com/Owner/Name.git`, lower case. */
export function normalizeRepo(text: string): string {
  let repo = text.trim().toLowerCase();
  for (const prefix of ["https://", "http://", "www.", "github.com/"])
    if (repo.startsWith(prefix)) repo = repo.slice(prefix.length);
  while (repo.endsWith("/")) repo = repo.slice(0, -1);
  if (repo.endsWith(".git")) repo = repo.slice(0, -".git".length);
  return repo;
}

/** The leaf of another Member with the same identity (case-insensitive), which `member.set` refuses. */
function duplicateOf(graph: Graph, verifier: "person" | "repo" | "token", externalId: string): Member | null {
  const wanted = externalId.toLowerCase();
  if (wanted === "") return null;
  return (
    [...graph.members.values()].find(
      (member) =>
        member.kind === "leaf" &&
        member.id !== EVERYONE_MEMBER_ID &&
        member.verifier === verifier &&
        member.externalId.toLowerCase() === wanted,
    ) ?? null
  );
}

/**
 * The sets that hold `memberId` directly, as `device.invite` picks the set of an invite with none named: never an
 * automated one (`all:people`), whose keeper adds no device.
 */
const setsHolding = (graph: Graph, memberId: MemberId): SetMember[] =>
  [...graph.members.values()].filter(
    (member): member is SetMember =>
      member.kind === "set" && member.managedBy === undefined && member.memberIds.includes(memberId),
  );

/** The unique leaves of `ids`, sets expanded. */
const leavesOfAll = (graph: Graph, ids: Iterable<MemberId>) =>
  new Set([...ids].flatMap((id) => (graph.members.has(id) ? [...leavesOf(graph, id)] : [])));

const endsAtOf = (expiry: Expiry, now: number) => {
  const ms = EXPIRY_PRESETS.find((preset) => preset.value === expiry)?.ms ?? null;
  return ms === null ? null : now + ms;
};

let draftSeq = 0;
const newDraft = (target: Target, level: Level): DraftWire => ({
  id: `draft-${(draftSeq += 1)}`,
  target,
  level,
  ops: [],
  needsPasskey: false,
  asks: null,
  expiry: "permanent",
});

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function NewMemberWizard(props: NewMemberWizardProps) {
  const { graph, snapshot, now, store, devices } = props;
  const [step, setStep] = useState<Step>(props.initialKind ? "details" : "kind");
  const [kind, setKind] = useState<WizardKind | null>(props.initialKind ?? null);
  // Step 2 fields. A name follows the identity until the user types one.
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [externalId, setExternalId] = useState("");
  const [serviceTokenId, setServiceTokenId] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<MemberId>>(() => new Set(props.initialMemberIds ?? []));
  const [pickSearch, setPickSearch] = useState("");
  const sets = useMemo(
    () =>
      // Its keeper holds the members of an automated set (`all:*`, `place:*`), so nobody adds one to it here.
      [...graph.members.values()]
        .filter((member): member is SetMember => member.kind === "set" && member.managedBy === undefined)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [graph],
  );
  const mySets = setsHolding(graph, snapshot.viewer);
  const [groupMode, setGroupMode] = useState<"existing" | "new">(
    props.initialTarget === undefined && sets.length > 0 ? "existing" : "new",
  );
  const [existingSetId, setExistingSetId] = useState<MemberId | null>(
    mySets.length === 1 ? (mySets[0]?.id ?? null) : null,
  );
  const [groupName, setGroupName] = useState("");
  const [groupNameEdited, setGroupNameEdited] = useState(false);
  const [drafts, setDrafts] = useState<readonly DraftWire[]>(() =>
    props.initialTarget ? [newDraft(props.initialTarget, props.initialLevel ?? "view")] : [],
  );
  const [openOptions, setOpenOptions] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [targetSearch, setTargetSearch] = useState("");
  /** The Member (or new device group) that phase 1 made: a retry never makes another. */
  const [createdId, setCreatedId] = useState<MemberId | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [invite, setInvite] = useState<DeviceInvite | null>(null);
  const roomCounts = useMemo(() => memberRoomCounts(graph, now), [graph, now]);
  const kindCards = useRef<HTMLDivElement>(null);
  const formId = useId();

  const joinSet = sets.find((set) => set.id === props.addToSetId) ?? null;
  /** Whether the made Member still has to join `joinSet`. A retry after a failed join sends only what is left. */
  const [joinPending, setJoinPending] = useState(true);
  const isDevice = kind === "device";
  const existing = isDevice && (joinSet !== null || (groupMode === "existing" && sets.length > 0));
  const existingSet = !existing ? null : (joinSet ?? sets.find((set) => set.id === existingSetId) ?? null);
  const paused = snapshot.pauseMode !== "off";

  // ── Step 2: the identity and its checks ─────────────────────────────────────
  const repo = normalizeRepo(externalId);
  const identity = kind === "person" ? normalizeEmail(email) : kind === "repo" ? repo : externalId.trim();
  // The fields show what the user typed; only the checks and the calls trim it.
  const nameValue = nameEdited
    ? name
    : kind === "person"
      ? (identity.split("@")[0] ?? "")
      : kind === "repo"
        ? repo
        : name;
  const shownName = nameValue.trim();
  const groupNameValue = groupNameEdited ? groupName : name;
  const deviceGroupName = groupNameValue.trim();
  const duplicate =
    createdId === null && (kind === "person" || kind === "repo" || kind === "token")
      ? duplicateOf(graph, kind, identity)
      : null;
  const nameMax = isDevice ? MAX_DEVICE_NAME : MAX_NAME;
  const errors = {
    name: shownName.length > nameMax ? `At most ${nameMax} characters.` : null,
    identity:
      kind === "person"
        ? emailError(email)
        : kind === "repo"
          ? identity !== "" && !REPO.test(identity)
            ? "A repository looks like owner/name."
            : null
          : (kind === "token" || kind === "place") && identity !== ""
            ? identity.length > MAX_EXTERNAL
              ? `At most ${MAX_EXTERNAL} characters.`
              : /\s/.test(identity)
                ? "No spaces."
                : null
            : null,
    duplicate:
      duplicate === null
        ? null
        : `Already exists: ${duplicate.name} (${duplicate.kind === "leaf" ? duplicate.externalId : ""}).`,
    tokenId:
      kind === "token" && serviceTokenId.trim() !== "" && !ID.test(serviceTokenId.trim())
        ? "Letters, digits, - and _ only, at most 64."
        : null,
    group:
      isDevice && !existing && deviceGroupName.length > MAX_NAME ? `At most ${MAX_NAME} characters.` : null,
    picks: kind === "set" && picked.size > MAX_SET ? `A group holds at most ${MAX_SET} Members.` : null,
  };
  /** The `member.set` of phase 1, or null for a device that joins an existing group. */
  const memberInput = (memberId: MemberId | null): OpInput<"member.set"> | null => {
    if (kind === null) return null;
    if (isDevice) return existing ? null : { memberId, name: deviceGroupName, kind: "set", memberIds: [] };
    if (kind === "set") return { memberId, name: shownName, kind: "set", memberIds: [...picked] };
    if (kind === "identity") return { memberId, name: shownName, kind: "identity", leafIds: [...picked] };
    const tokenId = serviceTokenId.trim();
    return {
      memberId,
      name: shownName,
      kind: "leaf",
      verifier: kind,
      externalId: identity,
      ...(kind === "token" && tokenId !== "" ? { serviceTokenId: tokenId } : {}),
    };
  };

  /** The `member.set` that puts the made Member into `joinSet`, or null when it has nothing to join. */
  const joinCall = (who: MemberId): Call | null =>
    joinSet === null || isDevice || !joinPending || joinSet.memberIds.includes(who)
      ? null
      : {
          name: "member.set",
          input: {
            memberId: joinSet.id,
            name: joinSet.name,
            kind: "set",
            memberIds: [...joinSet.memberIds, who],
          },
        };
  /** A join that still has to run, for the made Member. */
  const joinPendingFor = () => createdId !== null && joinCall(createdId) !== null;

  /** Local check for a cycle or other refusal when a new group would join `joinSet`. */
  const joinRefusal = (() => {
    if (createdId !== null || joinSet === null || isDevice || kind !== "set" || shownName === "") return null;
    const member = memberInput(PLACEHOLDER);
    const join = joinCall(PLACEHOLDER);
    if (member === null || join === null) return null;
    const createCall = { name: "member.set", input: member } as const;
    const createRefusal = localRefusal(snapshot, createCall, now);
    if (createRefusal !== null) return createRefusal;
    return localRefusal(applyCall(snapshot, createCall, "wizard-join-check"), join, now);
  })();

  const detailsReady =
    kind !== null &&
    shownName !== "" &&
    joinRefusal === null &&
    Object.values(errors).every((error) => error === null) &&
    (kind === "set" || kind === "identity" || isDevice || identity !== "") &&
    (!isDevice || (existing ? existingSet !== null : deviceGroupName !== ""));

  /** Who the Wires of step 3 go to: the made Member, the existing group of a device, or the preview placeholder. */
  const whoId = createdId ?? (existingSet ? existingSet.id : PLACEHOLDER);

  /** Guardrail 1: only a person proves a passkey, so a passkey Wire needs a person among the leaves. */
  const passkeyOk = (() => {
    if (kind === "person") return true;
    if (kind === "set" || kind === "identity")
      return [...leavesOfAll(graph, picked)].some((leaf) => canUsePasskey(getLeaf(graph, leaf).verifier));
    if (existingSet) return passkeyHelps(graph, existingSet.id);
    return false;
  })();

  // ── Step 3: the preview of the Member and its Wires ─────────────────────────
  const wireCall = (draft: DraftWire, who: MemberId, at: number): Call => ({
    name: "wire.set",
    input: wireSetInput(draft.target, null, {
      who,
      level: draft.level,
      ops: draft.ops.length === 0 ? null : draft.ops,
      needsPasskey: draft.needsPasskey && passkeyOk,
      asks: draft.asks,
      endsAt: endsAtOf(draft.expiry, at),
    }),
  });
  const preview = (() => {
    if (step !== "access") return null;
    // The made Member is missing until the map reloads, so the preview adds it like the placeholder.
    const member = graph.members.has(whoId) ? null : memberInput(whoId);
    const join = joinCall(whoId);
    const calls: Call[] = [
      ...(member === null ? [] : [{ name: "member.set", input: member } as const]),
      ...(join === null ? [] : [join]),
      ...drafts.map((draft) => wireCall(draft, whoId, now)),
    ];
    let next = snapshot;
    for (const [index, call] of calls.entries()) {
      const refusal = localRefusal(next, call, now);
      if (refusal !== null) return { refusal, gate: null, blocks: [], after: null };
      next = applyCall(next, call, `wizard-${index}`);
    }
    const after = buildGraph(next.graph);
    const options = { complete: snapshot.admin, pauseMode: snapshot.pauseMode };
    const gates: Gate[] = calls.map((call, index) =>
      kernelGate(
        index === 0 && member !== null ? graph : after,
        snapshot.viewer,
        kernelCall(call),
        now,
        options,
      ),
    );
    const targets = new Map(drafts.map((draft) => [targetKey(draft.target), draft.target]));
    const draftBlocks = [...targets.values()].map((target) => ({
      target,
      ...wireTargetDiff(graph, after, target, now),
    }));
    const joinBlocks =
      join === null || joinSet === null
        ? []
        : reachedTargets(graph, joinSet.id, now)
            .filter((target) => !targets.has(targetKey(target)))
            .map((target) => ({ target, ...wireTargetDiff(graph, after, target, now, true) }))
            .filter(({ diff }) =>
              LEVELS.some((level) => diff.tiers[level].some((chip) => chip.tone !== "same")),
            );
    return { refusal: null, gate: worstGate(gates), blocks: [...draftBlocks, ...joinBlocks], after };
  })();

  // ── The runs ─────────────────────────────────────────────────────────────────
  /** The caller hears of the made Member once, also when the user closes after a failed Wire. */
  const notified = useRef(false);
  const notify = (memberId: MemberId) => {
    if (notified.current) return;
    notified.current = true;
    props.onCreated?.(memberId);
  };
  const close = () => {
    if (createdId !== null) notify(createdId);
    props.onClose();
  };
  const fail = (text: string) => {
    setAlert(text);
    setSending(null);
  };

  /** Phase 1 (unless done), phase 2 for the drafts that remain, and phase 3 for a device. */
  const create = async (withWires: boolean) => {
    if (kind === null || paused) return;
    setAlert(null);
    let who = createdId ?? existingSet?.id ?? null;
    const member = createdId === null ? memberInput(null) : null;
    if (member !== null) {
      const checkAt = Date.now();
      const call = { name: "member.set", input: member } as const;
      const refusal = localRefusal(snapshot, call, checkAt);
      if (refusal !== null) return fail(refusal);
      const previewJoin = joinCall(PLACEHOLDER);
      if (previewJoin !== null) {
        const pre = applyCall(
          snapshot,
          { name: "member.set", input: memberInput(PLACEHOLDER)! },
          "wizard-pre",
        );
        const joinCheck = localRefusal(pre, previewJoin, checkAt);
        if (joinCheck !== null) return fail(joinCheck);
      }
      setSending("Creating…");
      const result = await store.run("member.set", member);
      if (!result.ok) return fail(resultNotice(result) ?? "The Member was not made.");
      who = result.data.memberId;
      setCreatedId(who);
    }
    if (who === null) return fail("Pick a group for the device.");
    const wires = withWires ? drafts : [];
    const join = joinCall(who);
    if (join !== null || wires.length > 0) {
      setSending(wires.length > 0 ? "Granting…" : "Adding to group…");
      const at = Date.now();
      const results = await store.runBatch([
        ...(join === null ? [] : [join]),
        ...wires.map((draft) => wireCall(draft, who, at)),
      ]);
      const done = results.filter((result) => result.ok).length;
      const offset = join === null ? 0 : 1;
      if (join !== null && done >= 1) setJoinPending(false);
      if (done < wires.length + offset) {
        const last = results.at(-1);
        const reason = last === undefined ? "no answer." : (resultNotice(last) ?? "no answer.");
        const subject = isDevice ? (existingSet?.name ?? deviceGroupName) : shownName;
        if (done < offset)
          return fail(
            `Created ${subject}, but adding it to ${joinSet?.name} did not run: ${reason} Retry or close.`,
          );
        const failed = wires[done - offset];
        setDrafts(wires.slice(done - offset));
        const target = failed ? targetLabel(graph, failed.target) : "a target";
        return fail(
          `Created ${subject}, but the Wire on ${target} did not run: ${reason} Retry the remaining Wires or close.`,
        );
      }
      if (withWires) setDrafts([]);
    }
    if (isDevice) {
      setSending("Making invite…");
      try {
        // The viewer's own single group: the Worker picks it when the input names none.
        const own = mySets.length === 1 && mySets[0]?.id === who;
        setInvite(await devices.invite(name.trim(), own ? null : who));
        setStep("pair");
        setSending(null);
        notify(who);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    store.setNotice(
      wires.length > 0
        ? `Created ${shownName} with ${plural(wires.length, "Wire")}.`
        : `Created ${shownName}.`,
    );
    notify(who);
    props.onClose();
  };

  // ── Rendering ────────────────────────────────────────────────────────────────
  const steps: readonly { readonly key: Step; readonly label: string }[] = [
    { key: "kind", label: "Kind" },
    { key: "details", label: "Details" },
    { key: "access", label: "Access (optional)" },
    ...(isDevice ? [{ key: "pair" as const, label: "Pair" }] : []),
  ];
  const stepIndex = steps.findIndex((each) => each.key === step);
  /** A made Member keeps its kind and details; an invite ends the flow. */
  const reachable = (key: Step, index: number) =>
    index < stepIndex && step !== "pair" && !(createdId !== null && (key === "kind" || key === "details"));

  const pickKind = (next: WizardKind) => {
    setKind(next);
    setStep("details");
  };

  const onKindKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(kindCards.current?.querySelectorAll<HTMLButtonElement>(".nmw-kind") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const move = KIND_KEYS[event.key];
    if (move === undefined || at < 0) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(buttons.length - 1, at + move))]?.focus();
  };

  const targetPill =
    props.initialTarget === undefined ? null : (
      <Tag tone="plain">{`For ${targetLabel(graph, props.initialTarget)} · ${LEVEL_MARK[props.initialLevel ?? "view"]}`}</Tag>
    );

  const heading =
    step === "pair" && invite !== null ? (
      `Pair ${invite.name}`
    ) : (
      <>
        New Member
        {targetPill && <span className="nmw-context">{targetPill}</span>}
      </>
    );

  const footer = (() => {
    if (step === "pair")
      return (
        <Button variant="primary" onClick={close}>
          Done
        </Button>
      );
    const back = (to: Step) => (
      <Button
        className="nmw-back"
        // A made Member keeps its kind and details.
        disabled={sending !== null || createdId !== null}
        onClick={() => setStep(to)}
      >
        ← Back
      </Button>
    );
    if (step === "kind") return <Button onClick={close}>Cancel</Button>;
    if (step === "details") {
      const next = (
        <Button variant="primary" type="submit" form={formId} disabled={!detailsReady}>
          {isDevice && existing && props.initialTarget === undefined
            ? "Next: Add access →"
            : "Next: Grant access →"}
          {drafts.length > 0 && <span className="badge">{drafts.length}</span>}
        </Button>
      );
      if (!isDevice)
        return (
          <>
            {back("kind")}
            <Button disabled={!detailsReady || sending !== null || paused} onClick={() => void create(false)}>
              {sending ??
                (createdId !== null && joinPendingFor() ? `Add to ${joinSet?.name}` : "Just create")}
            </Button>
            {next}
          </>
        );
      if (existing && props.initialTarget === undefined)
        return (
          <>
            {back("kind")}
            <Button disabled={!detailsReady} onClick={() => setStep("access")}>
              Next: Add access →
            </Button>
            <Button
              variant="primary"
              disabled={!detailsReady || sending !== null || paused}
              onClick={() => void create(false)}
            >
              {sending ?? "Make invite"}
            </Button>
          </>
        );
      return (
        <>
          {back("kind")}
          <Button disabled={!detailsReady || sending !== null || paused} onClick={() => void create(false)}>
            {sending ?? "Make invite without access"}
          </Button>
          {next}
        </>
      );
    }
    const blocked = paused || preview?.refusal != null || preview?.gate?.kind === "deny" || sending !== null;
    const gate =
      preview?.gate && preview.gate.kind !== "allow" && preview.gate.kind !== "deny" ? preview.gate : null;
    const primary =
      drafts.length === 0
        ? isDevice
          ? "Make invite"
          : createdId === null
            ? "Create Member"
            : joinPendingFor()
              ? `Add to ${joinSet?.name}`
              : "Done"
        : isDevice
          ? "Grant & make invite"
          : createdId === null
            ? `Create & grant ${plural(drafts.length, "Wire")}`
            : `Retry ${plural(drafts.length, "Wire")}`;
    return (
      <>
        {back("details")}
        {drafts.length > 0 &&
          (createdId !== null && !isDevice ? (
            <Button disabled={sending !== null} onClick={close}>
              Close
            </Button>
          ) : (
            <Button disabled={sending !== null || paused} onClick={() => void create(false)}>
              Skip access
            </Button>
          ))}
        {gate && <GateTag gate={gate} compact />}
        <Button
          variant="primary"
          disabled={blocked}
          onClick={() =>
            drafts.length === 0 && createdId !== null && !isDevice && !joinPendingFor()
              ? close()
              : void create(true)
          }
        >
          {sending ?? primary}
        </Button>
      </>
    );
  })();

  return (
    <Dialog
      open
      className="member-wizard"
      onClose={close}
      heading={heading}
      headerActions={
        <Button size="sm" icon aria-label="Close" onClick={close}>
          ✕
        </Button>
      }
      footer={<div className="nmw-foot">{footer}</div>}
    >
      {step !== "pair" && (
        <ol className="nmw-steps" aria-label="Steps">
          {steps.map((each, index) => (
            <li key={each.key}>
              <button
                type="button"
                className="nmw-step"
                aria-current={each.key === step ? "step" : undefined}
                data-done={index < stepIndex ? "true" : undefined}
                disabled={!reachable(each.key, index)}
                onClick={() => setStep(each.key)}
              >
                <span className="nmw-step-n">{index + 1}</span>
                {each.label}
              </button>
            </li>
          ))}
        </ol>
      )}

      {paused && step !== "kind" && step !== "pair" && (
        <p className="matrix-alert" role="alert">
          kitshn is paused — resume before creating Members or Wires.
        </p>
      )}

      {step === "kind" && (
        <div className="nmw-kind-step">
          <div className="nmw-kinds" ref={kindCards} role="group" aria-label="Kind" onKeyDown={onKindKeys}>
            {KINDS.map((each) => (
              <button
                key={each.kind}
                type="button"
                className="nmw-kind"
                aria-pressed={kind === each.kind}
                onClick={() => pickKind(each.kind)}
              >
                <span className={cx("nmw-kind-icon", `k-${each.kind}`)} aria-hidden="true">
                  <Icon name={each.icon} />
                </span>
                <span className="nmw-kind-text">
                  <strong>{each.title}</strong>
                  <span className="muted">{each.text}</span>
                </span>
                <Tag tone="plain">{each.auth}</Tag>
              </button>
            ))}
          </div>
          <p className="nmw-machines muted">
            Adding a server or workstation?{" "}
            {props.onOpenMachines && (
              <button type="button" className="nmw-link" onClick={props.onOpenMachines}>
                Join in Machines →
              </button>
            )}{" "}
            <button type="button" className="nmw-link" onClick={() => pickKind("place")}>
              Manual place identity
            </button>
          </p>
        </div>
      )}

      {step === "details" && kind !== null && (
        <form
          id={formId}
          className="form nmw-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (detailsReady) setStep("access");
          }}
        >
          {/* A made Member keeps its kind and details: a retry only sends what is left. */}
          <fieldset className="nmw-fields" disabled={createdId !== null}>
            <span className="label">{KIND_TITLE[kind]}</span>
            {kind === "person" && (
              <>
                <Field
                  label="Email address"
                  type="email"
                  value={email}
                  placeholder="alex@example.com"
                  spellCheck={false}
                  autoFocus
                  error={errors.identity ?? errors.duplicate}
                  onChange={(event) => setEmail(event.target.value)}
                />
                {email.trim() !== normalizeEmail(email) && errors.identity === null && (
                  <p className="matrix-note">{`Stored as ${normalizeEmail(email)} to match Cloudflare Access.`}</p>
                )}
                <NameField
                  value={nameValue}
                  max={MAX_NAME}
                  placeholder="alex"
                  error={errors.name}
                  onChange={(value) => {
                    setName(value);
                    setNameEdited(true);
                  }}
                />
              </>
            )}
            {kind === "repo" && (
              <>
                <Field
                  label="Repository (owner/name)"
                  value={externalId}
                  placeholder="owner/repo"
                  spellCheck={false}
                  autoFocus
                  error={errors.identity ?? errors.duplicate}
                  onChange={(event) => setExternalId(event.target.value)}
                />
                {externalId.trim() !== "" && repo !== externalId.trim() && errors.identity === null && (
                  <p className="matrix-note">{`Normalized to ${repo}`}</p>
                )}
                <NameField
                  value={nameValue}
                  max={MAX_NAME}
                  placeholder="owner/repo"
                  error={errors.name}
                  onChange={(value) => {
                    setName(value);
                    setNameEdited(true);
                  }}
                />
                <p className="matrix-note">
                  GitHub Actions OIDC also makes a repo Member on its first deploy when the owner is trusted.
                  Add it here to wire its Rooms beforehand.
                </p>
              </>
            )}
            {(kind === "token" || kind === "place") && (
              <>
                <NameField
                  value={nameValue}
                  max={MAX_NAME}
                  placeholder={kind === "token" ? "ci-bot" : "studio"}
                  error={errors.name}
                  autoFocus
                  onChange={(value) => {
                    setName(value);
                    setNameEdited(true);
                  }}
                />
                <Field
                  label={kind === "token" ? "Service token client id" : "Machine id"}
                  className="mono"
                  value={externalId}
                  placeholder={kind === "token" ? "abc123.access" : "<placeId>/<plugin>:<subject>"}
                  spellCheck={false}
                  error={errors.identity ?? errors.duplicate}
                  onChange={(event) => setExternalId(event.target.value)}
                />
                {kind === "token" && (
                  <>
                    <Field
                      label="Access service token id (optional)"
                      className="mono"
                      value={serviceTokenId}
                      placeholder="tok-1"
                      spellCheck={false}
                      error={errors.tokenId}
                      onChange={(event) => setServiceTokenId(event.target.value)}
                    />
                    <p className="matrix-note">
                      Needed to open Access-protected apps and sites (K-402). Leave blank for op-only or /mcp
                      tokens.
                    </p>
                  </>
                )}
                {kind === "place" && (
                  <p className="matrix-note">
                    A machine that joins through the Machines panel gets its identity by itself. Use this only
                    to register an attested sub-identity before it calls.
                  </p>
                )}
              </>
            )}
            {(kind === "set" || kind === "identity") && (
              <>
                <NameField
                  value={nameValue}
                  max={MAX_NAME}
                  placeholder={kind === "identity" ? "Dana" : "family"}
                  error={errors.name}
                  autoFocus
                  onChange={(value) => {
                    setName(value);
                    setNameEdited(true);
                  }}
                />
                {kind === "set" && createdId === null && sets.some((set) => set.name === shownName) && (
                  <p className="matrix-note">Another group has this name already.</p>
                )}
                <GroupPicker
                  graph={graph}
                  account={kind === "identity"}
                  picked={picked}
                  onPicked={setPicked}
                  search={pickSearch}
                  onSearch={setPickSearch}
                />
                {errors.picks !== null && <span className="field-error">{errors.picks}</span>}
                {joinRefusal !== null && <span className="field-error">{joinRefusal}</span>}
              </>
            )}
            {isDevice && (
              <>
                <NameField
                  value={name}
                  max={MAX_DEVICE_NAME}
                  label="Device name"
                  placeholder="Pixel 9"
                  error={errors.name}
                  autoFocus
                  onChange={(value) => {
                    setName(value);
                    setNameEdited(true);
                  }}
                />
                <p className="matrix-note">
                  A paired device gets a one-time service token inside a group and inherits that group&apos;s
                  Wires.
                </p>
                {joinSet !== null ? (
                  <p className="matrix-note">{`The device joins the group ${joinSet.name}.`}</p>
                ) : (
                  sets.length > 0 && (
                    <Segmented
                      label="Device group"
                      options={[
                        { value: "existing", label: "Join existing group" },
                        { value: "new", label: "New group for this device" },
                      ]}
                      value={groupMode}
                      onChange={setGroupMode}
                    />
                  )
                )}
                {joinSet !== null ? null : existing ? (
                  <div className="pick" role="group" aria-label="Group">
                    {sets.map((set) => (
                      <Button
                        key={set.id}
                        size="sm"
                        pressed={set.id === existingSetId}
                        onClick={() => setExistingSetId(set.id)}
                      >
                        <Icon name="people" />{" "}
                        {`${set.name} · ${plural(roomCounts.get(set.id) ?? 0, "room")}`}
                      </Button>
                    ))}
                  </div>
                ) : (
                  <Field
                    label="New group name"
                    value={groupNameValue}
                    maxLength={MAX_NAME}
                    placeholder="Pixel 9"
                    error={errors.group}
                    onChange={(event) => {
                      setGroupName(event.target.value);
                      setGroupNameEdited(true);
                    }}
                  />
                )}
              </>
            )}
            {joinSet !== null && !isDevice && (
              <p className="matrix-note">{`After it is made, this Member joins the group ${joinSet.name}.`}</p>
            )}
          </fieldset>
        </form>
      )}

      {step === "access" && kind !== null && (
        <div className="nmw-access">
          {joinSet !== null && !isDevice && (
            <p className="matrix-note">{`After it is made, ${shownName} joins the group ${joinSet.name}.`}</p>
          )}
          {existingSet !== null && (
            <div className="panel-note nmw-widen" role="note">
              <p>
                {`Wires added here go on the group ${existingSet.name}, so all ${plural(leavesOf(graph, existingSet.id).size, "member")} of ${existingSet.name} get them too.`}
              </p>
              {createdId === null && joinSet === null && (
                <Button size="sm" onClick={() => setGroupMode("new")}>
                  {`Switch to new group "${name.trim()}"`}
                </Button>
              )}
            </div>
          )}
          {drafts.length === 0 && (
            <p className="matrix-note">
              No Wires yet. The Member reaches nothing until a Wire gives it a Room or card.
            </p>
          )}
          <ul className="nmw-drafts" aria-label="Draft Wires">
            {drafts.map((draft) => (
              <DraftRow
                key={draft.id}
                graph={graph}
                draft={draft}
                open={openOptions === draft.id}
                passkeyOk={passkeyOk}
                onToggle={() => setOpenOptions(openOptions === draft.id ? null : draft.id)}
                onChange={(next) => setDrafts(drafts.map((each) => (each.id === draft.id ? next : each)))}
                onRemove={() => setDrafts(drafts.filter((each) => each.id !== draft.id))}
              />
            ))}
          </ul>
          <Button size="sm" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            + Add Room or card
          </Button>
          {adding && (
            <TargetPicker
              graph={graph}
              search={targetSearch}
              onSearch={setTargetSearch}
              taken={new Set(drafts.map((draft) => targetKey(draft.target)))}
              onPick={(target) => {
                setDrafts([...drafts, newDraft(target, "view")]);
                setAdding(false);
                setTargetSearch("");
              }}
            />
          )}
          {preview?.refusal != null && (
            <p className="matrix-alert" role="alert">
              {preview.refusal}
            </p>
          )}
          {preview?.gate?.kind === "deny" && (
            <p className="matrix-alert" role="alert">
              {preview.gate.reason}
            </p>
          )}
          {preview !== null &&
            preview.blocks.map(({ target, diff, empty }) => (
              <section
                key={targetKey(target)}
                className="nmw-preview"
                aria-label={`Access of ${targetLabel(graph, target)}`}
              >
                <div className="nmw-preview-head">
                  <TargetChip graph={graph} target={target} />
                  {empty && <span className="muted">Empty Room · future cards here inherit this Wire.</span>}
                </div>
                <MatrixDiff
                  graph={preview.after ?? graph}
                  diff={diff}
                  now={now}
                  mini
                  partial={!snapshot.admin}
                />
              </section>
            ))}
        </div>
      )}

      {step === "pair" && invite !== null && (
        <div className="nmw-pair">
          <InviteShown invite={invite} />
        </div>
      )}

      {alert !== null && (
        <p className="matrix-alert" role="alert">
          {alert}
        </p>
      )}
    </Dialog>
  );
}

function NameField(props: {
  readonly value: string;
  readonly max: number;
  readonly label?: string;
  readonly placeholder: string;
  readonly error: string | null;
  readonly autoFocus?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Field
      label={props.label ?? "Display name"}
      value={props.value}
      maxLength={props.max}
      placeholder={props.placeholder}
      error={props.error}
      autoFocus={props.autoFocus ?? false}
      onChange={(event) => props.onChange(event.target.value)}
    />
  );
}

/** The name of a target for a sentence: the Room, `Parent / Folder`, or the card title. */
export function targetLabel(graph: Graph, target: Target): string {
  if (target.targetKind === "room") {
    const room = graph.rooms.get(target.targetId);
    if (!room) return target.targetId;
    const parent = room.parentRoomId === null ? undefined : graph.rooms.get(room.parentRoomId);
    return parent ? `${parent.name} / ${room.name}` : room.name;
  }
  const card = graph.cards.get(target.targetId);
  return card ? cardFace(card).title : target.targetId;
}

export function TargetChip({ graph, target }: { readonly graph: Graph; readonly target: Target }) {
  if (target.targetKind === "room") {
    const room = graph.rooms.get(target.targetId);
    return room ? <RoomChip room={room} /> : <span className="mono">{target.targetId}</span>;
  }
  const card = graph.cards.get(target.targetId);
  if (!card) return <span className="mono">{target.targetId}</span>;
  return (
    <>
      <CardChip card={card} />
      {card.roomId === PRIVATE_ROOM_ID && <Tag tone="stone">in Private</Tag>}
    </>
  );
}

/**
 * The members of a new group, or the sign-ins of a new account: a filtered checklist, and the leaves that the picks
 * resolve to. An account takes only leaves, each from no other account.
 */
function GroupPicker(props: {
  readonly graph: Graph;
  readonly account: boolean;
  readonly picked: ReadonlySet<MemberId>;
  readonly onPicked: (next: ReadonlySet<MemberId>) => void;
  readonly search: string;
  readonly onSearch: (value: string) => void;
}) {
  const { graph, picked } = props;
  const needle = props.search.trim().toLowerCase();
  const choices = props.account
    ? signInCandidates(graph, null).map(({ leaf, takenBy }) => ({ member: leaf, takenBy }))
    : [...graph.members.values()]
        // A `place:*` set sits in no other set.
        .filter((member) => !isSelfReportedSet(member))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((member) => ({ member, takenBy: null }));
  const members = choices.filter(({ member }) =>
    `${member.name} ${member.kind === "leaf" ? member.externalId : ""}`.toLowerCase().includes(needle),
  );
  const leaves = [...leavesOfAll(graph, picked)]
    .map((id) => graph.members.get(id))
    .filter((member): member is Member => member !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <span className="label">{props.account ? "Sign-ins" : "Members"}</span>
      <input
        className="field"
        type="search"
        aria-label="Filter members"
        placeholder={
          props.account ? "Filter people, devices, tokens…" : "Filter people, tokens, repos, groups…"
        }
        value={props.search}
        onChange={(event) => props.onSearch(event.target.value)}
        onKeyDown={(event) => {
          // Enter in the filter never submits the step.
          if (event.key === "Enter") event.preventDefault();
        }}
      />
      <div
        className="nmw-picks"
        role="group"
        aria-label={props.account ? "Sign-ins of this account" : "Members of this group"}
      >
        {members.length === 0 && <span className="muted">No Member matches.</span>}
        {members.map(({ member, takenBy }) => (
          <Checkbox
            key={member.id}
            className="nmw-pick"
            label={
              <>
                <Icon name={memberIcon(member)} />
                <span>{member.name}</span>
                <span className="muted mono">
                  {member.kind === "leaf"
                    ? member.externalId
                    : `(${plural(childrenOf(member).length, member.kind === "identity" ? "sign-in" : "member")})`}
                </span>
                {takenBy !== null && <span className="muted">{`· in ${takenBy.name}`}</span>}
                {member.id === EVERYONE_MEMBER_ID && picked.has(member.id) && (
                  <Tag tone="coral">Public · anyone on the internet</Tag>
                )}
              </>
            }
            checked={picked.has(member.id)}
            disabled={takenBy !== null}
            onChange={(event) => {
              const next = new Set(picked);
              if (event.target.checked) next.add(member.id);
              else next.delete(member.id);
              props.onPicked(next);
            }}
          />
        ))}
      </div>
      <div className="nmw-resolve" role="status">
        {picked.size === 0 ? (
          <span className="muted">
            {props.account
              ? "No sign-ins yet — you can link them now or later."
              : "Empty group — you can add members now or later."}
          </span>
        ) : leaves.length === 0 ? (
          <span className="muted">Selected groups currently have no members.</span>
        ) : (
          <>
            <span>
              {props.account
                ? `Resolves to ${leaves.length} ${leaves.length === 1 ? "sign-in" : "sign-ins"}:`
                : `Resolves to ${leaves.length} ${leaves.length === 1 ? "identity" : "identities"}:`}
            </span>
            {leaves.slice(0, 8).map((leaf) => (
              <span key={leaf.id} className="chip">
                <Icon name={memberIcon(leaf)} />
                {leaf.name}
              </span>
            ))}
            {leaves.length > 8 && <span className="muted">{`+${leaves.length - 8} more`}</span>}
          </>
        )}
      </div>
    </>
  );
}

/** Rooms and Folders (not Private, not kitshn) and cards by Room, filtered by a search. */
export function TargetPicker(props: {
  readonly graph: Graph;
  readonly search: string;
  readonly onSearch: (value: string) => void;
  readonly taken: ReadonlySet<string>;
  readonly onPick: (target: Target) => void;
}) {
  const { graph } = props;
  const needle = props.search.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  // The Private room holds no Wires; a Wire on kitshn makes an owner, which the Access Matrix grants on purpose.
  const rooms = mapRooms(graph)
    .filter((room) => room.id !== PRIVATE_ROOM_ID)
    .map((room) => ({ room, target: roomTarget(room.id), label: targetLabel(graph, roomTarget(room.id)) }))
    .filter(({ label, target }) => matches(label) && !props.taken.has(targetKey(target)))
    .sort((a, b) => a.label.localeCompare(b.label));
  const cards = [...graph.cards.values()]
    .map((card) => ({
      card,
      target: { targetKind: "card", targetId: card.id } as const,
      label: targetLabel(graph, { targetKind: "card", targetId: card.id }),
    }))
    .filter(({ label, target }) => matches(label) && !props.taken.has(targetKey(target)))
    .sort((a, b) => a.label.localeCompare(b.label));
  const cardCount = (roomId: string) =>
    [...graph.cards.values()].filter(
      (card) => card.roomId === roomId || graph.rooms.get(card.roomId)?.parentRoomId === roomId,
    ).length;
  return (
    <div className="nmw-targets" role="group" aria-label="Add a target">
      <input
        className="field"
        type="search"
        aria-label="Search Rooms and cards"
        placeholder="Search Rooms and cards…"
        autoFocus
        value={props.search}
        onChange={(event) => props.onSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.preventDefault();
        }}
      />
      <span className="label">Rooms & Folders</span>
      <div className="pick">
        {rooms.map(({ room, target, label }) => (
          <Button key={room.id} size="sm" onClick={() => props.onPick(target)}>
            {label} <span className="muted mono">{cardCount(room.id)}</span>
          </Button>
        ))}
        {rooms.length === 0 && <span className="muted">No Room matches.</span>}
      </div>
      <span className="label">Cards</span>
      <div className="pick">
        {cards.map(({ card, target, label }) => (
          <Button key={card.id} size="sm" onClick={() => props.onPick(target)}>
            {label}
            {card.roomId === PRIVATE_ROOM_ID && <Tag tone="stone">in Private</Tag>}
          </Button>
        ))}
        {cards.length === 0 && <span className="muted">No card matches.</span>}
      </div>
    </div>
  );
}

/** One draft Wire: its target, level, an Options drawer (expiry, asks, passkey, ops) and remove. */
function DraftRow(props: {
  readonly graph: Graph;
  readonly draft: DraftWire;
  readonly open: boolean;
  readonly passkeyOk: boolean;
  readonly onToggle: () => void;
  readonly onChange: (next: DraftWire) => void;
  readonly onRemove: () => void;
}) {
  const { graph, draft, passkeyOk } = props;
  const label = targetLabel(graph, draft.target);
  const approvers = [...graph.members.values()]
    .filter((member) => member.id !== EVERYONE_MEMBER_ID && !isSelfReportedSet(member))
    .sort((a, b) => a.name.localeCompare(b.name));
  const summary: ReactNode[] = [
    ...(draft.expiry === "permanent" ? [] : [draft.expiry]),
    ...(draft.asks === null ? [] : [`asks ${graph.members.get(draft.asks)?.name ?? draft.asks}`]),
    ...(draft.needsPasskey && passkeyOk ? ["key"] : []),
    ...(draft.ops.length === 0 ? [] : [opsLabel(draft.ops)]),
  ];
  return (
    <li className="nmw-draft" aria-label={`Wire on ${label}`}>
      <div className="nmw-draft-row">
        <span className="nmw-draft-target">
          <TargetChip graph={graph} target={draft.target} />
        </span>
        <Segmented
          label={`Level on ${label}`}
          options={LEVEL_OPTIONS}
          value={draft.level}
          onChange={(level) => props.onChange({ ...draft, level })}
        />
        <Button size="sm" aria-expanded={props.open} onClick={props.onToggle}>
          Options ▾
          {summary.map((each) => (
            <span key={String(each)} className="chip-tag">
              {each}
            </span>
          ))}
        </Button>
        <Button size="sm" icon aria-label={`Remove the Wire on ${label}`} onClick={props.onRemove}>
          ✕
        </Button>
      </div>
      {props.open && (
        <div className="nmw-options">
          <span className="label">Expiry</span>
          <Segmented
            label="Expiry"
            options={EXPIRY_OPTIONS}
            value={draft.expiry}
            onChange={(expiry) => props.onChange({ ...draft, expiry })}
          />
          <AsksPicker
            members={approvers}
            asks={draft.asks}
            onChange={(asks) => props.onChange({ ...draft, asks })}
          />
          <Checkbox
            label="Needs a passkey"
            checked={draft.needsPasskey && passkeyOk}
            disabled={!passkeyOk}
            onChange={(event) => props.onChange({ ...draft, needsPasskey: event.target.checked })}
          />
          {!passkeyOk && <p className="matrix-note">Only a person can prove a passkey.</p>}
          <OpsField graph={graph} ops={draft.ops} onChange={(ops) => props.onChange({ ...draft, ops })} />
        </div>
      )}
    </li>
  );
}
