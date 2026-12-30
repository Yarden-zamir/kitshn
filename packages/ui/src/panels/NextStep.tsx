// What has to happen before a refused call can work (`needs` of the refusal), with the one button for it. It reads only
// `needs`, so it works for every operation.
import type { NextStep } from "@kitshn/core/client";
import { useState } from "react";
import { useAskedRead } from "../lib/asked-read.ts";
import type { PluginOpName } from "../lib/op.ts";
import { callPluginOp, needsOf, pluginData } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { messageOf } from "./load.tsx";
import "./next-step.css";

export function NextStepNote({
  needs,
  onDone,
}: {
  readonly needs: NextStep;
  /** The step is done, so the refused call can work now. */
  readonly onDone?: () => void;
}) {
  const { asked, ask } = useAskedRead("Press Go on once somebody approved.");
  const [done, setDone] = useState(false);
  /** Why the step itself did not work. It can need one too, such as something at Cloudflare. */
  const [problem, setProblem] = useState<{ readonly text: string; readonly needs: NextStep | null }>();
  if (problem?.needs) return <NextStepNote needs={problem.needs} {...(onDone && { onDone })} />;
  if (done)
    return (
      <p className="next-step" role="status">
        Done. You can go on now.
      </p>
    );
  const { what, where, next, call } = needs;
  if (!call)
    return (
      <div className="next-step" role="status">
        <p>{what}</p>
        <p>
          <a href={where} target="_blank" rel="noreferrer">
            Open {new URL(where).hostname} ↗
          </a>
        </p>
        <p className="muted">{next}</p>
      </div>
    );
  const waits = asked.at === "waits";
  const send = () => {
    setProblem(undefined);
    ask(
      async (options) => pluginData(await callPluginOp(call.op as PluginOpName, call.input, null, options)),
      () => {
        setDone(true);
        onDone?.();
      },
      (error) => setProblem({ text: messageOf(error), needs: needsOf(error) }),
    );
  };
  return (
    <div className="next-step" role="status">
      <p>{what}</p>
      <p className="muted">
        {waits ? asked.text : "If you may not fix this yourself, kitshn asks somebody who may."}
      </p>
      <div className="next-step-buttons">
        {(!waits || asked.byHand) && (
          <Button size="sm" variant="primary" disabled={asked.at === "asking"} onClick={send}>
            {waits ? "Go on" : asked.at === "asking" ? "Sending…" : "Fix this"}
          </Button>
        )}
        {waits && (
          <a className="btn sm" href={asked.link} target="_blank" rel="noreferrer">
            See the request ↗
          </a>
        )}
      </div>
      {problem && <p role="alert">{problem.text}</p>}
    </div>
  );
}
