// The Member editor: makes or edits a leaf (person, token, repo, machine) or a set through `member.set`. A set
// cannot take a Member that already holds it (a cycle), and every save passes the local K-105 check first. A token
// leaf goes through `device.revoke`, so kitshn also deletes the Access service token that a device invite made.
import {
  VERIFIERS,
  type Graph,
  type Member,
  type MemberId,
  type OpInput,
  type Verifier,
} from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import { localRefusal } from "./apply.ts";
import type { DevicesSource } from "./devices.ts";
import type { RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";

/** The kinds a Member can take here. Only the built-in `everyone` Member has the `everyone` verifier. */
type EditableVerifier = Exclude<Verifier, "everyone">;
type Kind = EditableVerifier | "set";

const KIND_LABEL: Record<Kind, string> = {
  person: "Person",
  token: "Token",
  repo: "Repo",
  place: "Machine",
  set: "Set",
};
const KIND_OPTIONS = [
  ...VERIFIERS.filter((verifier): verifier is EditableVerifier => verifier !== "everyone"),
  "set" as const,
].map((value) => ({ value, label: KIND_LABEL[value] }));

function kindOf(member: Member | null): Kind {
  if (member === null) return "person";
  if (member.kind === "set") return "set";
  if (member.verifier === "everyone") throw new Error("The built-in everyone Member has no editor");
  return member.verifier;
}

/** What the verifier proves, as the label of `externalId`. */
const EXTERNAL_LABEL: Record<EditableVerifier, string> = {
  person: "Email",
  token: "Service token client id",
  repo: "Repository (owner/name)",
  place: "Machine id",
};

/** The id rule of the OpRegistry (`Id` in packages/core/src/ops.ts), for `serviceTokenId`. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_NAME = 80;
const MAX_EXTERNAL = 320;

/** Whether set `from` holds `target`, directly or through other sets. */
export function holds(graph: Graph, from: MemberId, target: MemberId, seen = new Set<MemberId>()): boolean {
  const member = graph.members.get(from);
  if (member?.kind !== "set" || seen.has(from)) return false;
  seen.add(from);
  return member.memberIds.some((id) => id === target || holds(graph, id, target, seen));
}

export interface MemberEditorProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  /** null: a new Member. */
  readonly member: Member | null;
  readonly runCall: ReturnType<typeof useRooms>["runCall"];
  readonly devices: DevicesSource;
  /** Shows a map notice that stays after the editor closes. */
  readonly onNotice: (text: string) => void;
  readonly onClose: () => void;
}

