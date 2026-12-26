import { NOT_REGISTERED, describeTarget, findTargets, type DiscoveryTarget } from "@kitshn/core/discovery";
import { HIDDEN_PLACE_ID, parseDoDraft } from "@kitshn/core/client";
import { NO_FILE, howToPublish } from "@kitshn/core/publish";
import { fail, usage } from "../cli-error.ts";
import { isOidc, type CallOptions, type OpClient } from "./client.ts";
import { EXIT, isRecord, nameWithId, safeText, type CliIo } from "./common.ts";
import { paramHint } from "./completion.ts";
import { findCard, readState } from "./remote.ts";
import { toolDescriptors, type McpTarget } from "./tool.ts";

export function supportsPassive(
  catalog: Pick<Awaited<ReturnType<typeof toolDescriptors>>, "tools"> & { deployOps?: string[] },
  name: string,
) {
  if (catalog.deployOps) return catalog.deployOps.includes(name);
  const meta = catalog.tools.find((tool) => tool.name === name)?.["_meta"];
  return isRecord(meta) && meta["kitshn.com/passive"] === 1;
}

/** Older Workers can discard unknown input fields. Never test support by calling the operation. */
export async function discoverySupport(mcp: McpTarget) {
  const auth = await mcp.credentials();
  if (isOidc(auth) || auth["Kitshn-Login"]) {
    // Personal sessions dispatch to /op and Actions to /deploy, neither to /mcp.
    // Never forward credentials to the public capability advertisement.
    const version = await mcp.fetch(new URL("/deploy/version", mcp.server), {
      method: "GET",
      redirect: "error",
      cache: "no-store",
    });
    await version.body?.cancel();
    const advertised =
      version.status === 200 ? (version.headers.get("x-kitshn-passive-ops")?.split(",") ?? []) : [];
    return {
      tools: [],
      deployOps: auth["Kitshn-Login"] ? advertised.filter((name) => name === "state.access") : advertised,
      scope: null,
      passive: version.status === 200 && version.headers.get("x-kitshn-passive-state") === "1",
    };
  }
  const catalog = await toolDescriptors({ ...mcp, credentials: async () => auth });
  return { ...catalog, passive: supportsPassive(catalog, "state.read") };
}
/**
 * A client for commands that only look. A look makes no Member, so for the first command of a new agent this makes the
 * plain `state.read` once, which needs no approval, and looks again.
 */
export function registering(client: OpClient): OpClient {
  let tried = false;
  const call = async (name: string, input: unknown, options?: CallOptions) => {
    const answer = await client.call(name, input, options);
    if (tried || answer.ok || !("error" in answer) || answer.error.message !== NOT_REGISTERED) return answer;
    tried = true;
    const read = await client.call("state.read", {});
    if (read.ok) return client.call(name, input, options);
    return "error" in read ? read : answer;
  };
  return { ...client, call: call as OpClient["call"] };
}

export function passiveState(client: OpClient, catalog: Awaited<ReturnType<typeof discoverySupport>>) {
  if (!catalog.passive)
    return fail(
      "This server does not advertise passive discovery. Use an exact card and Action if you already know them.",
    );
  return readState(client, { _passive: true });
}

/** The time that the name of a Site version starts with. */
const deployedAt = (release: string) => {
  const time = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(release);
  return time ? ` of ${time.slice(1, 4).join("-")}T${time.slice(4).join(":")}Z` : "";
};

const summary = (target: DiscoveryTarget) => {
  const fields = [target.kind, nameWithId(target.label, target.id)];
  if (target.kind === "action") fields.push("on " + nameWithId(target.cardLabel, target.cardId));
  if ("room" in target) {
    if (target.room) fields.push(nameWithId(target.room.label, target.room.id));
    const { place } = target;
    if (place)
      fields.push(place.id === HIDDEN_PLACE_ID ? "on " + place.label : nameWithId(place.label, place.id));
  }
  return fields.join("  ");
};

export async function discover(
  command: "ls" | "show" | "whoami" | "draft",
  client: OpClient,
  mcp: McpTarget,
  io: CliIo,
  args: readonly string[],
  flags: { json?: boolean | undefined; kind?: string | undefined; cursor?: string | undefined },
) {
  const state = await passiveState(client, await discoverySupport(mcp));
  const json = (value: unknown) => io.out(JSON.stringify(value, null, 2));
  if (command === "draft") {
    // The grammar requires --detach and rejects all execution options before this passive read.
    const card = findCard(state, args[0]!)?.id ?? args[0]!;
    const result = parseDoDraft(["do", card, ...args.slice(1), "--detach"], client.server, state);
    if (!result.ok) return usage(result.error);
    const map = result.draft.server + "/#card/" + encodeURIComponent(result.draft.cardId);
    if (flags.json) json({ map, command: result.command, draft: result.draft });
    else {
      io.out("Review on the map at " + map);
      io.out(
        "Paste this into the map palette (Cmd/Ctrl+K). Nothing has run. Submitting uses the map viewer's access.",
      );
      io.out(result.command);
    }
    return EXIT.ok;
  }
  if (command === "whoami") {
    if (!state.viewerId) return fail("The server did not identify the caller.");
    const server = new URL(client.server).origin;
    const viewer = { memberId: state.viewerId, name: state.viewerName };
    if (flags.json) json({ server, viewer });
    else io.out(nameWithId(viewer.name, viewer.memberId) + "  " + server);
    return EXIT.ok;
  }
  const [text = "", action] = args;
  // state.read lists machine cards in places and excludes the edge. Filter before resolving or paging.
  const machines = flags.kind === "machine" ? new Set(state.places.map((p) => p.placeId)) : null;
  const kind = machines || action !== undefined ? "card" : flags.kind;
  const visible = machines ? { ...state, cards: state.cards.filter((card) => machines.has(card.id)) } : state;
  const search = (text: string) =>
    findTargets(visible, {
      text,
      cursor: Number(flags.cursor ?? 0),
      ...(kind === "card" || kind === "room" || kind === "action" || kind === "member" ? { kind } : {}),
    });
  const page = search(text);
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
  let match = page.exact;
  // Accept the complete "name (id)" printed by ls, but only if both still identify the same visible target.
  const printed = / \(([^()]+)\)$/.exec(text);
  if (page.resolution === "none" && printed) {
    const candidate = search(printed[1]!).exact;
    if (candidate && nameWithId(candidate.label, candidate.id) === text) match = candidate;
  }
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
      if (target.release) io.out("  live version " + safeText(target.release) + deployedAt(target.release));
      if (target.empty) io.out("  " + NO_FILE);
      if (target.empty === "publish") {
        const { configs } = state.cards.find((card) => card.id === target.id)!;
        io.out("  " + safeText(howToPublish(target.hosts[0] ?? target.id, configs["workload"])));
      }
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
