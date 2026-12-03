// The terminal text of `kitshn state`, `kitshn plugins` and `kitshn inspect`: short, aligned lines that an agent or a
// person scans without the JSON. `--json` prints the op answer instead.
import type { Diagnostics, PluginsList, StateSummary } from "@kitshn/edge/reads";

type Wire = StateSummary["rooms"][number]["wires"][number];
type Card = StateSummary["cards"][number];
type Machine = PluginsList["machines"][number];
type CfObject = Extract<Diagnostics, { scope: "card" }>["cloudflare"][number];
type Change = Extract<Diagnostics, { scope: "card" }>["changes"][number];
type Job = Extract<Diagnostics, { scope: "card" }>["jobs"][number];

const time = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
const label = (name: string) => name.padEnd(11);

export function wireText(wire: Wire): string {
  return [
    `${wire.whoName} ${wire.level}`,
    wire.ops === null ? "" : ` (${wire.ops.join(", ")})`,
    wire.needsPasskey ? " passkey" : "",
    wire.asks === null ? "" : ` asks ${wire.asks}`,
    wire.endsAt === null ? "" : ` until ${time(wire.endsAt)}`,
  ].join("");
}

function machineText(machine: Machine): string {
  const state = machine.connected ? `${machine.protocol} ${machine.version ?? "?"}` : "offline";
  const plugins = machine.plugins.map(
    (plugin) => `${plugin.name} ${plugin.version}${plugin.scope === "external" ? " (external)" : ""}`,
  );
  return [machine.name, state, ...(plugins.length > 0 ? [plugins.join(", ")] : [])].join("  ");
}

function cardLine(card: Card, places: ReadonlyMap<string, string>): string {
  const parts = [card.id, card.kind];
  if (card.title !== card.id) parts.push(`"${card.title}"`);
  if (card.placeId !== null) parts.push(`on ${places.get(card.placeId) ?? card.placeId}`);
  if (card.publicView) parts.push("public");
  if (card.status !== null)
    parts.push(card.status.problem === undefined ? card.status.status : "broken body");
  return parts.join("  ");
}

/** Rooms with their Folders and cards, each with its direct Wires, then places and Asks. */
export function stateText(state: StateSummary): string {
  const lines = [
    `${label("viewer")}${state.viewer.name}${state.admin ? " (admin)" : ""}   pause ${state.pauseMode}`,
  ];
  const places = new Map(state.places.map((place) => [place.placeId, place.name]));
  const room = (id: string, depth: number) => {
    const entry = state.rooms.find((each) => each.id === id);
    if (entry === undefined) return;
    const indent = "  ".repeat(depth);
    lines.push(`${indent}${depth === 0 ? "room" : "folder"} ${entry.name}${entry.public ? "  public" : ""}`);
    for (const wire of entry.wires) lines.push(`${indent}  wire ${wireText(wire)}`);
    for (const card of state.cards.filter((each) => each.roomId === id)) {
      lines.push(`${indent}  card ${cardLine(card, places)}`);
      for (const wire of card.wires) lines.push(`${indent}    wire ${wireText(wire)}`);
    }
    for (const folder of state.rooms.filter((each) => each.parentRoomId === id)) room(folder.id, depth + 1);
  };
  for (const top of state.rooms.filter((each) => each.parentRoomId === null)) room(top.id, 0);
  if (state.places.length > 0) {
    lines.push("places");
    for (const place of state.places) lines.push(`  ${machineText(place)}`);
  }
  lines.push(`${label("asks")}${state.asksToAnswer.length} to answer, ${state.myAsks.length} of mine`);
  for (const ask of state.asksToAnswer) lines.push(`  ${ask.id}  ${ask.callerName}: ${ask.text}`);
  for (const ask of state.myAsks) lines.push(`  ${ask.id}  waits for ${ask.approverName}: ${ask.text}`);
  return lines.join("\n");
}

const onOff = (on: boolean) => (on ? "on" : "off");

