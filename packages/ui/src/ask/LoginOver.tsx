import { Button } from "../primitives/Button.tsx";
import type { IdentityState } from "./use-identity.ts";

/** What a view says in place of requests or shares once the login of the page is over (`loginOver`). */
export const loginOverText = (state: IdentityState["state"]) =>
  state === "other-account"
    ? "This browser has another account now. Sign in again."
    : "Your login ended. Sign in again.";

export const LoginOver = ({
  connection,
}: {
  readonly connection: Pick<IdentityState, "state" | "signIn">;
}) => (
  <div className="request-account">
    <p role="alert">{loginOverText(connection.state)}</p>
    <Button variant="primary" onClick={() => void connection.signIn()}>
      Sign in
    </Button>
  </div>
);
