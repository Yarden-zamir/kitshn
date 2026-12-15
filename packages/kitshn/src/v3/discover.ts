import {
  choicesFor,
  describeTarget,
  findTargets,
  type DiscoveryTarget,
  type DiscoveryParam,
} from "@kitshn/core/discovery";
import { fail } from "../cli-error.ts";
import type { OpClient } from "./client.ts";
import { EXIT, isRecord, nameWithId, safeText, type CliIo } from "./common.ts";
import { readState } from "./remote.ts";
import { toolDescriptors, type McpTarget } from "./tool.ts";

/** Older Workers can discard unknown input fields. Never test support by calling the operation. */
export function passiveState(client: OpClient, catalog: Awaited<ReturnType<typeof toolDescriptors>>) {
  const metadata = catalog.tools.find((tool) => tool.name === "state.read")?.["_meta"];
  if (!isRecord(metadata) || metadata["kitshn.com/passive"] !== 1)
    return fail(
      "This server does not advertise passive discovery. Use an exact card and Action if you already know them.",
    );
  return readState(client, { _passive: true });
}

export function paramHint(param: DiscoveryParam) {
  const choice = choicesFor(param, {}, null);
  switch (choice.kind) {
    case "enum":
      return choice.values.join(" | ");
    case "int":
      return "integer " + choice.min + "…" + choice.max;
    case "string":
      return "text up to " + choice.maxLength + " characters matching " + choice.pattern;
    default:
      return "unavailable";
  }
}

const summary = (target: DiscoveryTarget) => {
  const fields = [target.kind, nameWithId(target.label, target.id)];
  if (target.kind === "action") fields.push("on " + nameWithId(target.cardLabel, target.cardId));
  if ("room" in target) {
    if (target.room) fields.push(nameWithId(target.room.label, target.room.id));
    if (target.place) fields.push(nameWithId(target.place.label, target.place.id));
  }
  return fields.join("  ");
};

export async function discover(
  command: "ls" | "show" | "whoami",
  client: OpClient,
  mcp: McpTarget,
  io: CliIo,
  args: readonly string[],
  flags: { json?: boolean | undefined; kind?: string | undefined; cursor?: string | undefined },
) {
  const state = await passiveState(client, await toolDescriptors(mcp));
  const json = (value: unknown) => io.out(JSON.stringify(value, null, 2));
  if (command === "whoami") {
    if (!state.viewerId) return fail("The server did not identify the caller.");
    const server = new URL(client.server).origin;
    const viewer = { memberId: state.viewerId, name: state.viewerName };
    if (flags.json) json({ server, viewer });
    else io.out(nameWithId(viewer.name, viewer.memberId) + "  " + server);
    return EXIT.ok;
  }
  const [text = "", action] = args;
  const kind = flags.kind ?? (action === undefined ? undefined : "card");
  const page = findTargets(state, {
    text,
    cursor: Number(flags.cursor ?? 0),
    ...(kind === "card" || kind === "room" || kind === "action" || kind === "member" ? { kind } : {}),
  });
  if (command === "ls") {
    if (flags.json) json(page);
    else {
      for (const item of page.matches) io.out(summary(item));
      if (!page.matches.length) io.out("No visible matches.");
      if (page.cursor !== null)
        io.err("For more matches repeat the search with --cursor " + page.cursor + ".");
    }
    return EXIT.ok;
  }
  const match = page.exact;
  if (!match) {
    if (!flags.json) for (const item of page.matches) io.err(summary(item));
    return fail(
      page.resolution === "ambiguous"
        ? "Multiple visible targets match. Specify the kind and ID, or use kitshn show <card> <action>."
        : "No exact visible match. Use kitshn ls to find the ID.",
    );
  }
  const target = describeTarget(
    state,
    action === undefined ? match : { kind: "action", cardId: match.id, id: action },
  );
  if (!target) return fail("No visible description for this selection.");
  if (flags.json) json(target);
  else {
    io.out(summary(target));
    if (target.kind === "card") {
      for (const host of target.hosts) io.out("  " + safeText(host));
      for (const item of target.actions) io.out("  " + nameWithId(item.label, item.id));
      if (target.actions.length) io.out("Use kitshn show <card> <action> to see inputs.");
    }
    if (target.kind === "action") {
      io.out("Requires " + target.level + " access. The application determines the effects.");
      for (const [key, param] of Object.entries(target.params))
        io.out("  " + safeText(key + "  " + paramHint(param)));
    }
  }
  return EXIT.ok;
}
