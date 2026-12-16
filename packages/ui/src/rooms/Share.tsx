import {
  canonicalJson,
  EVERYONE_MEMBER_ID,
  PRIVATE_ROOM_ID,
  targetKey,
  type Graph,
  type Target,
  type Wire,
  type MemberId,
  type Level,
  type AskId,
} from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "../primitives/Dialog.tsx";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { cardFace } from "./face.ts";
import { newWireCall } from "./apply.ts";
import { MatrixDiff, memberIcon } from "./MatrixDiff.tsx";
import { WireEditor } from "./WireEditor.tsx";
import { isConnectedApp } from "./model.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";
import {
  conditions,
  nameOf,
  reviewDiff,
  reviewAccess,
  titleOf,
  saveShare,
  savedShare,
  type PendingShare,
  type Intent,
  type Lookup,
  type Impact,
  type ReadAccess,
} from "./sharing.ts";
import "./share.css";

interface Props {
  graph: Graph;
  snapshot: RoomsSnapshot;
  target: Target;
  read: ReadAccess;
  runCall: ReturnType<typeof useRooms>["runCall"];
  now: number;
  onClose: () => void;
  onNewMember?: ((target: Target, level: Level) => void) | undefined;
  initial?: Intent | undefined;
}

function SitePolicy({ site, graph }: { site: Lookup["site"]; graph: Graph }) {
  if (!site) return null;
  const people = (ids: readonly string[]) => ids.map((id) => nameOf(graph, id)).join(", ") || "none";
  return (
    <div className="share-note">
      <strong>{site.public ? "Public Site" : "Restricted Site"}</strong>
      <p>
        Sign-in · {people(site.plainLogin)}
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
    return <p className="share-note">No web address. Members can still use this Card in kitshn.</p>;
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

function Review({ graph, review, target, now }: Props & { review: Impact }) {
  const { previous, proposed } = review;
  const recipient = proposed?.who ?? previous!.who;
  const gate = review.kind === "caller-proof" ? review.afterProof : review;
  const diff = reviewDiff(graph, review);
  const changed = review.targets[0]!;
  const remaining = changed.resulting.grants.filter(
    (g) =>
      g.wireId !== proposed?.wireId &&
      (g.leafId === recipient ||
        g.leafId === EVERYONE_MEMBER_ID ||
        changed.current.grants.some((old) => old.wireId === previous?.id && old.leafId === g.leafId)),
  );
  const isPublic = publicGrant(review);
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
      {review.partial && target.targetKind === "room" && (
        <p>Only visible descendants appear here. Ask an owner to check the full impact.</p>
      )}
      {isPublic && (
        <p className="share-warning">
          Anyone on the internet gets this access under the conditions shown.{" "}
          {proposed?.level === "view" && "This Wire adds no use or control permissions."}
        </p>
      )}
      {target.targetKind === "room" && (
        <p>
          {proposed
            ? "Current and future Cards inherit this Wire."
            : "This Wire stops applying to current and future Cards."}
        </p>
      )}
      <MatrixDiff graph={graph} diff={diff} now={now} partial={review.partial} />
      {remaining.map((grant, i) => (
        <p className="share-note" key={i}>
          {nameOf(graph, grant.leafId)} {previous ? "keeps" : "already has"} {grant.level} through{" "}
          {nameOf(graph, grant.who)} on {titleOf(graph, grant.on)} · {conditions(graph, grant)}
        </p>
      ))}
      {review.targets
        .filter((t) => review.targets.length > 1 || t.resulting.site)
        .map(({ target: on, resulting, current }) => (
          <div key={on.targetKind + on.targetId}>
            {review.targets.length > 1 && <strong>{titleOf(graph, on)}</strong>}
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

export function Share(props: Props) {
  const [source, setSource] = useState<Target>(props.target);
  const original = targetKey(props.target) === targetKey(source);
  return createPortal(
    <Sheet
      {...props}
      key={props.snapshot.viewer + ":" + targetKey(source)}
      target={source}
      initial={original ? props.initial : undefined}
      navigate={setSource}
      back={original ? null : () => setSource(props.target)}
    />,
    document.body,
  );
}

function Sheet(props: Props & { navigate: (target: Target) => void; back: (() => void) | null }) {
  const { graph, snapshot, target, read, runCall, now, onClose, onNewMember, initial } = props;
  const key = "kitshn.share." + JSON.stringify([snapshot.viewer, targetKey(target)]);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [pending, setPending] = useState<PendingShare | null>(() => (initial ? null : savedShare(key)));
  const [intent, setIntent] = useState<Intent | null>(initial ?? pending);
  const [review, setReview] = useState<Impact | null>(null);
  const [editor, setEditor] = useState<"invite" | "advanced" | Wire | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [version, setVersion] = useState(0);
  const [committed, setCommitted] = useState(false);
  const privateRoom = target.targetKind === "room" && target.targetId === PRIVATE_ROOM_ID;
  const refresh = () => {
    setError("");
    setReview(null);
    setLookup(null);
    setIntent(null);
    setEditor(null);
    setVersion((v) => v + 1);
  };
  useEffect(() => {
    let active = true;
    const load = async () => {
      if (intent) {
        const result = await reviewAccess(read, snapshot.viewer, target, intent);
        if (!active) return;
        if (pending && result.impactId !== pending.impactId)
          throw Error("Access changed since the request. Check the current Wires.");
        setReview(result);
      } else {
        const result = await read({
          _passive: true,
          ...(target.targetKind === "room" ? { roomId: target.targetId } : { cardId: target.targetId }),
        });
        if (!active) return;
        if (
          result.caller !== snapshot.viewer ||
          !(
            (result.kind === "card" && target.targetKind === "card" && result.cardId === target.targetId) ||
            (result.kind === "room" && target.targetKind === "room" && result.roomId === target.targetId)
          )
        )
          throw Error("Access unavailable. Reload the map.");
        setLookup(result);
      }
    };
    void load().catch((e: unknown) => {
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
    intent,
    pending?.impactId,
    intent ? null : snapshot.graph,
  ]);
  const start = (call: Call) => {
    if (call.name !== "wire.set" && call.name !== "wire.delete") return;
    const id = call.input.wireId;
    const before = id === null ? null : graph.wires.get(id);
    if (
      before === undefined ||
      (editor && typeof editor !== "string" && canonicalJson(editor) !== canonicalJson(before)) ||
      (before && !lookup?.wires.some((w) => canonicalJson(w) === canonicalJson(before)))
    ) {
      setError("This Wire changed. Check access again.");
      return;
    }
    setStatus("");
    setError("");
    setReview(null);
    setIntent({ call, before, requestId: crypto.randomUUID() });
  };
  const remember = (item: PendingShare | null) => {
    setPending(item);
    saveShare(key, item);
    setRetry(false);
  };
  const check = async (id: AskId) => {
    setBusy(true);
    try {
      const answer = await runCall({ name: "ask.read", input: { askId: id } });
      if (!answer.ok || !("next" in answer.data)) throw Error();
      setStatus(answer.data.next);
      const action = answer.data.nextAction;
      if (action?.kind === "stop" || (action?.kind === "verify" && action.reason !== "paused")) {
        remember(null);
        refresh();
      } else setRetry(action?.kind === "retryExact");
    } catch {
      setStatus("Could not check approval. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const commit = async () => {
    if (!intent || !review || busy) return;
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
        setStatus("Waiting for approval. Return here to finish sharing.");
        return;
      }
      if (!answer.ok) {
        setError(answer.error.message);
        return;
      }
      remember(null);
      setCommitted(intent.call.name === "wire.set");
      setStatus("Map updated. The destination has not confirmed the change.");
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
    [...graph.wires.values()].some(
      ({ id, ...w }) =>
        (proposal.wireId === null || id === proposal.wireId) &&
        canonicalJson({ ...w, wireId: proposal.wireId }) === canonicalJson(proposal),
    );
  const restrictedSet =
    proposal && review?.partial && graph.members.get(proposal.who as MemberId)?.kind !== "leaf";
  const canInvite = lookup?.canInvite && !privateRoom && snapshot.pauseMode === "off";
  const enrollment =
    lookup?.canEnroll && onNewMember
      ? (to: Target, level: Level) => {
          onClose();
          onNewMember(to, level);
        }
      : undefined;
  const openAsk = pending?.askId ?? review?.pendingProposals?.[0];
  return (
    <Dialog
      open
      busy={busy}
      className="share-sheet"
      heading={<>Share · {titleOf(graph, target)}</>}
      onClose={onClose}
      headerActions={
        <Button size="sm" icon aria-label="Close sharing" disabled={busy} onClick={onClose}>
          ×
        </Button>
      }
    >
      {props.back && !intent && (
        <Button size="sm" onClick={props.back}>
          ← Back to Card or Room
        </Button>
      )}
      {(review?.partial ?? lookup?.partial) && <p className="share-warning">Some access is hidden</p>}
      {status && (
        <p role="status" className="share-note">
          {status}
        </p>
      )}
      {error ? (
        <>
          <p role="alert" className="share-warning">
            {error}
          </p>
          <Button
            onClick={() => {
              remember(null);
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
                Removing this Wire leaves other grants from the same approval in place.{" "}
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
              <Button
                disabled={busy}
                onClick={() => {
                  setPending(null);
                  setRetry(false);
                  setStatus("");
                  refresh();
                }}
              >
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
                            ? "Make public"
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
      ) : lookup && editor ? (
        <>
          <WireEditor
            key={typeof editor === "string" ? editor : editor.id}
            graph={graph}
            target={target}
            wire={typeof editor === "string" ? null : editor}
            level="view"
            now={now}
            invite={editor === "invite"}
            canRemove={lookup.canRemove}
            review
            memberIcon={(id) => memberIcon(graph.members.get(id)!)}
            onSend={start}
            onClose={() => setEditor(null)}
            onNewMember={enrollment}
          />
          {editor === "invite" && (
            <p>
              New people need owner enrollment before they can sign in.{" "}
              {!enrollment && (
                <CopyButton
                  label="Copy enrollment request"
                  idle="Copy enrollment request"
                  text={
                    "Please enroll a new person in kitshn for " +
                    titleOf(graph, target) +
                    " and grant the access we agree on. I will send their sign-in email privately."
                  }
                />
              )}
            </p>
          )}
        </>
      ) : lookup ? (
        <>
          <h3>Who has access</h3>
          {lookup.grants.some(
            (g) => g.leafId === EVERYONE_MEMBER_ID && g.ops === null && g.asks === null,
          ) && (
            <p className="share-warning">Everyone has access, including visitors who have not signed in.</p>
          )}
          {privateRoom ? (
            <p>
              Private has no Room Wires. Moving a Card here removes its direct Wires. Top-level access still
              applies.
            </p>
          ) : (
            lookup.kind === "room" && <p>Current and future Cards inherit Room Wires.</p>
          )}
          <div className="share-list">
            {[...lookup.wires, ...lookup.inheritedWires].map((w) => {
              const members = lookup.grants
                .filter((g) => g.wireId === w.id && g.leafId !== w.who)
                .map((g) => nameOf(graph, g.leafId));
              const direct = lookup.wires.includes(w);
              const who = graph.members.get(w.who as MemberId);
              const original = graph.wires.get(w.id as Wire["id"]);
              const valid = original && canonicalJson(original) === canonicalJson(w);
              return (
                <div key={w.id} className="share-row">
                  <div className="share-line">
                    <strong>
                      {who && <Icon name={memberIcon(who)} />} {nameOf(graph, w.who)}
                    </strong>
                    <span className="tag plain">{w.level}</span>
                  </div>
                  {members.length > 0 && <p>{members.join(", ")}</p>}
                  {isConnectedApp(who) && (
                    <p>Connected app · Removing this Wire leaves its other Cards connected.</p>
                  )}
                  <p>
                    {direct ? "Direct Wire" : "Through " + titleOf(graph, w)} · {conditions(graph, w)}
                  </p>
                  {w.endsAt !== null && w.endsAt <= now ? (
                    <strong>Expired</strong>
                  ) : (
                    !lookup.partial &&
                    !lookup.grants.some((g) => g.wireId === w.id) && <strong>No eligible recipients</strong>
                  )}
                  {!direct && valid && (
                    <Button size="sm" onClick={() => props.navigate(original)}>
                      Open {titleOf(graph, w)}
                    </Button>
                  )}
                  {direct && valid && (canInvite || lookup.canRemove) && (
                    <div className="share-line">
                      {canInvite && !isConnectedApp(who) && (
                        <Button size="sm" onClick={() => setEditor(original)}>
                          Edit
                        </Button>
                      )}
                      {lookup.canRemove && (
                        <Button
                          size="sm"
                          onClick={() => start({ name: "wire.delete", input: { wireId: original.id } })}
                        >
                          Review removal
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {!lookup.wires.length && !lookup.inheritedWires.length && <p>No visible Wires</p>}
          </div>
          <SitePolicy graph={graph} site={lookup.site} />
          {lookup.kind === "room" && (
            <details>
              <summary>Visible Cards and Folders · {lookup.descendants.length}</summary>
              {lookup.descendants.map((d) => (
                <div className="share-row" key={d.target.targetKind + d.target.targetId}>
                  <strong>{titleOf(graph, d.target)}</strong>
                  {d.grants.map((g, i) => (
                    <p key={i}>
                      {nameOf(graph, g.leafId)} · {g.level} through {nameOf(graph, g.who)} on{" "}
                      {titleOf(graph, g.on)} · {conditions(graph, g)}
                    </p>
                  ))}
                  <SitePolicy graph={graph} site={d.site} />
                </div>
              ))}
            </details>
          )}
          {canInvite ? (
            <Button variant="primary" onClick={() => setEditor("invite")}>
              Invite someone
            </Button>
          ) : (
            !privateRoom && (
              <p>
                {snapshot.pauseMode === "off"
                  ? "Control is required to invite someone."
                  : "Sharing is paused."}
              </p>
            )
          )}
          <Address graph={graph} target={target} committed={committed} />
          {canInvite && (
            <details>
              <summary>Manage access</summary>
              <Button size="sm" onClick={() => setEditor("advanced")}>
                Add a scoped Wire
              </Button>
              <p>Everyone includes visitors who have not signed in.</p>
              {graph.members.has(EVERYONE_MEMBER_ID) ? (
                <Button size="sm" onClick={() => start(newWireCall(target, EVERYONE_MEMBER_ID, "view"))}>
                  Make public
                </Button>
              ) : (
                <p>Ask an owner to review public access.</p>
              )}
            </details>
          )}
        </>
      ) : (
        <p role="status">Checking access…</p>
      )}
    </Dialog>
  );
}
