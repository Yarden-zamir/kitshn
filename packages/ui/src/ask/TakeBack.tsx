import { useState } from "react";
import type { AskId, RequestView } from "@kitshn/core/client";
import { jsonBody, postOp } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { messageOf } from "./app-parts.tsx";

export async function takeBack(askId: string): Promise<void> {
  const result = await postOp("ask.cancel", jsonBody({ askId: askId as AskId }), {});
  if (!result.ok) throw new Error("error" in result ? result.error.message : "It is not taken back yet.");
}

/** Whether whoever asked can still end it. What ran already stays as it is. */
export const endsByCaller = ({ state, ran, code, expiresAt }: RequestView, now: number) =>
  state === "pending"
    ? now < expiresAt
    : code === "open" || (state === "ready" && code === undefined && (ran === undefined || ran === "waits"));

/** For whoever asked. It asks once more only when an approval would be lost. */
export function TakeBack(props: { readonly approved: boolean; readonly act: () => Promise<void> }) {
  const [at, setAt] = useState<"offer" | "sure" | "busy">("offer");
  const [problem, setProblem] = useState<string | null>(null);
  const run = async () => {
    setAt("busy");
    setProblem(null);
    try {
      await props.act();
    } catch (error) {
      setProblem(messageOf(error));
    }
    setAt("offer");
  };
  if (at === "sure")
    return (
      <span role="group" aria-label="Take it back" className="take-back">
        <span>The approvals so far end with it.</span>
        <Button variant="danger" onClick={() => void run()}>
          Yes, take it back
        </Button>
        <Button onClick={() => setAt("offer")}>Keep it</Button>
      </span>
    );
  return (
    <>
      <Button disabled={at === "busy"} onClick={() => (props.approved ? setAt("sure") : void run())}>
        Take back
      </Button>
      {problem && <span role="alert">{problem}</span>}
    </>
  );
}
