import { listenTo } from "../lib/map-requests.ts";
import { ASKED } from "../lib/op.ts";
import {
  canonicalJson,
  describeRequirements,
  EVERYONE_MEMBER_ID,
  PRIVATE_ROOM_ID,
  KITSHN_ROOM_ID,
  targetKey,
  type Graph,
  type Target,
  type Wire,
  type MemberId,
  type Level,
  type AskId,
  type Member,
  type PolicyWire,
  type WireId,
  cardTarget,
  normalizeWireRequirements,
  roomTarget,
  writtenConditions,
} from "@kitshn/core/client";
import { useEffect, useEffectEvent, useMemo, useState, useLayoutEffect, useRef } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { cardFace, cardLink } from "./face.ts";
import { checksAddress } from "./site-face.ts";
import { memberIcon } from "./MatrixDiff.tsx";
import { WireEditor, type NewShare } from "./WireEditor.tsx";
import { kernelCall } from "./apply.ts";
import { gateOptionsOf, kernelGate } from "./impact.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";
import { comparedWire, conditions, nameOf, titleOf, type Lookup, type ReadAccess } from "./sharing.ts";
import { useGuestShare } from "./GuestShare.tsx";
import { listOf, ReadsAgain } from "./MapSharing.tsx";
import { useIdentityReview } from "./IdentityReview.tsx";
import { reasonFor } from "../ask/identity.ts";
import { matchesSource, ordinaryCall, type IdentitySharing } from "../ask/identity-sharing.ts";
import "./share.css";

interface Props {
  identity?: IdentitySharing | undefined;
  graph: Graph;
  snapshot: RoomsSnapshot;
  target: Target;
  read: ReadAccess | undefined;
  runCall: ReturnType<typeof useRooms>["runCall"];
  now: number;
  onClose: () => void;
  onNewMember?: ((share: NewShare) => void) | undefined;
}

function SitePolicy({ site, graph }: { site: Lookup["site"]; graph: Graph }) {
  if (!site) return null;
  const people = (ids: readonly string[]) => ids.map((id) => nameOf(graph, id)).join(", ") || "none";
  return (
    <div className="share-note">
      <strong>{site.public ? "Public Site" : "Restricted Site"}</strong>
      <p>
        Sign-in · {site.anyLogin ? "Anyone who signs in" : people(site.plainLogin)}
        <br />
        Passkey · {people(site.passkeyLogin)}
      </p>
      {[...site.collections, ...(site.queries ?? [])].map((entry, i) => (
        <p key={i}>
          {"rules" in entry ? "Collection" : "Query"} {entry.name} ·{" "}
          {entry.publicRead ? "Anyone can read" : "Restricted"}
        </p>
      ))}
    </div>
  );
}

function Address({ graph, target, committed }: { graph: Graph; target: Target; committed: boolean }) {
  if (target.targetKind !== "card") return null;
  const card = graph.cards.get(target.targetId);
  const address = card && cardFace(card).address;
  const url = address && addressUrl(address);
  if (!address)
    return (
      <div className="share-address">
        <div className="share-line">
          <span className="mono">{cardLink(target.targetId)}</span>
          <CopyButton text={cardLink(target.targetId)} idle="Copy link" label="Copy link" />
        </div>
        <p>This link opens the Card in kitshn, for whoever has access. It has no web address.</p>
      </div>
    );
  const label = committed && url ? "Copy link" : "Copy address";
  return (
    <div className="share-address">
      <div className="share-line">
        <span className="mono">{url || address}</span>
        <CopyButton text={url || address} idle={label} label={label} />
      </div>
      <p>Copying grants no access. This address has not been checked as the recipient.</p>
    </div>
  );
}

function grantSource(graph: Graph, grant: Lookup["grants"][number]) {
  const source = titleOf(graph, grant.on);
  if (grant.leafId !== grant.who) return "through " + nameOf(graph, grant.who) + " on " + source;
  return (grant.inherited ? "inherited from " : "directly on ") + source;
}

