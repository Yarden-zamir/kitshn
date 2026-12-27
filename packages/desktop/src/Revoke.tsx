import { SignOut } from "../../ui/src/ask/SignOut.tsx";
import { plain, RequestText } from "../../ui/src/ask/RequestText.tsx";
import type { Kind, Question } from "./inbox.ts";

/** Asks before it signs a login out or stops trusting a device. Without `question` an older kitshn does not say more. */
export function Revoke({
  kind,
  name,
  bound,
  question,
  again,
  act,
  onKeep,
}: {
  readonly kind: Kind;
  readonly name: string;
  /** The device that this login verifies with. */
  readonly bound: boolean;
  readonly question: Question | undefined;
  /** The question changed after the person confirmed another one. */
  readonly again: boolean;
  readonly act: () => Promise<void>;
  readonly onKeep: () => void;
}) {
  const logins = question?.logins ?? [];
  const nobody = question !== undefined && logins.length === 0 && !bound;
  const [first, ...rest] = logins;
  /** The question names the first login, and the list names the others. */
  const names = kind === "sessions" || !bound;
  return (
    <SignOut
      label={"Revoke " + plain(name)}
      question={
        <>
          {kind === "sessions" ? (
            <>
              Sign out <RequestText value={name} />?
            </>
          ) : question === undefined ? (
            "Stop trusting this device?"
          ) : bound ? (
            "Stop trusting this device? You are signed in with it, so you are signed out here."
          ) : first === undefined ? (
            "Stop trusting this device? This signs nobody out. If you lost the device, also select Revoke on its login under Other sessions."
          ) : (
            <>
              Stop trusting this device, and sign out <RequestText value={first} />?
            </>
          )}
        </>
      }
      note={again ? "This changed since you read it. Read it again, then confirm." : undefined}
      running={false}
      ports={question?.ports ?? []}
      apps={question?.apps}
      sites={question?.sites === true}
      shared={question?.shared === true}
      also={names ? rest : logins}
      nothing={question === undefined || nobody}
      confirm={kind === "sessions" ? "Sign it out" : "Remove it"}
      act={act}
      onKeep={onKeep}
    />
  );
}
