// The settings of a repository on its card: which branches and tags deploy, and who may start previews and builds. Each
// shows the value that holds, also when nobody set it, and has an editor that leaves the other one as it is.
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
import { useId, useState, type ReactNode } from "react";
import { messageOf } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import type { CardCapabilitiesProps } from "./CardCapabilities.tsx";
import { gateOf } from "./impact.ts";
import type { RepoSettings } from "./source.ts";

const OP = "github.link_repo";
const STARTERS = "Who may start previews and builds";
const TRUST_OPTIONS = [
  { value: "same-repo", label: "Everybody who can push" },
  { value: "strict", label: "Only the owner" },
] as const;
type Trust = (typeof TRUST_OPTIONS)[number]["value"];
/** The names that `github.link_repo` takes. The name of a bot ends in `[bot]`, so it takes none. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** The GitHub names in a text field, or what is wrong with them. */
function loginsOf(text: string): readonly string[] | string {
  const names = new Map(
    text
      .split(/[\s,]+/)
      .map((name) => name.replace(/^@/, ""))
      .filter((name) => name !== "")
      .map((name) => [name.toLowerCase(), name]),
  );
  const wrong = [...names.values()].find((name) => !LOGIN.test(name));
  if (wrong?.toLowerCase().endsWith("[bot]")) return `${wrong} is a bot. Only people can stand here.`;
  if (wrong !== undefined) return `${wrong} is no GitHub name.`;
  return names.size > 100 ? "At most 100 names fit." : [...names.values()];
}

const andList = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** What is in the editor of the people. */
interface People {
  readonly trust: Trust;
  readonly also: string;
  readonly never: string;
}

export function DeployRefs({ card, graph, viewer, now, setup }: CardCapabilitiesProps) {
  const config = capabilityConfig(card, "repo") ?? {};
  // The Worker sends the setting that counts for the repository (`showsRepos`).
  const refs = deployRefs(config);
  const names = (key: string) => {
    const logins = config[key];
    return Array.isArray(logins) ? logins.map(String) : [];
  };
  const trust: Trust = config["previewTrust"] === "strict" ? "strict" : "same-repo";
  const also = names("trustedActors");
  const blocked = names("blockedActors");
  const worker = isJsonObject(config["worker"]) ? config["worker"] : {};
  const { ref: workerRef, environment } = worker;
  const repo = typeof config["repo"] === "string" ? config["repo"] : "";
  const repoId = typeof config["repoId"] === "string" ? config["repoId"] : null;
  const [text, setText] = useState<string | null>(null);
  const [people, setPeople] = useState<People | null>(null);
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
  const mayChange = repo !== "" && gate.kind !== "deny";
  const close = () => {
    setText(null);
    setPeople(null);
  };
  const link = async (next?: RepoSettings) => {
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
    await link({ trustedRefs: next });
  };
  const savePeople = async ({ trust: previewTrust, also: more, never }: People) => {
    const trustedActors = loginsOf(more);
    if (typeof trustedActors === "string") return setError(trustedActors);
    const blockedActors = loginsOf(never);
    if (typeof blockedActors === "string") return setError(blockedActors);
    await link({ previewTrust, trustedActors, blockedActors });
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
          {mayChange && (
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
        {mayChange && (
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
      <div className="capability-head">
        <span className="muted">{STARTERS}</span>
        <span className="capability-sum">
          {trust === "strict"
            ? `Only ${andList(["the owner", ...also])}`
            : also.length === 0
              ? "Everybody who can push"
              : `Everybody who can push, and ${andList(also)}`}
          {blocked.length > 0 && `. Never ${andList(blocked)}`}
        </span>
        <span className="grow" />
        {mayChange && (
          <Button
            size="sm"
            aria-label={`Change ${STARTERS.toLowerCase()}`}
            onClick={() => {
              setError("");
              setPeople({ trust, also: also.join("\n"), never: blocked.join("\n") });
            }}
          >
            Change
          </Button>
        )}
      </div>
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
      <SettingDialog
        open={text !== null}
        heading={DEPLOY_REFS}
        busy={busy}
        error={error}
        onClose={close}
        onSave={() => void save()}
      >
        <p>
          Only workflows on these deploy the apps of <strong>{repo}</strong>. Everyone who can push to them
          decides what runs. Pull requests can still make previews. The setting belongs to the repository, so
          each card that is linked to it changes too.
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
      </SettingDialog>
      <SettingDialog
        open={people !== null}
        heading={STARTERS}
        busy={busy}
        error={error}
        onClose={close}
        onSave={() => people && void savePeople(people)}
      >
        {people && (
          <>
            <p>
              This counts for the pull requests of <strong>{repo}</strong>: for their previews, and for the
              builds of their commits on your machines. The setting belongs to the repository, so each card
              that is linked to it changes too.
            </p>
            <Segmented
              label={STARTERS}
              options={TRUST_OPTIONS}
              value={people.trust}
              onChange={(value) => setPeople({ ...people, trust: value })}
            />
            {people.trust === "strict" && (
              <p role="status">
                Then nobody else can start one, such as Dependabot or other people who can push: their
                previews wait until somebody allows them, their builds do not start, and the checks that
                GitHub runs itself do not change.
              </p>
            )}
            <label className="label" htmlFor={`${id}-also`}>
              {people.trust === "strict" ? "And these people" : "Also these people"}
            </label>
            <textarea
              id={`${id}-also`}
              className="field mono"
              rows={3}
              spellCheck={false}
              autoCapitalize="none"
              value={people.also}
              aria-describedby={`${id}-also-help`}
              onChange={(event) => setPeople({ ...people, also: event.target.value })}
            />
            <p id={`${id}-also-help`} className="muted">
              One GitHub name on each line. If an organization owns the repository, add your own name too.
            </p>
            <label className="label" htmlFor={`${id}-never`}>
              Never these people
            </label>
            <textarea
              id={`${id}-never`}
              className="field mono"
              rows={2}
              spellCheck={false}
              autoCapitalize="none"
              value={people.never}
              onChange={(event) => setPeople({ ...people, never: event.target.value })}
            />
          </>
        )}
      </SettingDialog>
    </>
  );
}

/** The editor of one setting: Save sends it, and what the Worker refuses shows in it. */
function SettingDialog(props: {
  readonly open: boolean;
  readonly heading: string;
  readonly busy: boolean;
  readonly error: string;
  readonly onClose: () => void;
  readonly onSave: () => void;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      heading={props.heading}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" form={id} variant="primary" disabled={props.busy}>
            {props.busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <form
        id={id}
        className="deploy-refs"
        onSubmit={(event) => {
          event.preventDefault();
          props.onSave();
        }}
      >
        {props.children}
        {props.error !== "" && (
          <p role="alert" className="field-error">
            {props.error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
