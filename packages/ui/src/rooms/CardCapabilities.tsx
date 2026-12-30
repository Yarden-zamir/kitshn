// The capabilities of a card in its panel (docs/v3/architecture.md section 6.2): one row per capability with a summary
// of its config, Remove where `card.remove_capability` may remove it, `+ Add capability` with the capabilities that the
// panel can add (`card.set_capability`) under `CAPABILITY_RULES`, the place a workload runs on (`card.set_place`) and the
// settings of a machine (`place.set_ingress`, `place.set_mesh`, `place.set_local_network`, `place.set_build_cache`). The bigger editors of a capability
// (Actions, Active Site, proxy, values) stay in their own sections of the panel.
import {
  BUILT_IN_CAPABILITIES,
  PLACE_EDGE_ID,
  capabilityConfig,
  cardView,
  capabilityKeys,
  capabilitySetProblem,
  externalPluginOf,
  hasCapability,
  isJsonObject,
  isMachineCard,
  opWritesCapability,
  placeIngress,
  ownWorkloadIngress,
  workloadIngress,
  buildCacheOf,
  localNetworkOf,
  placeMesh,
  placementProblem,
  siteFile,
  rulesOf,
  workloadDriver,
  workloadPlaceProblem,
  type CapabilityKey,
  type OpInput,
  type Card,
  type CardId,
  type Graph,
  type JsonObject,
  type JsonValue,
  type MemberId,
  type PlaceIngress,
  type PlaceLive,
  type LocalNetworkMode,
  type PlaceMeshMode,
} from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { BuildCacheSetting } from "./BuildCacheSetting.tsx";
import { DeployRefs } from "./DeployRefs.tsx";
import { CapabilityPicker, type Setup } from "./CapabilityPicker.tsx";
import { NOT_HERE } from "./placement.ts";
import type { RoomsSource } from "./source.ts";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { MenuButton } from "../viewers/MenuButton.tsx";
import { cardOpGate } from "./impact.ts";
import { cardFace, lookName, placeLabel } from "./face.ts";
import type { RoomsStore } from "./store.ts";
import "./capabilities.css";
import { plural } from "../lib/format.ts";

/** The words of each built-in capability. An external one reads as its plugin name. */
const CAPABILITY_NAMES: Readonly<Record<(typeof BUILT_IN_CAPABILITIES)[number], string>> = {
  workload: "Workload",
  place: "Place",
  proxy: "API proxy",
  repo: "Repository",
  zone: "DNS zone",
  // The keys of a card live in its Secrets & values section; this capability is only the preview policy of a vault.
  values_meta: "Vault preview policy",
  actions: "Actions",
  data: "Active Site data",
  hooks: "Hooks",
  expose: "Exposure",
  screen: "Screen",
  view: "View of kitshn",
};

export const capabilityName = (key: CapabilityKey): string =>
  externalPluginOf(key) ?? CAPABILITY_NAMES[key as keyof typeof CAPABILITY_NAMES];

const INGRESS_OPTIONS = [
  { value: "tunnel", label: "Tunnel" },
  { value: "lan", label: "LAN" },
] as const satisfies readonly { value: PlaceIngress; label: string }[];

const MESH_OPTIONS = [
  { value: "loopback", label: "Loopback" },
  { value: "off", label: "Off" },
] as const satisfies readonly { value: PlaceMeshMode; label: string }[];

const LOCAL_NETWORK_OPTIONS = [
  { value: "direct", label: "Direct" },
  { value: "off", label: "Off" },
] as const satisfies readonly { value: LocalNetworkMode; label: string }[];

/** The honest words of the OS user check of a loopback mesh. */
export const UID_CHECK_LABEL = {
  enforced: "Blocks other OS users",
  unsupported: "Other OS users not checked",
  off: "OS user check off",
} as const;

/**
 * What the machine reports about its loopback mesh, beside what the card asks for. The daemon decides: a local
 * `KITSHN_MESH_PORT=off` keeps it off whatever the card says, so the map never shows the desired state as the real one.
 */
export function meshStatus(
  desired: PlaceMeshMode,
  live: PlaceLive | undefined,
): { readonly effective: PlaceMeshMode | null; readonly uid: string | null; readonly note: string } {
  if (live?.mesh === undefined)
    return {
      effective: null,
      uid: null,
      note: "Not connected to this tab yet: the effective state shows once its daemon reports.",
    };
  const uid = live.mesh === "off" || live.uidCheck === undefined ? null : UID_CHECK_LABEL[live.uidCheck];
  if (desired === "loopback" && live.mesh === "off")
    return {
      effective: "off",
      uid,
      note: "Off on the machine: its local KITSHN_MESH_PORT=off overrides this setting.",
    };
  if (desired === "off" && live.mesh === "loopback")
    return { effective: "loopback", uid, note: "Still on: the daemon turns it off with its next lease." };
  return {
    effective: live.mesh,
    uid,
    note:
      live.mesh === "off"
        ? "No local process reaches peers through the mesh."
        : "Local processes reach the peers of this machine on 127.0.0.1.",
  };
}

