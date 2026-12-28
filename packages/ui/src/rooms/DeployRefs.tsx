// "Branches and tags that deploy" of a repository card: the value that holds, also when nobody set it, and its editor.
import {
  DEPLOY_REFS,
  KITSHN_ROOM_ID,
  capabilityConfig,
  cardTarget,
  deployRefs,
  refName,
  refNames,
  refsOf,
  roomTarget,
} from "@kitshn/core/client";
import { useId, useState } from "react";
import { messageOf } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import type { CardCapabilitiesProps } from "./CardCapabilities.tsx";
import { gateOf } from "./impact.ts";

const OP = "github.link_repo";

export function DeployRefs({ card, graph, viewer, now, setup }: CardCapabilitiesProps) {
  const config = capabilityConfig(card, "repo") ?? {};
  const refs = deployRefs(config);
  const repo = typeof config["repo"] === "string" ? config["repo"] : "";
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useId();
  const gate = gateOf(
    graph,
    viewer,
    [
      { ...cardTarget(card.id), level: "control", op: OP },
      { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: OP },
    ],
    now,
  );
  const close = () => setText(null);
  const save = async () => {
    const next = refsOf(text ?? "");
    if (typeof next === "string") return setError(next);
    setBusy(true);
    setError("");
    try {
      await setup.source.linkRepo(card.id, repo, next);
      void setup.reload();
      close();
    } catch (cause) {
      setError(messageOf(cause));
    }
    setBusy(false);
  };
  return (
    <>
      <div className="capability-head">
        <span className="muted">{DEPLOY_REFS}</span>
        <span className="mono capability-sum">{refNames(refs)}</span>
        <span className="grow" />
        {repo !== "" && gate.kind !== "deny" && (
          <Button
            size="sm"
            aria-label={`Change ${DEPLOY_REFS.toLowerCase()}`}
            onClick={() => {
              setError("");
              setText(refs.map(refName).join("\n"));
            }}
          >
            Change
          </Button>
        )}
      </div>
      <Dialog
        open={text !== null}
        onClose={close}
        heading={DEPLOY_REFS}
        footer={
          <>
            <Button onClick={close}>Cancel</Button>
            <Button type="submit" form={id} variant="primary" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </>
        }
      >
        <form
          id={id}
          className="deploy-refs"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <p>
            Only workflows on these deploy the apps of <strong>{repo}</strong>. Everyone who can push to them
            decides what runs. Pull requests can still make previews.
          </p>
          <label className="label" htmlFor={`${id}-refs`}>
            One name on each line
          </label>
          <textarea
            id={`${id}-refs`}
            className="field mono"
            rows={4}
            spellCheck={false}
            value={text ?? ""}
            aria-invalid={error === "" ? undefined : true}
            aria-describedby={`${id}-help`}
            onChange={(event) => setText(event.target.value)}
          />
          <p id={`${id}-help`} className="muted">
            <code>release/*</code> stands for each branch that starts with <code>release/</code>, and{" "}
            <code>tag v*</code> for each tag that starts with <code>v</code>.
          </p>
          {error !== "" && (
            <p role="alert" className="field-error">
              {error}
            </p>
          )}
        </form>
      </Dialog>
    </>
  );
}
