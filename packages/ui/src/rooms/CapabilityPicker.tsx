import {
  KITSHN_ROOM_ID,
  WORKLOAD_DRIVERS,
  capabilityKeys,
  capabilitySetProblem,
  cardTarget,
  defaultPlaceOf,
  machinePlace,
  previewOf,
  roomTarget,
  siteFile,
  workloadDriver,
  workloadPlaceProblem,
  type WorkloadDriver,
} from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { messageOf, useLoad } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { AddAction } from "./AddAction.tsx";
import type { CardCapabilitiesProps } from "./CardCapabilities.tsx";
import { cardFace, lookName } from "./face.ts";
import { cardOpGate, gateOf, type Gate } from "./impact.ts";

export type Setup = "data" | "automation" | "secret" | "value" | "proxy" | "plugins" | "machine" | "machines";
type Group = "Run" | "Connect" | "Automate" | "Store" | "Integrate";
const drivers: Record<WorkloadDriver, [Group, IconName, string, string]> = {
  site: ["Run", "globe", "Website", "Host files or build an Active Site."],
  compose: ["Run", "stack", "Compose app", "Run a stack of containers."],
  service: ["Run", "machine", "Service", "Run a background process."],
  "cf-worker": ["Run", "cloud", "Cloudflare Worker", "Run a Worker at the edge."],
  "local-port": ["Connect", "plug", "Local port", "Point to a service on this machine."],
  port: ["Connect", "game", "Shared port", "Share a TCP or UDP port."],
};