export function MemberEditor({
  graph,
  snapshot,
  member,
  runCall,
  devices,
  onNotice,
  onClose,
}: MemberEditorProps) {
  const [kind, setKind] = useState<Kind>(() => kindOf(member));
  const [name, setName] = useState(member?.name ?? "");
  const [externalId, setExternalId] = useState(member?.kind === "leaf" ? member.externalId : "");
  const [serviceTokenId, setServiceTokenId] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<MemberId>>(
    new Set(member?.kind === "set" ? member.memberIds : []),
  );
  const [alert, setAlert] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  /**
   * A token leaf: `Revoke…` opens a confirm row with its own buttons, so a double-click never confirms. Undo cannot
   * bring the Access token back.
   */
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const token = member?.kind === "leaf" && member.verifier === "token" ? member : null;

  const others = [...graph.members.values()]
    .filter((each) => each.id !== member?.id)
    .sort((a, b) => a.name.localeCompare(b.name));
  /** A Member that holds the edited set would close a cycle. */
  const cycles = (id: MemberId) => member !== null && holds(graph, id, member.id);

  const nameError = name.trim().length > MAX_NAME ? `At most ${MAX_NAME} characters.` : null;
  const externalError =
    externalId.trim().length > MAX_EXTERNAL ? `At most ${MAX_EXTERNAL} characters.` : null;
  const tokenIdError =
    serviceTokenId.trim() === "" || ID.test(serviceTokenId.trim())
      ? null
      : "Letters, digits, - and _ only, at most 64.";
  const ready =
    name.trim() !== "" &&
    nameError === null &&
    (kind === "set" || (externalId.trim() !== "" && externalError === null && tokenIdError === null));

  const input = (): OpInput<"member.set"> => {
    const common = { memberId: member?.id ?? null, name: name.trim() };
    if (kind === "set") return { ...common, kind: "set", memberIds: [...picked] };
    const tokenId = serviceTokenId.trim();
    return {
      ...common,
      kind: "leaf",
      verifier: kind,
      externalId: externalId.trim(),
      ...(kind === "token" && tokenId !== "" ? { serviceTokenId: tokenId } : {}),
    };
  };

  const save = async () => {
    const call = { name: "member.set", input: input() } as const;
    const refusal = localRefusal(snapshot, call, Date.now());
    if (refusal !== null) {
      setAlert(refusal);
      return;
    }
    setSending(true);
    try {
      const notice = resultNotice(await runCall(call));
      if (notice === null) onClose();
      else setAlert(notice);
    } catch (error) {
      setAlert(String(error));
    }
    setSending(false);
  };

  const sendRevoke = async () => {
    if (token === null) return;
    setSending(true);
    try {
      const { serviceTokenDeleted } = await devices.revoke(token.id);
      // false: a token that no invite made, or Cloudflare kept the token. Access then still lets it in.
      if (!serviceTokenDeleted)
        onNotice(
          `${token.name} is gone from kitshn, but its Access service token stays. Delete it in Cloudflare Zero Trust (Service Auth) unless something else uses it.`,
        );
      onClose();
      return;
    } catch (error) {
      setAlert(error instanceof Error ? error.message : String(error));
    }
    setConfirmRevoke(false);
    setSending(false);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      heading={member === null ? "New Member" : `Edit ${member.name}`}
      footer={
        <>
          {token !== null && !confirmRevoke && (
            <Button
              variant="danger"
              className="member-revoke"
              disabled={sending}
              onClick={() => setConfirmRevoke(true)}
            >
              Revoke…
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!ready || sending} onClick={() => void save()}>
            {member === null ? "Add Member" : "Save"}
          </Button>
        </>
      }
    >
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !sending) void save();
        }}
      >
        <span className="label">Kind</span>
        {/* An edit keeps the kind: a new identity is a new Member. */}
        <Segmented
          label="Kind"
          options={KIND_OPTIONS}
          value={kind}
          onChange={setKind}
          disabled={member !== null}
        />
        <Field
          label="Name"
          value={name}
          maxLength={MAX_NAME}
          error={nameError}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        {kind === "set" ? (
          <fieldset className="member-picks">
            <legend className="label">Members of this set</legend>
            {others.map((each) => (
              <Checkbox
                key={each.id}
                label={cycles(each.id) ? `${each.name} · holds this set` : each.name}
                checked={picked.has(each.id)}
                disabled={cycles(each.id)}
                onChange={(event) => {
                  const next = new Set(picked);
                  if (event.target.checked) next.add(each.id);
                  else next.delete(each.id);
                  setPicked(next);
                }}
              />
            ))}
          </fieldset>
        ) : (
          <>
            <Field
              label={EXTERNAL_LABEL[kind]}
              value={externalId}
              maxLength={MAX_EXTERNAL}
              error={externalError}
              spellCheck={false}
              onChange={(event) => setExternalId(event.target.value)}
            />
            {kind === "token" && (
              <Field
                label={
                  member === null
                    ? "Access service token id (optional)"
                    : "Access service token id (empty keeps it)"
                }
                value={serviceTokenId}
                error={tokenIdError}
                spellCheck={false}
                onChange={(event) => setServiceTokenId(event.target.value)}
              />
            )}
          </>
        )}
        {token !== null && confirmRevoke && (
          <div className="member-revoke-note" role="alert">
            <p>
              Revoke removes {token.name}, its Wires and its places in sets. kitshn also deletes its Access
              service token when a device invite made it. Undo brings the Member back, but not that token.
            </p>
            <div className="member-revoke-row">
              <Button size="sm" variant="danger" disabled={sending} onClick={() => void sendRevoke()}>
                Revoke for good
              </Button>
              <Button size="sm" disabled={sending} onClick={() => setConfirmRevoke(false)}>
                Keep
              </Button>
            </div>
          </div>
        )}
        {alert !== null && (
          <p className="matrix-alert" role="alert">
            {alert}
          </p>
        )}
      </form>
    </Dialog>
  );
}
