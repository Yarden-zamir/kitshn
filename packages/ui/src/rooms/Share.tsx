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
  describedConditions,
  writtenConditions,
} from "@kitshn/core/client";
import { useEffect, useEffectEvent, useMemo, useState, useLayoutEffect, useRef } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { cardFace, cardLink } from "./face.ts";
import { checksAddress } from "./site-face.ts";
import { MatrixDiff, memberIcon } from "./MatrixDiff.tsx";
import { WireEditor, type NewShare } from "./WireEditor.tsx";
import { kernelCall } from "./apply.ts";
import { gateOptionsOf, kernelGate } from "./impact.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";
import {
  InvalidShare,
  approverTrouble,
  comparedWire,
  conditions,
  nameOf,
  reviewDiff,
  reviewAccess,
  titleOf,
  saveShares,
  savedShares,
  type PendingShare,
  type Intent,
  type Lookup,
  type Impact,
  type ReadAccess,
} from "./sharing.ts";
import { useGuestShare } from "./GuestShare.tsx";
import { listOf, ReadsAgain } from "./MapSharing.tsx";
import { useIdentityReview } from "./IdentityReview.tsx";
import { reasonFor } from "../ask/identity.ts";
import { matchesSource, ordinaryCall, type IdentitySharing } from "../ask/identity-sharing.ts";
import "./share.css";
import { ASK_HOLD_MS, useHold } from "../lib/reload.ts";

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

function publicGrant(review: Impact) {
  return (
    review.proposed &&
    review.targets.some(({ resulting }) =>
      resulting.grants.some((g) => g.wireId === review.proposed?.wireId && g.leafId === EVERYONE_MEMBER_ID),
    )
  );
}

function grantSource(graph: Graph, grant: Lookup["grants"][number]) {
  const source = titleOf(graph, grant.on);
  if (grant.leafId !== grant.who) return "through " + nameOf(graph, grant.who) + " on " + source;
  return (grant.inherited ? "inherited from " : "directly on ") + source;
}