/**
 * The shares that kitshn listed, each in its two forms. The list describes one with several conditions by its first approver
 * and has the conditions beside that. `plain`: the description, as the map has it. `source`: the conditions, as they are kept.
 */
const sharesIn = (lookup: Lookup) =>
  [...lookup.wires, ...lookup.inheritedWires].map((listed) => {
    const {
      requirements,
      defaultAgeMs: _,
      ...plain
    } = listed as Omit<Wire, "id"> & {
      readonly id: WireId;
      readonly requirements?: unknown;
      readonly defaultAgeMs?: number;
    };
    const { asks: __, needsPasskey: ___, self: ____, ...scope } = plain;
    const source = requirements ? { ...scope, requirements } : plain;
    return { id: plain.id, plain: plain as Wire, source: source as unknown as PolicyWire };
  });
/**
 * The map of this page with the people and the shares that only a passkey showed. The map itself never gets them. They are
 * there to look up, and who has access comes from the answer of kitshn.
 */
function withShown(graph: Graph, lookup: Lookup): Graph {
  const members = new Map(graph.members);
  const leavesOf = new Map(graph.leavesOf);
  const wires = new Map(graph.wires);
  for (const { id, kind, name, verifier, externalId } of lookup.people ?? []) {
    if (members.has(id as MemberId)) continue;
    const inside = kind === "set" ? { memberIds: [] } : { leafIds: [] };
    const member = {
      id,
      kind,
      name,
      ...(kind === "leaf" ? { verifier, externalId: externalId ?? "" } : inside),
    };
    members.set(id as MemberId, member as unknown as Member);
    leavesOf.set(id as MemberId, new Set(kind === "leaf" ? [id as MemberId] : []));
  }
  for (const { id, plain } of sharesIn(lookup)) if (!wires.has(id)) wires.set(id, plain);
  return { ...graph, members, leavesOf, wires } as Graph;
}
const withShares = (identity: IdentitySharing, lookup: Lookup): IdentitySharing => ({
  ...identity,
  wires: new Map([
    ...sharesIn(lookup).map(({ id, source }): [WireId, PolicyWire] => [id, source]),
    ...identity.wires,
  ]),
});

