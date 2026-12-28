// "Branches and tags that deploy" of a repository card: the value that holds, also when nobody set it, and its editor.
import {
  DEPLOY_REFS,
  KITSHN_ROOM_ID,
  capabilityConfig,
  cardTarget,
  deployRefs,
  isJsonObject,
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
  // The Worker sends the setting that counts for the repository (`showsRepos`).
  const refs = deployRefs(config);
  const names = (key: string) => {
    const logins = config[key];
    return Array.isArray(logins) ? logins.join(", ") : "";
  };
  const also = names("trustedActors");
  const blocked = names("blockedActors");
  const worker = isJsonObject(config["worker"]) ? config["worker"] : {};
  const { ref: workerRef, environment } = worker;
  const repo = typeof config["repo"] === "string" ? config["repo"] : "";
  const repoId = typeof config["repoId"] === "string" ? config["repoId"] : null;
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
  const link = async (next?: readonly string[]) => {
    setBusy(true);
    setError("");
    try {
      await setup.source.linkRepo(card.id, repo, next, repoId ?? undefined);
      void setup.reload();
      close();
    } catch (cause) {
      setError(messageOf(cause));
    }
    setBusy(false);
  };
  const save = async () => {
    const next = refsOf(text ?? "");
    if (typeof next === "string") return setError(next);
    await link(next);
  };
  // kitshn knows a repository by its number, so without one no setting of the card counts.
  if (repoId === null)
    return (
      <>
        <div className="capability-head">
          <span className="capability-sum">
            This link is from before kitshn kept the number of the repository.
          </span>
          <span className="grow" />
          {repo !== "" && gate.kind !== "deny" && (
            <Button size="sm" disabled={busy} onClick={() => void link()}>
              Link it again
            </Button>
          )}
        </div>
        {error !== "" && (
          <p role="alert" className="field-error">
            {error}
          </p>
        )}
      </>
    );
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
      {config["previewTrust"] !== undefined && (
        <div className="capability-head">
          <span className="muted">Previews without a question for</span>
          <span className="capability-sum">
            {config["previewTrust"] === "strict" ? "the owner" : "everyone who can push"}
            {also !== "" && `, ${also}`}
            {blocked !== "" && `, but not ${blocked}`}
          </span>
        </div>
      )}
      {config["differ"] === true && (
        <p className="capability-sum" role="status">
          Cards of this repository differ. Until somebody saves the setting once, only what all of them allow
          counts, as it is here.
        </p>
      )}
      {typeof workerRef === "string" && typeof environment === "string" && (
        <p className="muted capability-sum">
          {`Set on the Worker (DEPLOY_REPOSITORIES): ${refName(workerRef)}, environment ${environment}`}
        </p>
      )}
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
            decides what runs. Pull requests can still make previews. The setting belongs to the repository,
            so each card that is linked to it changes too.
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
