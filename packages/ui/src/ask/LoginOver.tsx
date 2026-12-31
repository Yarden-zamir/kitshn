import { ALSO_ENDS, signInOver, STUCK } from "../lib/sign-in-over.ts";
import { Button } from "../primitives/Button.tsx";
import type { IdentityState } from "./use-identity.ts";

/** What a view says in place of requests or shares once the login of the page is over (`loginOver`). */
export const loginOverText = (state: IdentityState["state"]) =>
  state === "other-account"
    ? "This browser has another account now. Sign in again."
    : state === "signed-out"
      ? "Signed out of requests."
      : "Your login ended. Sign in again.";

export const LoginOver = ({
  connection,
}: {
  readonly connection: Pick<IdentityState, "state" | "signIn">;
}) => {
  const over = signInOver();
  return (
    <div className="request-account">
      <p role={connection.state === "signed-out" ? "status" : "alert"}>
        {over === "stuck" ? STUCK : loginOverText(connection.state)}
      </p>
      {over === "leave" && <p>{ALSO_ENDS}</p>}
      {over !== "stuck" && (
        <Button variant="primary" onClick={() => void connection.signIn()}>
          Sign in
        </Button>
      )}
    </div>
  );
};