/** Keep the draft mounted while the Worker reviews it. */
export function useSharing(props: Props) {
  const { snapshot, target, read, runCall, now, onClose, onNewMember } = props;
  const [lookup, setLookup] = useState<Lookup | null>(null);
  /** This panel shows what a passkey opened. Closing it or a reload forgets that, and so does a read that opens nothing. */
  const [proved, setProved] = useState(false);
  const graph = useMemo(
    () => (lookup?.people ? withShown(props.graph, lookup) : props.graph),
    [props.graph, lookup],
  );
  const [editor, setEditor] = useState<Level | Wire | null>(null);
  const [error, setError] = useState("");
  /**
   * `asked`: the request that `status` is about. It changes with that request. `ofRequest`: it says how one went, and names
   * nobody who got a share.
   */
  const [{ status, asked }, setSaid] = useState<{ status: string; asked?: AskId; ofRequest?: true }>({
    status: "",
  });
  const setStatus = (status: string) => setSaid({ status });
  useEffect(() => {
    if (asked === undefined) return;
    return listenTo(asked, {
      waits: () => {},
      ended: (status) => setSaid({ status, ofRequest: true }),
      lost: () => setSaid({ status: `${ASKED} Your Inbox shows how it goes on.`, ofRequest: true }),
      beside: true,
    });
  }, [asked]);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [committed, setCommitted] = useState<MemberId | null>(null);
  /** The text for the person who got access just now. */
  const [invitation, setInvitation] = useState<string | null>(null);
  const installation = target.targetKind === "room" && target.targetId === KITSHN_ROOM_ID;
  const privateRoom = target.targetKind === "room" && target.targetId === PRIVATE_ROOM_ID;
  const refresh = () => {
    setError("");
    setLookup(null);
    setEditor(null);
    setVersion((v) => v + 1);
  };
  const guests = useGuestShare({
    storageKey: `kitshn.share.${JSON.stringify([snapshot.viewer, targetKey(target)])}.guests`,
    graph,
    snapshot,
    now,
    runCall,
    onShared: ({ existing, invitation }) => {
      setCommitted(null);
      setInvitation(invitation);
      setStatus(existing ? "Nothing changed. This share is already there." : "Shared.");
      refresh();
    },
  });
  const identity = props.identity && lookup?.people ? withShares(props.identity, lookup) : props.identity;
  const changes = useIdentityReview(
    identity,
    (proposal, asked) => {
      const edited = "wires" in proposal ? proposal.wires[0] : null;
      const given = edited && !("delete" in edited) ? edited.who : null;
      setInvitation(null);
      setCommitted(asked ? null : given);
      if (asked)
        setSaid({ status: `${ASKED} Nothing changes before it. Your Inbox shows the request.`, asked });
      else setStatus(given ? `Done. ${nameOf(graph, given)} has access.` : "Done. That share is gone.");
      refresh();
    },
    (edit, review) => {
      if (!("wires" in edit)) throw Error("The settings for verification have a page of their own.");
      const [{ id }] = edit.wires;
      const source = identity?.wires.get(id);
      const call = ordinaryCall(edit, source);
      const { kind } = kernelGate(
        graph,
        snapshot.viewer,
        kernelCall(call),
        Date.now(),
        gateOptionsOf(snapshot),
      );
      const before = lookup?.wires.find((wire) => wire.id === id);
      return runCall(call, {
        click: true,
        passkey: kind === "passkey",
        // The window of the passkey can stand open for a while, and somebody else can change this share meanwhile. Then the
        // Worker refuses the call, because the person read something else.
        sharing: {
          requestId: crypto.randomUUID(),
          reviewedWire: {
            viewerId: snapshot.viewer,
            // A review names the share as it was read, so it needs nothing else.
            ...(review
              ? { review: { proposal: review.proposal, reviewKey: review.reviewKey } }
              : {
                  expectedWire: before ? comparedWire(before as Wire) : null,
                  ...(source && !writtenConditions(source) && { expectedRequirements: source.requirements }),
                }),
          },
        },
      });
    },
    (proposal) => {
      if (!lookup || !identity || !("wires" in proposal) || snapshot.viewer !== identity.viewer || error)
        return false;
      const next = proposal.wires[0];
      const before = lookup.wires.find((w) => w.id === next.id);
      if ("delete" in next) return lookup.canRemove && !!before;
      return (
        snapshot.pauseMode === "off" &&
        !!lookup.canInvite &&
        !installation &&
        !privateRoom &&
        (next.endsAt === null || next.endsAt > Date.now())
      );
    },
  );
  /** Nothing that only the passkey showed stays, however it ended: by its time, a Pause, or the share behind it. */
  const passkeyEnds = useEffectEvent(() => {
    changes.interrupt("Your passkey does not count any more. Press Show all shares here and choose again.");
    setProved(false);
    // Nobody took away a share that only the passkey showed, so its editor closes.
    if (typeof editor === "object" && editor && !props.graph.wires.has(editor.id)) setEditor(null);
    // Another line can name somebody whom only the passkey showed. That of a request stays, and goes on with it.
    setSaid((last) => (last.asked !== undefined || last.ofRequest ? last : { status: "" }));
  });
  const forget = useEffectEvent(() => {
    passkeyEnds();
    setLookup(null);
    setVersion((v) => v + 1);
  });
  // The passkey stops counting also while nothing on the map changes, and then this panel would read nothing by itself.
  const forMs = lookup?.peopleForMs;
  useEffect(() => {
    if (forMs === undefined) return;
    const timer = setTimeout(() => forget(), forMs);
    return () => clearTimeout(timer);
  }, [lookup]);
  /** Reads of the list. With changes faster than the answers, each answer counts that is not older than the shown one. */
  const lists = useRef({ asked: 0, shown: 0 });
  useEffect(() => {
    const { current } = lists;
    // What was asked before this says nothing about now.
    const forgets = () => void (current.shown = current.asked + 1);
    forgets();
    return forgets;
  }, [snapshot.viewer, version, proved]);
  useEffect(() => {
    let active = true;
    if (!read || error) return;
    const load = async () => {
      const turn = ++lists.current.asked;
      const result = await read({
        ...listOf(target),
        ...(proved && { proved }),
      });
      if (turn < lists.current.shown) return;
      lists.current.shown = turn;
      if (
        result.caller !== snapshot.viewer ||
        !(
          (result.kind === "card" && target.targetKind === "card" && result.cardId === target.targetId) ||
          (result.kind === "room" && target.targetKind === "room" && result.roomId === target.targetId)
        )
      )
        throw Error("Access unavailable. Reload the map.");
      // The proof or the share is gone, so nothing comes back later without another press.
      if (proved && !result.people) passkeyEnds();
      setLookup(result);
    };
    void load().catch((e: unknown) => {
      // A new read follows by itself.
      if (e instanceof ReadsAgain || (e instanceof Error && e.name === "AbortError")) return;
      if (active) setError(e instanceof Error ? e.message : "Could not check access.");
    });
    return () => {
      active = false;
    };
  }, [read, snapshot.viewer, target.targetKind, target.targetId, version, proved, error, snapshot.graph]);
  const start = (call: Call) => {
    if (call.name !== "wire.set" && call.name !== "wire.delete") return;
    setStatus("");
    if (!identity?.extendedWrites || identity.viewer !== snapshot.viewer)
      return setError("Sharing is read-only for this account or installation.");
    const id = call.input.wireId;
    const before = id === null ? null : (lookup?.wires.find((w) => w.id === id) as Wire | undefined);
    const source = before ? identity.wires.get(before.id) : undefined;
    if (
      before === undefined ||
      // A plain change says nothing of conditions that only its source names.
      (before && (!matchesSource(before, source) || source?.requirements !== undefined)) ||
      (editor && typeof editor !== "string" && canonicalJson(editor) !== canonicalJson(before))
    )
      return setError("This Wire changed. Check access again.");
    setError("");
    if (call.name === "wire.delete") return void changes.start({ wires: [{ id: before!.id, delete: true }] });
    const { who, level, ops, endsAt } = call.input;
    void changes.start({
      wires: [
        {
          ...(target.targetKind === "card" ? cardTarget(target.targetId) : roomTarget(target.targetId)),
          id: before?.id ?? (crypto.randomUUID() as Wire["id"]),
          who: who as MemberId,
          level,
          ops,
          endsAt,
          requirements: normalizeWireRequirements(source ?? (call.input as unknown as Wire)),
        },
      ],
    });
  };
  const showAll = async () => {
    setBusy(true);
    setStatus("");
    try {
      await identity!.showAll!(target);
      setProved(true);
      setVersion((v) => v + 1);
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError"))
        setStatus(reasonFor(cause, "The passkey was not confirmed. Press again."));
    } finally {
      setBusy(false);
    }
  };
  const canInvite = lookup?.canInvite && !installation && !privateRoom && snapshot.pauseMode === "off";
  const enrollment =
    lookup?.canEnroll && onNewMember
      ? (share: NewShare) => {
          onClose();
          onNewMember(share);
        }
      : undefined;
  const back = () => {
    if (guests.active) {
      if (guests.busy) return;
      if (guests.sent) refresh();
      guests.back();
      return;
    }
    if (changes.active) {
      changes.back();
      return;
    }
    if (busy) return;
    setStatus("");
    if (error) refresh();
    else setEditor(null);
  };
  const section = useRef<HTMLDivElement>(null);
  const step = guests.active
    ? "guest"
    : changes.active
      ? "identity"
      : error
        ? "error"
        : editor
          ? "editing"
          : "idle";
  const previous = useRef(step);
  useLayoutEffect(() => {
    if (previous.current === step) return;
    previous.current = step;
    const root = section.current;
    if (!root) return;
    const focus =
      step === "editing" ? root.querySelector<HTMLElement>('[aria-label="Who"] input[type="search"]') : null;
    const destination =
      step === "idle" ? root.closest(".matrix")?.querySelector<HTMLElement>(".share-invite") : focus;
    (destination ?? root).focus({ preventScroll: true });
    (destination ?? root).scrollIntoView?.({ block: "nearest" });
    const matrix = root.closest(".matrix");
    if (matrix && step !== "idle") matrix.scrollTop = 0;
  }, [step]);
  const active = step !== "idle" || busy;
  const selected = typeof editor === "object" ? editor : null;
  /** The edited share as it is now. null: somebody took it away. */
  const current = (selected && (lookup?.wires.find((w) => w.id === selected.id) as Wire | undefined)) ?? null;
  const publicAccess = lookup?.grants.some(
    (g) =>
      g.leafId === EVERYONE_MEMBER_ID &&
      g.ops === null &&
      g.asks === null &&
      !identity?.wires.get(g.wireId as Wire["id"])?.requirements?.length &&
      (g.endsAt === null || g.endsAt > now),
  );
  const controls = read && (
    <div className="share-inline" ref={section} tabIndex={-1} aria-label="Sharing" role="region">
      {!changes.active && lookup?.partial && (
        <div className="share-warning share-line">
          <span>
            {lookup?.directWiresComplete
              ? "These are all shares here. Whoever has a share of more of kitshn, such as an owner, can have access too."
              : "You do not see everybody who has access here."}
          </span>
          {lookup?.passkeyShows && identity?.showAll && (
            <Button size="sm" disabled={busy} onClick={() => void showAll()}>
              Show all shares here
            </Button>
          )}
        </div>
      )}
      {status && (
        <p role="status" className="share-note">
          {status}
        </p>
      )}
      {status && invitation !== null && (
        <div className="share-address">
          <div className="share-line">
            <span>kitshn sends no email. Send them this yourself:</span>
            <CopyButton text={invitation} idle="Copy message" label="Copy message" />
          </div>
          <p className="share-message">{invitation}</p>
        </div>
      )}
      {guests.active ? (
        guests.controls
      ) : changes.active ? (
        changes.controls
      ) : error ? (
        <>
          <p role="alert" className="share-warning">
            {error}
          </p>
          <Button
            disabled={busy}
            onClick={() => {
              setStatus("");
              refresh();
            }}
          >
            Check access again
          </Button>
        </>
      ) : !lookup ? (
        <p role="status">Checking access…</p>
      ) : null}
      {lookup && editor && (
        <div hidden={!!error || changes.active || guests.active}>
          <WireEditor
            currentAccess={
              current && (
                <WireInfo identity={identity} graph={graph} lookup={lookup} wire={current} now={now} />
              )
            }
            identity={identity}
            stale={!!identity && identity.viewer !== snapshot.viewer}
            {...(selected && { current })}
            onReviewIdentity={changes.start}
            sent={guests.sent}
            key={typeof editor === "string" ? editor : editor.id}
            graph={graph}
            target={target}
            wire={typeof editor === "string" ? null : editor}
            level={typeof editor === "string" ? editor : "view"}
            now={now}
            invite={typeof editor === "string"}
            canRemove={lookup.canRemove}
            canEdit={!!canInvite && (!selected || graph.members.has(selected.who))}
            review
            memberIcon={(id) => memberIcon(graph.members.get(id)!)}
            onSend={start}
            onShare={guests.start}
            onClose={back}
            onNewMember={enrollment}
          />
        </div>
      )}
      {lookup && !error && !editor && !guests.active && (
        <>
          {guests.waiting}
          {publicAccess && (
            <p className="share-warning">Everyone has access, including visitors who have not signed in.</p>
          )}
          {privateRoom ? (
            <p>
              Private has no Room Wires. Moving a Card here removes its direct Wires. Top-level access still
              applies.
            </p>
          ) : null}
          <SitePolicy graph={graph} site={lookup.site} />
          {lookup.kind === "room" && (
            <details>
              <summary>Visible Cards and Folders · {lookup.descendants.length}</summary>
              {lookup.descendants.map((d) => (
                <div className="share-row" key={d.target.targetKind + d.target.targetId}>
                  <strong>{titleOf(graph, d.target)}</strong>
                  {d.grants.map((g, i) => (
                    <p key={i}>
                      {nameOf(graph, g.leafId)} · {g.level} {grantSource(graph, g)} · {conditions(graph, g)}
                    </p>
                  ))}
                  <SitePolicy graph={graph} site={d.site} />
                </div>
              ))}
            </details>
          )}
          {!canInvite && !privateRoom && (
            <p>
              {snapshot.pauseMode === "off" ? "Control is required to invite someone." : "Sharing is paused."}
            </p>
          )}
          {target.targetKind === "card" && checksAddress(snapshot.siteReleases[target.targetId]) ? (
            <p className="share-note">
              {snapshot.waits?.address?.[target.targetId]?.text ?? "Kitshn is checking this Site’s address."}{" "}
              You can share access now.
            </p>
          ) : (
            <Address graph={graph} target={target} committed={committed !== null} />
          )}
        </>
      )}
    </div>
  );
  return {
    lookup,
    /** With the people and the shares that only a passkey showed. */
    graph,
    identity,
    canInvite,
    busy: busy || changes.busy || guests.busy,
    active,
    publicAccess,
    controls,
    start,
    back,
    edit: setEditor,
    invite: canInvite && !active && (
      <Button
        size="sm"
        className="share-invite"
        variant="primary"
        onClick={() => {
          setStatus("");
          setEditor("view");
        }}
      >
        Share
      </Button>
    ),
  };
}