export function CapabilityPicker({
  card,
  graph,
  viewer,
  now,
  store,
  setup,
  onClose,
}: CardCapabilitiesProps & { onClose: () => void }) {
  const { source, admin, open, reload } = setup;
  const [step, select] = useState<"action" | "schedule" | "repo" | "values_meta" | WorkloadDriver | null>(
    null,
  );
  const [repo, setRepo] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const plugins = useLoad(() => (admin ? source.panels.plugins() : Promise.resolve(null)));
  const held = capabilityKeys(card);
  const gate = (op: string) => cardOpGate(graph, viewer, card, "control", op, now);
  const edit = gate("card.set_capability");
  const github = gateOf(
    graph,
    viewer,
    [
      { ...cardTarget(card.id), level: "control", op: "github.link_repo" },
      { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: "github.link_repo" },
    ],
    now,
  );
  const title = cardFace(card).title;
  const active = workloadDriver(card) === "site" && siteFile(card) === null;
  const siteReason = active ? null : "Needs a multi-file website";
  const launch = (target: Setup) => {
    onClose();
    open(target);
  };
  const choices: {
    group: Group;
    icon: IconName;
    label: string;
    hint: string;
    run: () => void;
    reason: string | null;
    gate?: Gate | undefined;
  }[] = [];
  const offer = (
    group: Group,
    icon: IconName,
    label: string,
    hint: string,
    run: () => void,
    access?: Gate,
    reason?: string | null,
  ) => {
    choices.push({
      group,
      icon,
      label,
      hint,
      run,
      gate: access,
      reason: reason ?? (access?.kind === "deny" ? "Needs control" : null),
    });
  };
  const problem = (driver: WorkloadDriver) => {
    if (held.includes("workload"))
      return workloadDriver(card) === driver ? "Already on this card" : "One workload per card";
    if (held.includes("proxy") && machinePlace(card)) return "Machine route used by the API proxy";
    const place = card.placeId ?? defaultPlaceOf({ workload: { driver } });
    if (capabilitySetProblem([...held, "workload"], place)) return "Requires an app card";
    if (workloadPlaceProblem(driver, place))
      return driver === "cf-worker" ? "Requires the edge" : "Requires a machine";
    return null;
  };
  for (const driver of WORKLOAD_DRIVERS)
    offer(...drivers[driver], () => select(driver), edit, problem(driver));
  offer(
    "Connect",
    "branch",
    "GitHub repository",
    "Match deployments by repository ID.",
    () => select("repo"),
    github,
    held.includes("repo")
      ? "Already linked"
      : github.kind === "deny"
        ? "Needs card and top Room control"
        : null,
  );
  offer(
    "Connect",
    "plug",
    "API proxy",
    "Call an HTTPS API with an optional stored key.",
    () => launch("proxy"),
    gate("proxy.configure"),
    held.includes("place") || machinePlace(card)
      ? "Use a separate card to keep the machine route"
      : !held.includes("proxy") && card.links.some((l) => l.relation === "uses")
        ? "Already uses a linked store"
        : null,
  );
  const actionGate = gate("actions.configure");
  offer(
    "Automate",
    "bolt",
    "Action",
    machinePlace(card) ? "Run a command or call an API." : "Call an API from this card.",
    () => select("action"),
    actionGate,
  );
  offer(
    "Automate",
    "clock",
    "Schedule",
    "Run a new action on a UTC schedule.",
    () => select("schedule"),
    actionGate,
    previewOf(card) ? "Unavailable on previews" : null,
  );
  offer(
    "Automate",
    "bell",
    "Webhook",
    "Set up incoming requests and event hooks.",
    () => launch("automation"),
    gate("site.configure"),
    siteReason,
  );
  offer("Store", "lock", "Secret", "Add an encrypted key.", () => launch("secret"), gate("secrets.set"));
  offer(
    "Store",
    "key",
    "Value",
    "Add a plain configuration value.",
    () => launch("value"),
    gate("values.set"),
  );
  offer(
    "Store",
    "database",
    "Database",
    "Manage site collections and queries.",
    () => launch("data"),
    gate("site.configure"),
    siteReason,
  );
  offer(
    "Store",
    "eye",
    "Vault preview policy",
    "Control which keys reach previews.",
    () => select("values_meta"),
    edit,
    held.includes("values_meta") ? "Already on this card" : null,
  );
  const installed =
    plugins.state.status === "ready"
      ? (plugins.state.data?.machines.flatMap((m) =>
          m.plugins.filter((p) => p.scope === "external").map((p) => ({ name: p.name, machine: m.name })),
        ) ?? [])
      : [];
  const t3 = installed.filter((p) => p.name === "t3");
  offer(
    "Integrate",
    "bot",
    "T3 Code",
    t3.length
      ? "Registered on " + t3.map((p) => p.machine).join(", ")
      : "Open Machines and check T3 registration on a joined computer.",
    () => launch("machines"),
    undefined,
    !admin ? "Ask the machine owner" : null,
  );
  offer(
    "Integrate",
    "plug",
    "Installed plugins",
    "Inspect machine integrations and supported operations.",
    () => launch("plugins"),
    undefined,
    !admin ? "Owner access required" : null,
  );
  offer(
    "Integrate",
    "machine",
    "Add machine",
    "Join a computer as a separate card.",
    () => launch("machine"),
    undefined,
    !admin ? "Owner access required" : null,
  );
  if (step === "action" || step === "schedule")
    return (
      <AddAction
        card={card}
        graph={graph}
        stores={source.stores}
        scheduled={step === "schedule"}
        onClose={onClose}
        onSaved={() => {
          onClose();
          void reload();
        }}
      />
    );
  const repository = step === "repo";
  const vault = step === "values_meta";
  const action = repository
    ? "Link repository"
    : vault
      ? "Add preview policy"
      : step
        ? "Add " + drivers[step][2]
        : "";
  const blocked =
    step === null
      ? false
      : repository
        ? github.kind === "deny" || held.includes("repo")
        : edit.kind === "deny" || (vault ? held.includes("values_meta") : problem(step) !== null);
  const save = async () => {
    if (!step || busy || blocked) return;
    setBusy(true);
    setError("");
    try {
      if (repository) {
        await source.linkRepo(card.id, repo.trim());
        void reload();
      } else {
        const result = await store.run("card.set_capability", {
          cardId: card.id,
          capability: vault ? "values_meta" : "workload",
          config: vault ? {} : { driver: step },
        });
        if (!result.ok) throw new Error(resultNotice(result) ?? "Could not add this capability.");
      }
      onClose();
    } catch (cause) {
      setError(messageOf(cause));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      className="cap-picker"
      heading={step ? action : "Add capability"}
      onClose={onClose}
      headerActions={
        <Button size="sm" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="cap-context">
        <Icon name="card" />
        <strong className="clip">{title}</strong>
      </div>
      {step === null ? (
        <div className="cap-catalog">
          {(["Run", "Connect", "Automate", "Store", "Integrate"] as const).map((group) => (
            <section key={group} aria-label={group}>
              <h3 className="label">{group}</h3>
              <div className="cap-grid">
                {choices
                  .filter((c) => c.group === group)
                  .map((c) => (
                    <button
                      type="button"
                      key={c.label}
                      className="cap-option"
                      disabled={!!c.reason}
                      onClick={c.run}
                    >
                      <span className="cap-symbol">
                        <Icon name={c.icon} />
                      </span>
                      <span>
                        <strong>{c.label}</strong>
                        <small>{c.reason ?? c.hint}</small>
                        {c.reason === null &&
                          c.gate &&
                          (c.gate.kind === "ask" || c.gate.kind === "passkey") && (
                            <Tag tone="warning">{c.gate.kind === "ask" ? "Approval" : "Passkey"}</Tag>
                          )}
                      </span>
                    </button>
                  ))}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <form
          className="cap-confirm"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {repository ? (
            <>
              <Field
                label="GitHub repository"
                placeholder="owner/repository"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                required
                pattern="[^/ ]+/[^/ ]+"
              />
              <p>
                Kitshn will verify this repository with GitHub and use its ID for deployment identity. Linking
                requires control of this card and the top Room.
              </p>
            </>
          ) : vault ? (
            <p>Add controls for preview access to keys. The existing keys stay on this card.</p>
          ) : (
            <p>
              Set the workload to {lookName(step)}. Deploy the app separately to start it. Removing the
              workload cannot be undone.
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {blocked && <p role="alert">This card changed. Go back and check the available choices.</p>}
          <div className="card-panel-row">
            <Button
              disabled={busy}
              onClick={() => {
                select(null);
                setError("");
              }}
            >
              Back
            </Button>
            <Button type="submit" variant="primary" disabled={busy || blocked}>
              {action}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