/** One line about the config of a capability, or null when it says nothing beyond its name. */
function summaryOf(card: Card, key: CapabilityKey): string | null {
  const config = capabilityConfig(card, key) ?? {};
  switch (key) {
    case "workload": {
      const driver = workloadDriver(card);
      return driver === null ? null : lookName(driver);
    }
    case "place":
      return card.id === PLACE_EDGE_ID
        ? "Cloudflare edge · always online"
        : `Machine · ${placeIngress(card) === "lan" ? "LAN only" : "Cloudflare Tunnel"}`;
    // The proxy section of the panel shows its upstream and key.
    case "proxy":
      return null;
    case "repo":
      return typeof config["repo"] === "string" ? config["repo"] : null;
    case "values_meta": {
      if (config["allowInPreviews"] === false) return "Previews get no keys";
      const blocked = blockedPreviewKeys(config);
      return blocked > 0 ? `${plural(blocked, "key")} blocked in previews` : "Previews get the keys";
    }
    case "actions":
      return plural(Object.keys(config).length, "Action");
    case "data":
      return plural(Object.keys(config).length, "part");
    case "view":
      return cardView(card)?.name ?? null;
    default:
      return typeof config["type"] === "string" ? config["type"] : null;
  }
}

const scalar = (value: JsonValue): string | null =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : null;

/**
 * The plain fields of the config of an external capability, which describes itself: kitshn knows no schema of a
 * plugin in the browser, so it lists what the plugin stored. Nested objects show as their key count.
 */
