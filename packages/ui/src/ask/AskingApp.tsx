// A connected app that asks: what stands under its name, and how to end it after a no.
import type { AskingApp, MemberId } from "@kitshn/core/client";
import { useState } from "react";
import { jsonBody, postOp } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { messageOf } from "./app-parts.tsx";
import "./asking-app.css";

/** `App on assistant.example.com · connected by Dana`. The host can wrap, and is never cut. */
export function AppOrigin({ app: { host, by, you } }: { readonly app: AskingApp }) {
  const whose = you ? "this computer" : by === null ? "a computer" : `the computer of ${by}`;
  return (
    <small className="asking-app">
      App on {host === null ? whose : <bdi className="mono">{host}</bdi>} · connected by{" "}
      {you ? "you" : (by ?? "somebody here")}
    </small>
  );
}

export async function disconnectApp(memberId: MemberId): Promise<void> {
  const result = await postOp("oauth.disconnect", jsonBody({ memberId }), {});
  if (!result.ok) throw new Error("error" in result ? result.error.message : "It is not disconnected yet.");
}

/** For whoever just said no to an app that they do not know. */
export function EndApp(props: {
  readonly memberId: MemberId;
  readonly name: string;
  readonly end?: (memberId: MemberId) => Promise<void>;
}) {
  const { memberId, name, end = disconnectApp } = props;
  const [at, setAt] = useState<"offer" | "sure" | "busy" | "done">("offer");
  const [problem, setProblem] = useState<string | null>(null);
  const run = async () => {
    setAt("busy");
    setProblem(null);
    try {
      await end(memberId);
      setAt("done");
    } catch (error) {
      setProblem(messageOf(error));
      setAt("sure");
    }
  };
  if (at === "done")
    return (
      <p className="decision-note" role="status">
        {name} is disconnected.
      </p>
    );
  return (
    <div className="end-app">
      {at === "offer" ? (
        <p className="decision-note">
          Do not know this app?{" "}
          <button type="button" className="ask-entity-link" onClick={() => setAt("sure")}>
            Disconnect it
          </button>
        </p>
      ) : (
        <>
          <p className="decision-note">
            {name} stops now, and its own access goes. Shares that were approved for others stay.
          </p>
          <Button size="sm" variant="danger" disabled={at === "busy"} onClick={() => void run()}>
            Yes, disconnect
          </Button>
          <Button size="sm" disabled={at === "busy"} onClick={() => setAt("offer")}>
            Cancel
          </Button>
        </>
      )}
      {problem !== null && (
        <p className="decision-note" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