export function WireInfo({
  identity,
  graph,
  lookup,
  wire,
  now,
}: {
  graph: Graph;
  lookup: Lookup;
  identity?: IdentitySharing | undefined;
  wire: Wire;
  now: number;
}) {
  const source = identity?.wires.get(wire.id);
  const recipients = lookup.grants.filter((g) => g.wireId === wire.id);
  const names = recipients.filter((g) => g.leafId !== wire.who).map((g) => nameOf(graph, g.leafId));
  return (
    <div className="share-note">
      <strong>
        {nameOf(graph, wire.who)} · {wire.level}
      </strong>
      {/* The next line says what it needs. */}
      <p>
        {conditions(
          graph,
          source?.requirements ? { ...wire, asks: null, needsPasskey: false, requirements: undefined } : wire,
        )}
      </p>
      {source && identity && (
        <p>
          {describeRequirements(
            source,
            identity.trust.defaultAgeMs,
            (id) => nameOf(graph, id),
            identity.methods,
          )}
        </p>
      )}
      {source?.needsPasskey && (
        <p>
          Content hosts use Access MFA for up to 24 hours. Kitshn operations use a 10-minute passkey session.
        </p>
      )}
      {names.length > 0 && <p>{names.join(", ")}</p>}
      {wire.endsAt !== null && wire.endsAt <= now ? (
        <strong>Expired</strong>
      ) : (
        !lookup.partial && !recipients.length && <strong>No eligible recipients</strong>
      )}
    </div>
  );
}