function ExternalFields({ config }: { readonly config: JsonObject }) {
  const entries = Object.entries(config).filter(([key]) => key !== "type");
  if (entries.length === 0) return null;
  return (
    <dl className="capability-fields">
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt className="mono">{key}</dt>
          <dd className="mono">
            {scalar(value) ??
              (Array.isArray(value)
                ? plural(value.length, "item")
                : plural(Object.keys(isJsonObject(value) ? value : {}).length, "field"))}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The places a workload may move to (`card.set_place`): the edge and every machine that runs its driver. */
function moveTargets(card: Card, graph: Graph): Card[] {
  const driver = workloadDriver(card);
  if (driver === null) return [];
  // An Active Site keeps its data where it runs: the Worker refuses to move it either way until its data is out.
  if (hasCapability(card, "data") || hasCapability(card, "proxy")) return [];
  return [...graph.cards.values()].filter(
    (place) =>
      (place.id === PLACE_EDGE_ID || isMachineCard(place)) &&
      place.id !== card.placeId &&
      !(ownWorkloadIngress(card) === "lan" && place.id === PLACE_EDGE_ID) &&
      workloadPlaceProblem(driver, place.id) === null,
  );
}

export interface CardCapabilitiesProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly store: RoomsStore;
  readonly setup: {
    source: RoomsSource;
    owner: boolean;
    open: (target: Setup) => void;
    reload: () => Promise<unknown>;
  };
}

/** Count of per-key overrides in `values_meta` that block pull request previews. */
function blockedPreviewKeys(config: JsonObject): number {
  const keys = config["keys"];
  if (!isJsonObject(keys)) return 0;
  return Object.values(keys).filter((entry) => isJsonObject(entry) && entry["allowInPreviews"] === false)
    .length;
}

/** Why a removal asks first, or null when it runs at once. */
function removeWarning(card: Card, key: CapabilityKey): string | null {
  if (key === "values_meta") {
    const meta = capabilityConfig(card, key);
    return meta !== null && (meta["allowInPreviews"] === false || blockedPreviewKeys(meta) > 0)
      ? "Trusted pull request previews read the keys of this card again. The keys themselves stay on the card."
      : null;
  }
  return rulesOf(key).undoable ? null : "Undo cannot restore this capability.";
}

export function CardCapabilities(props: CardCapabilitiesProps) {
  const { card, graph, viewer, now, store } = props;
  const [removing, setRemoving] = useState<{ readonly key: CapabilityKey; readonly warning: string } | null>(
    null,
  );
  const [moving, setMoving] = useState<Card | null>(null);
  const keys = capabilityKeys(card);
  const allowed = (op: string) => cardOpGate(graph, viewer, card, "control", op, now).kind !== "deny";
  const canAdd =
    props.setup.owner ||
    [
      "card.set_capability",
      "actions.configure",
      "github.link_repo",
      "proxy.configure",
      "site.configure",
      "secrets.set",
      "values.set",
    ].some(allowed);
  const canRemove = allowed("card.remove_capability");
  // Only for a `removable` one, so the operation knows its name.
  const remove = (key: CapabilityKey) =>
    void store.run("card.remove_capability", {
      cardId: card.id,
      capability: key as OpInput<"card.remove_capability">["capability"],
    });
  const removable = (key: CapabilityKey) =>
    canRemove &&
    !(key === "workload" && ownWorkloadIngress(card) === "lan") &&
    opWritesCapability(key, "card.remove_capability") &&
    capabilitySetProblem(
      keys.filter((each) => each !== key),
      card.placeId,
    ) === null;
  const [adding, setAdding] = useState(false);
  const machine = isMachineCard(card);
  const snapshot = store.snapshot ?? null;
  const release = snapshot?.siteReleases?.[card.id];
  const placement = snapshot?.placements?.[card.id] ?? {
    lastDeploy: null,
    deployed:
      !!release?.active || siteFile(card) !== null || card.capabilities.workload?.config["deploy"] != null,
    busy: !!release && release.state !== "confirmed",
  };
  const placeName = (id: string | null) => {
    const label = placeLabel(graph, id);
    if (label === null) return "Unassigned";
    // The name of a machine stays as somebody wrote it.
    return graph.cards.has(id as CardId) ? label : label[0]!.toUpperCase() + label.slice(1);
  };
  const moves = allowed("card.set_place")
    ? moveTargets(card, graph).filter((place) => !placementProblem(placement, place.id))
    : [];
  const repair = moves.length > 0 && placement.deployed;
  const reason = hasCapability(card, "data")
    ? "Back up and remove the Active Site data before changing place."
    : repair
      ? "Restore the last deployment’s place after checking that the release is still there."
      : placementProblem(placement, null);
  const mesh = machine ? meshStatus(placeMesh(card), snapshot?.liveMachines?.[card.id]) : null;
  return (
    <section className="card-capabilities" aria-label="Capabilities">
      <span className="label">Capabilities · {keys.length}</span>
      {keys.length === 0 ? (
        <p className="muted capability-empty">A plain card: notes, Wires and its own secrets and values.</p>
      ) : (
        <ul className="capability-list">
          {keys.map((key) => {
            const summary = summaryOf(card, key);
            const external = externalPluginOf(key) !== null;
            return (
              <li key={key} className="capability-row" aria-label={`${capabilityName(key)} capability`}>
                <div className="capability-head">
                  <Tag tone={external ? "violet" : "plain"}>{capabilityName(key)}</Tag>
                  {summary !== null && summary !== "" && (
                    <span className="muted capability-sum">{summary}</span>
                  )}
                  <span className="grow" />
                  {key === "workload" && moves.length > 0 && (
                    <MenuButton
                      label={repair ? "Restore deployment place" : `Change place for ${cardFace(card).title}`}
                      items={moves.map((place) => ({
                        id: place.id,
                        label: cardFace(place).title,
                        onSelect: () => setMoving(place),
                      }))}
                    >
                      {repair ? "Restore place" : "Change place"}
                    </MenuButton>
                  )}
                  {removable(key) && (
                    <Button
                      size="sm"
                      aria-label={`Remove the ${capabilityName(key)} capability`}
                      onClick={() => {
                        const warning = removeWarning(card, key);
                        if (warning === null) remove(key);
                        else setRemoving({ key, warning });
                      }}
                    >
                      Remove
                    </Button>
                  )}
                </div>
                {key === "workload" && (
                  <>
                    <dl className="capability-fields">
                      <div>
                        <dt>Configured place</dt>
                        <dd>{placeName(card.placeId)}</dd>
                      </div>
                      {workloadIngress(graph, card) === "lan" && (
                        <div>
                          <dt>Ingress</dt>
                          <dd>LAN only</dd>
                        </div>
                      )}
                      {(workloadDriver(card) === "compose" ||
                        workloadDriver(card) === "site" ||
                        workloadDriver(card) === "service") && (
                        <div>
                          <dt>Last deployment</dt>
                          <dd>
                            {placement.missing
                              ? NOT_HERE
                              : placement.unconfirmed
                                ? "Activation unconfirmed"
                                : !placement.deployed
                                  ? "No deployment recorded"
                                  : placement.lastDeploy
                                    ? placeName(placement.lastDeploy)
                                    : "Place unknown"}
                          </dd>
                        </div>
                      )}
                    </dl>
                    {reason && <p className="capability-sum">{reason}</p>}
                  </>
                )}
                {key === "repo" && <DeployRefs {...props} />}
                {key === "place" && machine && (
                  <div className="capability-head">
                    <span className="muted">Ingress</span>
                    <Segmented
                      label={`Ingress of ${cardFace(card).title}`}
                      options={INGRESS_OPTIONS}
                      value={placeIngress(card)}
                      disabled={!allowed("place.set_ingress")}
                      onChange={(ingress) =>
                        void store.run("place.set_ingress", { placeId: card.id, ingress })
                      }
                    />
                    <span className="muted capability-sum">
                      {placeIngress(card) === "lan"
                        ? "No Cloudflare object: a card opens its LAN port when everyone views it."
                        : "Cloudflare DNS, Tunnel and Access."}
                    </span>
                  </div>
                )}
                {key === "place" && machine && mesh !== null && (
                  <div className="capability-head">
                    <span className="muted">Loopback mesh</span>
                    <Segmented
                      label={`Loopback mesh of ${cardFace(card).title}`}
                      options={MESH_OPTIONS}
                      value={placeMesh(card)}
                      disabled={!allowed("place.set_mesh")}
                      onChange={(value) =>
                        void store.run("place.set_mesh", { placeId: card.id, mesh: value })
                      }
                    />
                    {mesh.effective !== null && (
                      <Tag tone={mesh.effective === "off" ? "stone" : "info"}>
                        {`Effective · ${mesh.effective === "off" ? "Off" : "Loopback"}`}
                      </Tag>
                    )}
                    {mesh.uid !== null && (
                      <Tag tone={mesh.uid === UID_CHECK_LABEL.enforced ? "green" : "warning"}>{mesh.uid}</Tag>
                    )}
                    <span className="muted capability-sum" role="status">
                      {mesh.note}
                    </span>
                  </div>
                )}
                {key === "place" && machine && (
                  <div className="capability-head">
                    <span className="muted">Local network</span>
                    <Segmented
                      label={`Local network of ${cardFace(card).title}`}
                      options={LOCAL_NETWORK_OPTIONS}
                      value={localNetworkOf(card)}
                      disabled={!allowed("place.set_local_network")}
                      onChange={(localNetwork) =>
                        void store.run("place.set_local_network", { placeId: card.id, localNetwork })
                      }
                    />
                    <span className="muted capability-sum">
                      {localNetworkOf(card) === "off"
                        ? "Copies and commands from the same network go through the tunnel."
                        : "Copies and commands from the same network go straight to this machine."}
                    </span>
                  </div>
                )}
                {key === "place" && machine && (
                  <BuildCacheSetting
                    key={buildCacheOf(card)}
                    title={cardFace(card).title}
                    set={buildCacheOf(card)}
                    live={snapshot?.liveMachines?.[card.id]}
                    now={now}
                    disabled={!allowed("place.set_build_cache")}
                    onSet={(buildCache) =>
                      void store.run("place.set_build_cache", { placeId: card.id, buildCache })
                    }
                  />
                )}
                {key === "place" && card.id === PLACE_EDGE_ID && (
                  <p className="muted capability-sum">
                    Runs sites and Workers on Cloudflare. It has no daemon: no SSH, exec or machine stats.
                  </p>
                )}
                {external && <ExternalFields config={capabilityConfig(card, key) ?? {}} />}
              </li>
            );
          })}
        </ul>
      )}
      {canAdd && (
        <div className="card-panel-row">
          <Button size="sm" onClick={() => setAdding(true)}>
            + Add capability
          </Button>
        </div>
      )}
      {canAdd && adding && <CapabilityPicker {...props} onClose={() => setAdding(false)} />}
      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        heading={removing === null ? "" : `Remove ${capabilityName(removing.key)}?`}
        footer={
          <>
            <Button onClick={() => setRemoving(null)}>Keep it</Button>
            <Button
              variant="danger"
              onClick={() => {
                if (removing !== null) remove(removing.key);
                setRemoving(null);
              }}
            >
              Remove
            </Button>
          </>
        }
      >
        <p>{removing?.warning}</p>
      </Dialog>
      <Dialog
        open={moving !== null && moves.some((place) => place.id === moving.id)}
        onClose={() => setMoving(null)}
        heading={
          moving === null ? "" : `Set ${cardFace(moving).title} as the place for ${cardFace(card).title}?`
        }
        footer={
          <>
            <Button onClick={() => setMoving(null)}>Keep it here</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (moving !== null && moves.some((place) => place.id === moving.id))
                  void store.run("card.set_place", { cardId: card.id, placeId: moving.id });
                setMoving(null);
              }}
            >
              Change place
            </Button>
          </>
        }
      >
        <p>
          This changes routing immediately. It does not deploy the workload or copy its data.
          {repair
            ? " Check that the previous release is still available there."
            : " Deploy there before directing traffic to this Card."}
        </p>
      </Dialog>
    </section>
  );
}
