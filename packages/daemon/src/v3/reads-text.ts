// The terminal text of `kitshn state`, `kitshn plugins` and `kitshn inspect`: short, aligned lines that an agent or a
// person scans without the JSON. `--json` prints the op answer instead.
import type { Diagnostics, PluginsList, StateSummary } from "@kitshn/edge/reads";
import { approverText, scopeWords } from "@kitshn/core/client";
import { askLine, machineFacts, machineText as stateOf, nameWithId, safeText } from "kitshn/v3";

type Wire = StateSummary["rooms"][number]["wires"][number];
type Card = StateSummary["cards"][number];
type Machine = PluginsList["machines"][number];
type CfObject = Extract<Diagnostics, { scope: "card" }>["cloudflare"][number];
type Change = Extract<Diagnostics, { scope: "card" }>["changes"][number];
type Job = Extract<Diagnostics, { scope: "card" }>["jobs"][number];

const time = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
const label = (name: string) => name.padEnd(11);

const asksText = ({ asks, self }: Pick<Wire, "asks" | "self">, members: ReadonlyMap<string, string>) =>
  asks === null ? "" : ` asks ${approverText(nameWithId(members.get(asks), asks), self)}`;

function wireText(wire: Wire, members: ReadonlyMap<string, string>): string {
  return [
    `${safeText(wire.whoName || wire.who)} ${wire.level}`,
    wire.ops === null ? "" : ` (${wire.ops.map(scopeWords).join(", ")})`,
    wire.needsPasskey ? " passkey" : "",
    asksText(wire, members),
    wire.endsAt === null ? "" : ` until ${time(wire.endsAt)}`,
  ].join("");
}

function machineText(machine: Machine): string {
  const plugins = machine.plugins.map(
    (plugin) => `${plugin.name} ${plugin.version}${plugin.scope === "external" ? " (external)" : ""}`,
  );
  return [
    nameWithId(machine.name, machine.placeId),
    stateOf(machineFacts(machine)),
    ...(machine.connection
      ? [
          "Agent " + machine.connection.agent,
          machine.connection.tunnel
            ? "Tunnel " +
              machine.connection.tunnel.state +
              " at " +
              time(machine.connection.tunnel.observedAt)
            : "Tunnel not checked",
          ...(machine.connection.agent === "connected" ? ["Session route not checked"] : []),
        ]
      : []),
    ...(plugins.length > 0 ? [plugins.join(", ")] : []),
  ].join("  ");
}

const cardLabel = (card: Card) => `${nameWithId(card.name, card.id)}  ${card.look}`;

function cardLine(card: Card, places: ReadonlyMap<string, string>): string {
  const parts = [cardLabel(card)];
  if (card.placeId !== null) parts.push(`on ${safeText(places.get(card.placeId) || card.placeId)}`);
  if (card.publicView) parts.push("public");
  if (card.status !== null)
    parts.push(card.status.problem === undefined ? card.status.status : "broken body");
  return parts.join("  ");
}