export function pluginsText(list: PluginsList): string {
  const { runtime } = list;
  const lines = [
    `${label("runtime")}kitshn ${runtime.version ?? "?"} on ${runtime.host ?? "?"} (zone ${runtime.zone ?? "?"})`,
    `${label("")}reconcile ${onOff(runtime.reconcileEnabled)} · daemon upgrade ${onOff(runtime.daemonUpgradeEnabled)} · stores ${onOff(runtime.storesConfigured)} · backup ${onOff(runtime.backupConfigured)} · github ${onOff(runtime.githubAppConfigured)} · cloudflare api ${onOff(runtime.cloudflareApiConfigured)}`,
    `${label("")}machines ${runtime.connectedMachines} of ${runtime.totalMachines} connected`,
    "edge",
  ];
  const width = Math.max(...list.edgePlugins.map((plugin) => plugin.name.length));
  for (const plugin of list.edgePlugins) {
    const name = `  ${plugin.name.padEnd(width)}  `;
    if (!plugin.enabled) {
      lines.push(`${name}off  ${plugin.reason ?? ""}`);
      continue;
    }
    const kinds = plugin.cardKinds.length === 0 ? "" : `cards ${plugin.cardKinds.join(", ")} · `;
    const ops = plugin.ops.map((op) => `${op.name}${op.level === null ? "" : ` ${op.level}`}`).join(", ");
    lines.push(`${name}on   ${kinds}${ops}`);
  }
  lines.push("machines");
  for (const machine of list.machines) {
    lines.push(`  ${machineText(machine)}`);
    for (const plugin of machine.plugins)
      if (plugin.ops.length > 0)
        lines.push(`    ${plugin.name}: ${plugin.ops.map((op) => `${op.name} ${op.level}`).join(", ")}`);
  }
  return lines.join("\n");
}

const cfText = (row: CfObject) =>
  `${row.kind} ${row.key}  ${row.state}${row.error === null ? "" : `: ${row.error}`}${row.retryAt === null ? "" : ` (retry ${time(row.retryAt)})`}`;
const changeText = (change: Change) =>
  `${change.id}  ${time(change.at)}  ${change.memberName}: ${change.summary}${change.undoneBy === null ? "" : ` (undone by ${change.undoneBy})`}`;
const jobText = (job: Job) =>
  `${time(job.createdAt)}  ${job.kind} ${job.state}${job.cardId === null ? "" : ` on ${job.cardId}`} by ${job.callerName}${job.summary === null ? "" : `: ${job.summary}`}`;

/** A section of lines under a label, or one line that says it is empty. */
function section(lines: string[], name: string, items: readonly string[]) {
  if (items.length === 0) lines.push(`${label(name)}none`);
  else items.forEach((item, index) => lines.push(`${label(index === 0 ? name : "")}${item}`));
}

export function diagnosticsText(diagnosis: Diagnostics): string {
  const lines: string[] = [];
  if (diagnosis.scope === "card") {
    const { card, room, parentRoom, machine } = diagnosis;
    lines.push(
      `${label("card")}${card.id}  ${card.kind}${card.title === card.id ? "" : `  "${card.title}"`}`,
    );
    lines.push(
      `${label("room")}${room.name} (${room.id})${parentRoom === null ? "" : ` in ${parentRoom.name}`}`,
    );
    lines.push(
      `${label("public")}${card.public ? "yes" : "no"}${card.publicView && !card.public ? " (from its Room)" : ""}`,
    );
    if (machine !== null) lines.push(`${label("machine")}${machineText(machine)}`);
    if (card.status !== null) {
      const facts = card.status.facts.map((fact) => `${fact.label}: ${fact.value}`);
      lines.push(`${label("status")}${[card.status.status, ...facts].join(" · ")}`);
      if (card.status.problem !== undefined) lines.push(`${label("")}broken body: ${card.status.problem}`);
    }
    section(lines, "wires", card.wires.map(wireText));
    section(
      lines,
      "inherited",
      diagnosis.inheritedWires.map((wire) => `${wireText(wire)} on ${wire.targetId}`),
    );
    section(
      lines,
      "grants",
      card.grants.map(
        (grant) =>
          `${grant.name} (${grant.verifier}) ${grant.level}${grant.ops === null ? "" : ` (${grant.ops.join(", ")})`}${grant.asks === null ? "" : ` asks ${grant.asks}`} via ${grant.on}`,
      ),
    );
    section(lines, "cloudflare", diagnosis.cloudflare.map(cfText));
    section(lines, "changes", diagnosis.changes.map(changeText));
    section(lines, "jobs", diagnosis.jobs.map(jobText));
    return lines.join("\n");
  }
  const { counts, cloudflare } = diagnosis;
  lines.push(`${label("pause")}${diagnosis.pauseMode}`);
  lines.push(
    `${label("counts")}rooms ${counts.rooms} · cards ${counts.cards} · members ${counts.members} · wires ${counts.wires} · pending asks ${counts.pendingAsks}`,
  );
  const kinds = Object.entries(cloudflare.counts).map(([kind, n]) => `${kind} ${n}`);
  lines.push(`${label("cloudflare")}${kinds.length === 0 ? "no objects" : kinds.join(" · ")}`);
  section(lines, "problems", cloudflare.problems.map(cfText));
  lines.push(pluginsText(diagnosis.plugins));
  section(lines, "changes", diagnosis.changes.map(changeText));
  section(lines, "failed", diagnosis.failedJobs.map(jobText));
  return lines.join("\n");
}
