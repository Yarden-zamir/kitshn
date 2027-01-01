// The one machine that also keeps the copies of kitshn: its line in "Copies" and the dialog that chooses it. The dialog
// says who can read the files there before an owner confirms.
import { useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Row } from "../views/Row.tsx";
import { CANNOT_KEEP, copyTime, machineProblem, type CopiesSource, type MachineToChoose } from "./copies.ts";
import { Loaded, messageOf, useLoad } from "./load.tsx";
import type { InstallationRead } from "./source.ts";

type Machine = InstallationRead["copies"]["machine"];

export function CopiesMachineRow({
  source,
  machine,
  onReload,
  now,
}: {
  readonly source: CopiesSource;
  readonly machine: Machine;
  readonly onReload: () => void;
  readonly now: number;
}) {
  const [choosing, setChoosing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const stop = async () => {
    setStopping(true);
    setSaid(null);
    try {
      await source.keepOn(null);
      const where = `${machine?.name ?? "the machine"}${machine?.folder ? ` in ${machine.folder}` : ""}`;
      setSaid(
        machine?.newest === null
          ? `Stopped. If there are copies on ${where} already, they stay.`
          : `Stopped. The copies stay on ${where}. Delete them there if nobody needs them.`,
      );
      onReload();
    } catch (error) {
      setSaid(messageOf(error));
    }
    setStopping(false);
  };
  const dialog = choosing && (
    <ChooseMachine
      source={source}
      present={machine}
      onClose={() => setChoosing(false)}
      onChosen={() => {
        setChoosing(false);
        setSaid(null);
        onReload();
      }}
    />
  );
  if (machine === null)
    return (
      <Row
        icon="machine"
        tone="stone"
        now={now}
        name="Also keep them on a machine"
        text="So you still have them when you cannot reach Cloudflare."
        action={
          <>
            <Button size="sm" onClick={() => setChoosing(true)}>
              Choose a machine
            </Button>
            {dialog}
          </>
        }
        status={said}
      />
    );
  const problem = machineProblem(machine);
  const newest =
    machine.newest === null ? null : `The newest one there: ${copyTime(machine.newest, now, true)}.`;
  return (
    <Row
      icon="machine"
      tone={problem !== null ? "warning" : machine.online && newest !== null ? "green" : "stone"}
      now={now}
      name={machine.name === null ? "The machine is gone" : `On ${machine.name}`}
      text={
        problem !== null
          ? `${problem} ${newest ?? "No copy is there yet."}`
          : machine.online
            ? (newest ?? "It fetches the copies now.")
            : `It is offline. ${newest ?? "It fetches the copies when it is back."}`
      }
      action={
        <span className="copies-machine-buttons">
          <Button size="sm" disabled={stopping} onClick={() => setChoosing(true)}>
            Change
          </Button>
          <Button size="sm" disabled={stopping} onClick={() => void stop()}>
            {stopping ? "Stopping…" : "Stop"}
          </Button>
          {dialog}
        </span>
      }
      status={said}
    />
  );
}

/** `Ana, Bob and the group Crew`. */
const namesOf = (readers: MachineToChoose["readers"]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(
    readers.map(({ name, kind }) =>
      kind === "group" ? `the group ${name}` : kind === "machine" ? `the machine ${name}` : name,
    ),
  );

function Readers({ machine: { name, readers } }: { readonly machine: MachineToChoose }): ReactNode {
  const now = readers.filter(({ asks }) => !asks);
  const later = readers.filter(({ asks }) => asks);
  return (
    <div className="copies-readers" role="status">
      <p>
        <strong>{name} keeps the last 14 copies, and one of each of the last 14 days.</strong> Everybody who can run commands on {name} can read
        them{now.length > 0 && `: ${namesOf(now)}`}.
        {later.length > 0 && ` After an approval also ${namesOf(later)}.`} So can each program that runs there
        under the account of kitshn, such as an agent, and whoever controls or deploys one.
      </p>
      <p>They see names, addresses, access and settings. The secrets stay locked without the recovery key.</p>
    </div>
  );
}

function ChooseMachine({
  source,
  present,
  onClose,
  onChosen,
}: {
  readonly source: CopiesSource;
  readonly present: Machine;
  readonly onClose: () => void;
  readonly onChosen: () => void;
}) {
  const { state, reload } = useLoad(source.machines);
  const [picked, setPicked] = useState<string | null>(present?.cardId ?? null);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const machine =
    state.status === "ready"
      ? state.data.find(({ cardId, cannot }) => cardId === picked && cannot === null)
      : undefined;
  const choose = async (cardId: string) => {
    setSending(true);
    setFailed(null);
    try {
      await source.keepOn(cardId);
      onChosen();
    } catch (error) {
      setFailed(messageOf(error));
      setSending(false);
    }
  };
  return (
    <Dialog
      open
      busy={sending}
      onClose={onClose}
      className="copies-dialog"
      heading="Keep the copies on a machine"
      footer={
        <>
          {failed !== null && (
            <p className="copies-failed" role="alert">
              {failed}
            </p>
          )}
          <Button disabled={sending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={machine === undefined || sending}
            onClick={() => machine && void choose(machine.cardId)}
          >
            {sending ? "Saving…" : machine ? `Keep them on ${machine.name}` : "Choose a machine"}
          </Button>
        </>
      }
    >
      <Loaded state={state} what="the machines" onRetry={reload}>
        {(machines) =>
          machines.length === 0 ? (
            <p>kitshn has no machine yet. Add one under Machines first.</p>
          ) : (
            <div className="copies-choose">
              <ul className="copies-machines" aria-label="Machines">
                {machines.map(({ cardId, name, cannot }) => (
                  <li key={cardId}>
                    <Button
                      pressed={cannot === null && cardId === picked}
                      disabled={cannot !== null || sending}
                      onClick={() => setPicked(cardId)}
                    >
                      {name}
                    </Button>
                    {cannot !== null && <span className="muted">{CANNOT_KEEP[cannot]}</span>}
                  </li>
                ))}
              </ul>
              {machine && <Readers machine={machine} />}
              {machine && present?.name != null && present.cardId !== machine.cardId && (
                <p>The copies on {present.name} stay there. It gets no new ones.</p>
              )}
            </div>
          )
        }
      </Loaded>
    </Dialog>
  );
}
