// The capabilities of a card in its panel (docs/v3/architecture.md section 6.2): one row per capability with a summary
// of its config, Remove where `card.remove_capability` may remove it, `+ Add capability` with the capabilities that the
// panel can add (`card.set_capability`) under `CAPABILITY_RULES`, the place a workload runs on (`card.set_place`) and the
// ingress of a machine (`place.set_ingress`). The bigger editors of a capability (Actions, Active Site, proxy, values)
// stay in their own sections of the panel.
import {
  BUILT_IN_CAPABILITIES,
  PLACE_EDGE_ID,
  WORKLOAD_DRIVERS,
  capabilityConfig,
  capabilityKeys,
  capabilitySetProblem,
  cardTarget,
  defaultPlaceOf,
  evaluateRule,
  externalPluginOf,
  hasCapability,
  isJsonObject,
  isMachineCard,
  opWritesCapability,
  placeIngress,
  rulesOf,
  workloadDriver,
  workloadPlaceProblem,
  type CapabilityKey,
  type Card,
  type Graph,
  type JsonObject,
  type JsonValue,
  type MemberId,
  type PlaceIngress,
  type WorkloadDriver,
} from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import type { MenuItem } from "../primitives/Menu.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { MenuButton } from "../viewers/MenuButton.tsx";
import { cardFace, lookName } from "./face.ts";
import type { RoomsStore } from "./store.ts";
import "./capabilities.css";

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
};

export const capabilityName = (key: CapabilityKey): string =>
  externalPluginOf(key) ?? CAPABILITY_NAMES[key as keyof typeof CAPABILITY_NAMES];

const INGRESS_OPTIONS = [
  { value: "tunnel", label: "Tunnel" },
  { value: "lan", label: "LAN" },
] as const satisfies readonly { value: PlaceIngress; label: string }[];

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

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

/** Whether the viewer may change the capabilities of the card: it runs, or an approval or a passkey gets it there. */
function canChange(graph: Graph, viewer: MemberId, card: Card, now: number): boolean {
  if (!graph.members.has(viewer)) return false;
  const answer = evaluateRule(
    graph,
    {
      caller: viewer,
      passkey: false,
      requirements: [{ ...cardTarget(card.id), level: "control", op: "card.set_capability" }],
    },
    now,
  );
  return answer.verdict !== "refuse" || (answer.reason === "missing" && answer.passkeyHelps);
}

/**
 * What `+ Add capability` lists: each built-in capability that the card lacks and that `card.set_capability` can add
 * to it now, a workload once per driver that its place runs. Capabilities with their own op (Actions, a proxy, a repo,
 * Active Site data) or that kitshn alone writes (place, zone, hooks, exposure) are left out: the menu offers no dead end.
 */
function addItems(card: Card, run: (key: CapabilityKey, config: JsonObject) => void): MenuItem[] {
  const held = capabilityKeys(card);
  const addable = (key: CapabilityKey, placeId: string | null) =>
    !held.includes(key) &&
    opWritesCapability(key, "card.set_capability") &&
    capabilitySetProblem([...held, key], placeId) === null;
  return BUILT_IN_CAPABILITIES.flatMap((key): MenuItem[] => {
    if (key !== "workload")
      return addable(key, card.placeId)
        ? [{ id: key, label: capabilityName(key), onSelect: () => run(key, {}) }]
        : [];
    return WORKLOAD_DRIVERS.flatMap((driver: WorkloadDriver): MenuItem[] => {
      // A card with no place takes the place that the Worker gives it: place-edge for a site or a Worker.
      const placeId = card.placeId ?? defaultPlaceOf({ workload: { driver } });
      return addable("workload", placeId) && workloadPlaceProblem(driver, placeId) === null
        ? [
            {
              id: `workload-${driver}`,
              label: `Workload · ${lookName(driver)}`,
              onSelect: () => run("workload", { driver }),
            },
          ]
        : [];
    });
  });
}

/** The places a workload may move to (`card.set_place`): the edge and every machine that runs its driver. */
function moveTargets(card: Card, graph: Graph): Card[] {
  const driver = workloadDriver(card);
  if (driver === null) return [];
  // An Active Site keeps its data where it runs: the Worker refuses to move it either way until its data is out.
  if (hasCapability(card, "data")) return [];
  return [...graph.cards.values()].filter(
    (place) =>
      (place.id === PLACE_EDGE_ID || isMachineCard(place)) &&
      place.id !== card.placeId &&
      workloadPlaceProblem(driver, place.id) === null,
  );
}

export interface CardCapabilitiesProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly store: RoomsStore;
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

export function CardCapabilities({ card, graph, viewer, now, store }: CardCapabilitiesProps) {
  const [removing, setRemoving] = useState<{ readonly key: CapabilityKey; readonly warning: string } | null>(
    null,
  );
  const [moving, setMoving] = useState<Card | null>(null);
  const keys = capabilityKeys(card);
  const editable = canChange(graph, viewer, card, now);
  const remove = (key: CapabilityKey) =>
    void store.run("card.remove_capability", { cardId: card.id, capability: key });
  const removable = (key: CapabilityKey) =>
    editable &&
    opWritesCapability(key, "card.remove_capability") &&
    capabilitySetProblem(
      keys.filter((each) => each !== key),
      card.placeId,
    ) === null;
  const add = addItems(card, (capability, config) => {
    void store.run("card.set_capability", { cardId: card.id, capability, config });
  });
  const moves = editable ? moveTargets(card, graph) : [];
  const machine = isMachineCard(card);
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
                      label={`Run ${cardFace(card).title} on another place`}
                      items={moves.map((place) => ({
                        id: place.id,
                        label: cardFace(place).title,
                        onSelect: () => setMoving(place),
                      }))}
                    >
                      Change place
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
                {key === "place" && machine && (
                  <div className="capability-head">
                    <span className="muted">Ingress</span>
                    <Segmented
                      label={`Ingress of ${cardFace(card).title}`}
                      options={INGRESS_OPTIONS}
                      value={placeIngress(card)}
                      disabled={!editable}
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
      {editable && add.length > 0 && (
        <div className="card-panel-row">
          <MenuButton label={`Add a capability to ${cardFace(card).title}`} items={add}>
            + Add capability
          </MenuButton>
        </div>
      )}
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
        open={moving !== null}
        onClose={() => setMoving(null)}
        heading={moving === null ? "" : `Run ${cardFace(card).title} on ${cardFace(moving).title}?`}
        footer={
          <>
            <Button onClick={() => setMoving(null)}>Keep it here</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (moving !== null)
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
          Its address stops serving now, and {moving === null ? "the new place" : cardFace(moving).title}{" "}
          serves it after its next deploy there. Undo moves it back.
        </p>
      </Dialog>
    </section>
  );
}