function Review({ graph, review, target, now }: Props & { review: Impact }) {
  const { previous, proposed } = review;
  const recipient = proposed?.who ?? previous!.who;
  const gate = review.kind === "caller-proof" ? review.afterProof : review;
  const diff = reviewDiff(graph, review);
  const affected = new Set([recipient]);
  for (const { current, resulting } of review.targets) {
    for (const grant of current.grants)
      if (previous && grant.wireId === previous.id) affected.add(grant.leafId);
    for (const grant of resulting.grants)
      if (proposed && grant.wireId === proposed.wireId) affected.add(grant.leafId);
  }
  const isPublic = publicGrant(review);
  const trouble = proposed && approverTrouble(graph, proposed, now, !review.partial);
  return (
    <>
      <h3>{proposed ? (isPublic ? "Review public access" : "Review access") : "Remove this Wire?"}</h3>
      {previous && (
        <p>
          Before · {nameOf(graph, previous.who)} · {previous.level} · {conditions(graph, previous)}
        </p>
      )}
      {proposed && (
        <p>
          <strong>
            {nameOf(graph, recipient)} · {proposed.level}
          </strong>
          <br />
          {conditions(graph, proposed)}
        </p>
      )}
      {trouble && <p className="share-warning">{trouble}</p>}
      {review.partial && target.targetKind === "room" && (
        <p>Only visible descendants appear here. Ask an owner to check the full impact.</p>
      )}
      {isPublic && (
        <p className="share-warning">
          Anyone on the internet gets this access under the conditions shown.{" "}
          {proposed?.level === "view" && "This Wire adds no use or control permissions."}
        </p>
      )}
      {target.targetKind === "room" && target.targetId === KITSHN_ROOM_ID && (
        <p className="share-warning">This affects the entire installation, including Private.</p>
      )}
      {target.targetKind === "room" && (
        <p>
          {proposed
            ? "Current and future Cards inherit this Wire."
            : "This Wire stops applying to current and future Cards."}
        </p>
      )}
      <MatrixDiff graph={graph} diff={diff} now={now} partial={review.partial} />
      {review.targets.map(({ target: on, current, resulting }, index) => (
        <div key={on.targetKind + on.targetId}>
          {index > 0 && <strong>{titleOf(graph, on)}</strong>}
          {index > 0 &&
            proposed &&
            resulting.grants.some((g) => g.wireId === proposed.wireId && g.leafId === EVERYONE_MEMBER_ID) && (
              <p>Everyone gains {proposed?.level} under the conditions shown.</p>
            )}
          {current.grants
            .filter((g) => previous && g.wireId === previous.id && !graph.members.has(g.leafId))
            .map((g, i) => (
              <p key={"old" + i}>
                Previous access · {g.leafId} · {g.level}
              </p>
            ))}
          {resulting.grants.map((grant, i) => {
            if (proposed && grant.wireId === proposed.wireId)
              return graph.members.has(grant.leafId) ? null : (
                <p key={i}>
                  Proposed access · {grant.leafId} · {grant.level}
                </p>
              );
            if (!affected.has(grant.leafId) && grant.leafId !== EVERYONE_MEMBER_ID) return null;
            if (
              index > 0 &&
              grant.inherited &&
              review.targets[0]!.resulting.grants.some(
                (g) => g.wireId === grant.wireId && g.leafId === grant.leafId,
              )
            )
              return null;
            return (
              <p className="share-note" key={i}>
                {nameOf(graph, grant.leafId)} {previous ? "keeps" : "already has"} {grant.level}{" "}
                {grantSource(graph, grant)} · {conditions(graph, grant)}
              </p>
            );
          })}
          {current.site && current.site.public !== resulting.site?.public && (
            <p>Before · {current.site.public ? "Public Site" : "Restricted Site"}</p>
          )}
          <SitePolicy graph={graph} site={resulting.site} />
        </div>
      ))}
      {!proposed && (
        <p>
          Other Wires can still apply. Removing a Wire cannot recall downloaded files. Offline machines may
          enforce the change later.
        </p>
      )}
      {review.kind === "caller-proof" && <p>Your passkey is required.</p>}
      {gate.kind === "approval" && (
        <p>
          Approval by {nameOf(graph, gate.approverId)}
          {gate.approverNeedsPasskey ? " with a passkey" : ""}
          {gate.oneUse ? " for this proposal only" : ""}.
        </p>
      )}
    </>
  );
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
  const key = "kitshn.share." + JSON.stringify([snapshot.viewer, targetKey(target)]);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  /** This panel shows what a passkey opened. Closing it or a reload forgets that, and so does a read that opens nothing. */
  const [proved, setProved] = useState(false);
  const graph = useMemo(
    () => (lookup?.people ? withShown(props.graph, lookup) : props.graph),
    [props.graph, lookup],
  );
  const [requests, setRequests] = useState(() => savedShares(key));
  const [intent, setIntent] = useState<Intent | null>(null);
  const pending = requests.find((r) => r.requestId === intent?.requestId);
  const [review, setReview] = useState<Impact | null>(null);
  // This tab keeps a request that waits for its approval, so another view loses nothing.
  const kept = pending !== undefined && savedShares(key).some((r) => r.askId === pending.askId);
  useHold(review !== null || intent !== null, ASK_HOLD_MS);
  useHold((review !== null || intent !== null) && !kept);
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
  const [retry, setRetry] = useState(false);
  const [version, setVersion] = useState(0);
  const [committed, setCommitted] = useState<MemberId | null>(null);
  /** The text for the person who got access just now. */
  const [invitation, setInvitation] = useState<string | null>(null);
  const installation = target.targetKind === "room" && target.targetId === KITSHN_ROOM_ID;
  const privateRoom = target.targetKind === "room" && target.targetId === PRIVATE_ROOM_ID;
  const refresh = () => {
    setRetry(false);
    setError("");
    setReview(null);
    setLookup(null);
    setIntent(null);
    setEditor(null);
    setVersion((v) => v + 1);
  };
  const guests = useGuestShare({
    storageKey: key + ".guests",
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
        (!lookup.partial ||
          graph.members.get(next.who)?.kind === "leaf" ||
          (identity.manageTrust && typeof editor === "string" && !graph.members.has(next.who))) &&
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
    if (!read || error || (intent && review)) return;
    const load = async () => {
      if (intent) {
        const result = await reviewAccess(read, snapshot.viewer, target, intent);
        if (!active) return;
        if (pending && result.impactId !== pending.impactId)
          throw Error("Access changed since the request. Check the current Wires.");
        setReview(result);
      } else {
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
      }
    };
    void load().catch((e: unknown) => {
      // A new read follows by itself.
      if (e instanceof ReadsAgain || (e instanceof Error && e.name === "AbortError")) return;
      if (active) setError(e instanceof Error ? e.message : "Could not check access.");
    });
    return () => {
      active = false;
    };
  }, [
    read,
    snapshot.viewer,
    target.targetKind,
    target.targetId,
    version,
    proved,
    intent,
    error,
    review,
    pending?.impactId,
    intent ? null : snapshot.graph,
  ]);
  // A previously reviewed or resumed legacy call can outlive a conversion to explicit requirements.
  const legacySafe = (before: Wire | null) => {
    if (!identity) return true;
    if (identity.viewer !== snapshot.viewer) return false;
    if (!before) return true;
    const source = identity.wires.get(before.id);
    return matchesSource(before, source) && source?.requirements === undefined;
  };
  const start = (call: Call) => {
    if (call.name !== "wire.set" && call.name !== "wire.delete") return;
    const id = call.input.wireId;
    const before = id === null ? null : (lookup?.wires.find((w) => w.id === id) as Wire | undefined);
    if (
      before === undefined ||
      !legacySafe(before) ||
      (editor && typeof editor !== "string" && canonicalJson(editor) !== canonicalJson(before))
    ) {
      setError("This Wire changed. Check access again.");
      return;
    }
    setStatus("");
    setError("");
    setReview(null);
    if (identity?.extendedWrites) {
      const { input } = call;
      void changes.start({
        wires: [
          call.name === "wire.delete"
            ? { id: before!.id, delete: true }
            : {
                ...(target.targetKind === "card" ? cardTarget(target.targetId) : roomTarget(target.targetId)),
                id: before?.id ?? (crypto.randomUUID() as Wire["id"]),
                who: call.input.who as MemberId,
                level: call.input.level,
                ops: call.input.ops,
                endsAt: call.input.endsAt,
                requirements: normalizeWireRequirements(
                  before ? identity.wires.get(before.id)! : (input as unknown as Wire),
                ),
              },
        ],
      });
      return;
    }
    setIntent({ call, before, requestId: crypto.randomUUID() });
  };
  const remember = (item: PendingShare | null, id = pending?.askId) => {
    const next = requests.filter((r) => r.askId !== id && r.askId !== item?.askId);
    if (item) next.unshift(item);
    setRequests(next);
    saveShares(key, next);
    setRetry(false);
  };
  const cancel = async (id: AskId) => {
    setBusy(true);
    try {
      const result = await runCall({ name: "ask.cancel", input: { askId: id } });
      if (!result.ok && "error" in result && result.error.code === "invalid") {
        await check(id, true);
        return;
      }
      if (!result.ok && !("error" in result && result.error.code === "not-found")) {
        setStatus("Cancellation unconfirmed. Check the approval before continuing.");
        return;
      }
      remember(null, id);
      setStatus(result.ok ? "Request cancelled." : "Request no longer available.");
      refresh();
    } catch {
      setStatus("Cancellation unconfirmed. Check the approval before continuing.");
    } finally {
      setBusy(false);
    }
  };
  const check = async (id: AskId, cancelling = false) => {
    setBusy(true);
    try {
      const answer = await runCall({ name: "ask.read", input: { askId: id } });
      if (!answer.ok && "error" in answer && answer.error.code === "not-found") {
        setStatus("Approval unavailable. Check current access.");
        remember(null, id);
        refresh();
        return;
      }
      if (!answer.ok && "error" in answer) {
        setStatus(answer.error.message);
        return;
      }
      if (!answer.ok || !("next" in answer.data)) throw Error();
      setStatus(answer.data.next);
      const action = answer.data.nextAction;
      if (
        action?.kind === "stop" ||
        action?.kind === "done" ||
        action?.kind === "resubmit" ||
        (action?.kind === "verify" && action.reason !== "paused")
      ) {
        remember(null, id);
        refresh();
      } else if (action?.kind === "retryExact" && cancelling) {
        setStatus("The approval is still active. Check the request before continuing.");
        refresh();
      } else if (action?.kind === "retryExact" && pending && read) {
        setStatus("");
        if (
          pending.call.name === "wire.set" &&
          pending.call.input.endsAt !== null &&
          pending.call.input.endsAt <= Date.now()
        ) {
          remember(null);
          setError("The sharing deadline passed. Choose a future time.");
          return;
        }
        let fresh: Impact;
        try {
          fresh = await reviewAccess(read, snapshot.viewer, target, pending);
        } catch (error) {
          if (error instanceof ReadsAgain) return setStatus("Could not check approval. Try again.");
          if (error instanceof InvalidShare) remember(null, id);
          setError(error instanceof Error ? error.message : "Could not review the approved change.");
          return;
        }
        if (fresh.impactId !== pending.impactId) {
          remember(null, id);
          setError("Access changed since approval. Review the current Wires.");
          return;
        }
        setError("");
        setReview(fresh);
        setRetry(true);
      } else {
        setRetry(false);
        if (error && pending) {
          setError("");
          setReview(null);
        }
      }
    } catch {
      setStatus("Could not check approval. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const commit = async () => {
    if (!intent || !review || busy) return;
    if (!legacySafe(intent.before)) {
      setError("This Wire changed. Check access again.");
      return;
    }
    setBusy(true);
    try {
      const answer = await runCall(intent.call, {
        click: true,
        passkey: review.kind === "caller-proof",
        sharing: {
          requestId: intent.requestId,
          reviewedWire: { viewerId: snapshot.viewer, expectedWire: intent.before, impactId: review.impactId },
        },
      });
      if (!answer.ok && "askId" in answer) {
        remember({ ...intent, askId: answer.askId, impactId: review.impactId });
        setStatus(`${ASKED} Return here to finish sharing.`);
        return;
      }
      if (!answer.ok) {
        if (pending && (answer.error.code === "refused" || answer.error.code === "passkey")) {
          setRetry(false);
          setStatus(answer.error.message);
          return;
        }
        setError(answer.error.message);
        return;
      }
      remember(null);
      const given = intent.call.name === "wire.set" ? (intent.call.input.who as MemberId) : null;
      setCommitted(given);
      setStatus(given ? `Done. ${nameOf(graph, given)} has access.` : "Done. That share is gone.");
      refresh();
    } catch {
      setError("Change unconfirmed. Check Activity and current access before retrying.");
    } finally {
      setBusy(false);
    }
  };
  const proposal = review?.proposed;
  const publicChange = review && publicGrant(review);
  const gate = review?.kind === "caller-proof" ? review.afterProof : review;
  const duplicate =
    proposal &&
    (lookup?.wires ?? (review?.previous ? [review.previous] : [])).some(
      ({ id, ...w }) =>
        (proposal.wireId === null || id === proposal.wireId) &&
        canonicalJson({ ...w, wireId: proposal.wireId }) === canonicalJson(proposal),
    );
  const restrictedSet = proposal && review?.partial && graph.members.get(proposal.who)?.kind !== "leaf";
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
  const openAsk = pending?.askId ?? review?.pendingProposals?.[0];
  const canRevise = editor && intent && !review && !pending;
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
    if (pending || (error && !canRevise) || openAsk) refresh();
    else if (intent) {
      setError("");
      setIntent(null);
      setReview(null);
    } else setEditor(null);
  };
  const section = useRef<HTMLDivElement>(null);
  const step = guests.active
    ? "guest"
    : changes.active
      ? "identity"
      : error
        ? "error"
        : intent
          ? review
            ? "review"
            : "checking"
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
      {!changes.active && (review?.partial ?? lookup?.partial) && (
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
          {pending && (
            <Button disabled={busy} onClick={() => void cancel(pending.askId)}>
              Cancel request
            </Button>
          )}
          {pending && (
            <Button disabled={busy} onClick={() => void check(pending.askId)}>
              Check approval
            </Button>
          )}
          {canRevise && <Button onClick={back}>Back</Button>}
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
      ) : intent ? (
        review ? (
          <>
            <Review {...props} review={review} />
            {review.approvalId && (
              <div className="share-note">
                This removes only the selected Wire.{" "}
                <a href={"/ask/" + encodeURIComponent(review.approvalId)} target="_blank" rel="noreferrer">
                  Review the whole approval
                </a>
              </div>
            )}
            {openAsk && (
              <div className="share-line">
                <a target="_blank" rel="noreferrer" href={"/ask/" + encodeURIComponent(openAsk)}>
                  Open approval
                </a>
                {!pending && (
                  <p>This request is already waiting for approval. Finish it in the tab that started it.</p>
                )}
                <Button disabled={busy} onClick={() => void cancel(openAsk as AskId)}>
                  Cancel request
                </Button>
                {pending && !retry && (
                  <Button disabled={busy} onClick={() => void check(pending.askId)}>
                    Check approval
                  </Button>
                )}
              </div>
            )}
            {restrictedSet ? (
              <p>Ask an owner to review this group. Its members are hidden.</p>
            ) : duplicate ? (
              <p>This Wire already exists. No change needed.</p>
            ) : null}
            <div className="share-line">
              <Button disabled={busy} onClick={back}>
                {pending ? "View access" : "Back"}
              </Button>
              {!duplicate && !restrictedSet && (!openAsk || retry) && (
                <Button
                  variant={publicChange || !proposal ? "danger" : "primary"}
                  disabled={busy}
                  onClick={() => void commit()}
                >
                  {busy
                    ? "Updating…"
                    : retry
                      ? "Finish sharing"
                      : gate?.kind === "approval"
                        ? "Request approval"
                        : !proposal
                          ? "Remove Wire"
                          : publicChange
                            ? review.previous
                              ? "Update public access"
                              : "Make public"
                            : proposal.endsAt !== null
                              ? "Share until expiry"
                              : "Save access"}
                </Button>
              )}
            </div>
          </>
        ) : (
          <p role="status">Checking this change…</p>
        )
      ) : !lookup ? (
        <p role="status">Checking access…</p>
      ) : null}
      {lookup && editor && (
        <div hidden={!!intent || !!error || changes.active || guests.active}>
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
            sent={kept || guests.sent}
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
      {lookup && !intent && !error && !editor && !guests.active && (
        <>
          {guests.waiting}
          {requests.map((request) => (
            <div className="share-note" key={request.askId}>
              <p>
                {request.call.name === "wire.set"
                  ? (request.before ? "Edit access for " : "Share with ") +
                    nameOf(graph, request.call.input.who) +
                    " · " +
                    request.call.input.level
                  : "Remove access"}{" "}
                ·{" "}
                {request.call.name === "wire.set"
                  ? conditions(graph, { ...request.call.input, ...describedConditions(request.call.input) })
                  : nameOf(graph, request.before?.who ?? "")}
              </p>
              <div className="share-line">
                <Button
                  disabled={busy}
                  onClick={() => {
                    setStatus("");
                    setReview(null);
                    setIntent(request);
                  }}
                >
                  Resume approval
                </Button>
                <Button disabled={busy} onClick={() => void cancel(request.askId)}>
                  Cancel request
                </Button>
              </div>
            </div>
          ))}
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