/** Rooms with their Folders and cards, each with its direct Wires, then places and Asks. */
export function stateText(state: StateSummary): string {
  const lines = [
    `${label("viewer")}${nameWithId(state.viewer.name, state.viewer.memberId)}${state.admin ? " (admin)" : ""}   pause ${state.pauseMode}`,
  ];
  const members = new Map(state.members.map((member) => [member.id, member.name]));
  const places = new Map(state.places.map((place) => [place.placeId, place.name]));
  const room = (id: string, depth: number) => {
    const entry = state.rooms.find((each) => each.id === id);
    if (entry === undefined) return;
    const indent = "  ".repeat(depth);
    lines.push(`${indent}${depth === 0 ? "room" : "folder"} ${nameWithId(entry.name, entry.id)}`);
    for (const wire of entry.wires) lines.push(`${indent}  wire ${wireText(wire, members)}`);
    for (const card of state.cards.filter((each) => each.roomId === id)) {
      lines.push(`${indent}  card ${cardLine(card, places)}`);
      for (const wire of card.wires) lines.push(`${indent}    wire ${wireText(wire, members)}`);
    }
    for (const folder of state.rooms.filter((each) => each.parentRoomId === id)) room(folder.id, depth + 1);
  };
  for (const top of state.rooms.filter((each) => each.parentRoomId === null)) room(top.id, 0);
  if (state.places.length > 0) {
    lines.push("places");
    for (const place of state.places) lines.push(`  ${machineText(place)}`);
  }
  lines.push(`${label("asks")}${state.asksToAnswer.length} to answer, ${state.myAsks.length} of mine`);
  for (const ask of state.asksToAnswer)
    lines.push(`  ${safeText(ask.callerName)}: ${askLine(ask.text)}  (${ask.id})`);
  for (const ask of state.myAsks)
    lines.push(`  waits for ${safeText(ask.approverName)}: ${askLine(ask.text)}  (${ask.id})`);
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
    const kinds = plugin.looks.length === 0 ? "" : `cards ${plugin.looks.join(", ")} · `;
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
  `${row.kind} ${row.key}  ${row.state}${row.effect ? ` (${row.effect})` : ""}${row.error === null ? "" : `: ${row.error}`}${row.attempts > 1 ? ` (${row.attempts} attempts)` : ""}${row.retryAt === null ? "" : ` (retry ${time(row.retryAt)})`}`;
const changeText = (change: Change) =>
  `${time(change.at)}  ${safeText(change.memberName)}: ${change.summary}  (${change.id})${change.undoneBy === null ? "" : ` (undone by ${change.undoneBy})`}`;
const jobText = (job: Job, cards: ReadonlyMap<string, string>) =>
  `${time(job.createdAt)}  ${job.kind} ${job.state}${job.cardId === null ? "" : ` on ${nameWithId(cards.get(job.cardId), job.cardId)}`} by ${safeText(job.callerName)}${job.summary === null ? "" : `: ${job.summary}`}  (${job.id})`;

/** A section of lines under a label, or one line that says it is empty. */
function section(lines: string[], name: string, items: readonly string[]) {
  if (items.length === 0) lines.push(`${label(name)}none`);
  else items.forEach((item, index) => lines.push(`${label(index === 0 ? name : "")}${item}`));
}

export function diagnosticsText(diagnosis: Diagnostics): string {
  const lines: string[] = [];
  if (diagnosis.scope === "card") {
    const { card, room, parentRoom, machine } = diagnosis;
    const targets = new Map([
      [`card:${card.id}`, card.name],
      [`room:${room.id}`, room.name],
    ]);
    if (parentRoom !== null) targets.set(`room:${parentRoom.id}`, parentRoom.name);
    const members = new Map(card.grants.map((grant) => [grant.leafId, grant.name]));
    for (const wire of [...card.wires, ...diagnosis.inheritedWires]) members.set(wire.who, wire.whoName);
    lines.push(`${label("card")}${cardLabel(card)}`);
    lines.push(
      `${label("room")}${nameWithId(room.name, room.id)}${parentRoom === null ? "" : ` in ${nameWithId(parentRoom.name, parentRoom.id)}`}`,
    );
    lines.push(`${label("public")}${card.publicView ? "yes (an everyone Wire)" : "no"}`);
    if (machine !== null) lines.push(`${label("machine")}${machineText(machine)}`);
    if (card.status !== null) {
      const facts = card.status.facts.map((fact) => `${fact.label}: ${fact.value}`);
      lines.push(`${label("status")}${[card.status.status, ...facts].join(" · ")}`);
      if (card.status.problem !== undefined) lines.push(`${label("")}broken body: ${card.status.problem}`);
    }
    section(
      lines,
      "wires",
      card.wires.map((wire) => wireText(wire, members)),
    );
    section(
      lines,
      "inherited",
      diagnosis.inheritedWires.map(
        (wire) =>
          `${wireText(wire, members)} on ${nameWithId(targets.get(`room:${wire.targetId}`), wire.targetId)}`,
      ),
    );
    section(
      lines,
      "grants",
      card.grants.map(
        (grant) =>
          `${safeText(grant.name || grant.leafId)} (${grant.verifier}) ${grant.level}${grant.ops === null ? "" : ` (${grant.ops.map(scopeWords).join(", ")})`}${asksText(grant, members)} via ${nameWithId(targets.get(grant.on), grant.on)}`,
      ),
    );
    section(lines, "cloudflare", diagnosis.cloudflare.map(cfText));
    section(lines, "changes", diagnosis.changes.map(changeText));
    const cards = new Map([[card.id, card.name]]);
    if (machine !== null) cards.set(machine.placeId, machine.name);
    section(
      lines,
      "jobs",
      diagnosis.jobs.map((job) => jobText(job, cards)),
    );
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
  const machines = new Map(diagnosis.plugins.machines.map((machine) => [machine.placeId, machine.name]));
  section(
    lines,
    "failed",
    diagnosis.failedJobs.map((job) => jobText(job, machines)),
  );
  return lines.join("\n");
}
