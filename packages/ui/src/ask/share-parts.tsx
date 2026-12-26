// What an Ask to share with people shows: each whole address, who typed it, and what may be wrong with it.
import { addressNoteText } from "@kitshn/core/client";
import { Address, AddressCheck } from "../primitives/Address.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { DecisionParts } from "./ApprovalCard.tsx";
import { changesOf } from "./consequences.ts";
import { targetName, type AskView, type SharePerson } from "./model.ts";

function Person({ person, caller }: { readonly person: SharePerson; readonly caller: string }) {
  const { address, name, state } = person;
  return (
    <span className="share-person">
      {address === null ? <strong>{name}</strong> : <Address address={address} />}
      <small>
        {(state === "new-guest" || state === "guest") && (
          <Tag tone="violet">{state === "new-guest" ? "New guest" : "Guest"}</Tag>
        )}
        {state === "new-guest" || state === "unknown"
          ? `Typed by ${caller}`
          : address === null
            ? "Already in kitshn"
            : name !== address && name}
      </small>
    </span>
  );
}

/** null when the Ask shares with nobody, or when the viewer may not see who is on the map. */
export function shareParts(ask: AskView): Pick<DecisionParts, "title" | "musts" | "changes"> | null {
  const people = ask.share?.people;
  if (!people?.length) return null;
  const labelOf = (person: SharePerson) => person.address ?? person.name ?? "";
  // A name can equal an address, or another name. Each person is a line of their own, which Approve waits for.
  const byLine = new Map(people.map((person, index) => [JSON.stringify([index, person]), person]));
  const checks = new Map(
    people.flatMap(({ address, notes }) =>
      address === null
        ? []
        : notes.map((note) => [addressNoteText(address, note), { address, note }] as const),
    ),
  );
  const [first] = people;
  const whom =
    people.length > 1
      ? `${people.length} people`
      : first!.state === "new-guest"
        ? "a new guest"
        : (first!.name ?? labelOf(first!));
  return {
    title: `Share ${targetName(ask)} with ${whom}`,
    musts: [
      {
        title: "Who gets access",
        icon: "person",
        tone: "plain",
        lines: [...byLine.keys()],
        render: (line) => <Person person={byLine.get(line)!} caller={ask.caller.name} />,
      },
      {
        title: "Check the address",
        icon: "warn",
        tone: "warning",
        lines: [...checks.keys()],
        render: (line) => <AddressCheck {...checks.get(line)!} />,
      },
    ],
    // The headline names the conditions too. The block above says the warnings.
    changes: changesOf({ ...ask.decision, headline: null }).filter(
      (line) => ![...checks.keys()].some((note) => line === `Check the address: ${note}`),
    ),
  };
}
