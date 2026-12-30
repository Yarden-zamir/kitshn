// What a change in History did, in words: from its stored summary, such as `card.move <id> to <roomId>`, and the map. The
// page of an Undo uses the same words. Pure and free of `effect`, for the map and the Worker.
import { isChange } from "./history.ts";
import type { CardId, Graph, MemberId, RoomId, WireId } from "./model.ts";

/** How the reader writes a time. */
export interface Times {
  readonly full: (at: number) => string;
  readonly clock: (at: number) => string;
}

/** Characters that can appear inside an entity id (`card:<id>`, `room:circle:agents`, UUIDs). */
const isIdChar = (char: string) =>
  (char >= "a" && char <= "z") ||
  (char >= "A" && char <= "Z") ||
  (char >= "0" && char <= "9") ||
  char === "-" ||
  char === "_" ||
  char === ":" ||
  char === ".";

/** Trims trailing sentence punctuation (`.`, `,`, `:`) that is not part of an id. */
function trimId(raw: string): string {
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === "." || raw[end - 1] === ":")) end -= 1;
  return raw.slice(0, end);
}

type RefToken =
  | { readonly kind: "card"; readonly id: CardId; readonly label: string }
  | { readonly kind: "room"; readonly id: RoomId; readonly label: string }
  | { readonly kind: "member"; readonly id: MemberId; readonly label: string };

export type Segment = string | RefToken;

function resolveKey(kind: "card" | "room" | "member", rawId: string, graph: Graph): RefToken | null {
  if (kind === "card") {
    const card = graph.cards.get(rawId as CardId);
    return card ? { kind: "card", id: card.id, label: card.name || card.id } : null;
  }
  if (kind === "room") {
    const room = graph.rooms.get(rawId as RoomId);
    return room ? { kind: "room", id: room.id, label: room.name } : null;
  }
  const member = graph.members.get(rawId as MemberId);
  return member ? { kind: "member", id: member.id, label: member.name } : null;
}

/**
 * Scans `text` for entity references:
 * - Worker-labeled refs: `Room "<name>" (room:<id>)` and `"<title>" (card:<id>)`
 * - Explicit target keys: `card:<id>`, `room:<id>`, `member:<id>`
 * - Known bare ids preceded by `Card ` / `Room ` / `Member ` or standing as a whitespace-delimited token
 */
export function parseEntityText(text: string, graph: Graph): Segment[] {
  const out: Segment[] = [];
  let cursor = 0;
  let plainStart = 0;

  const flushPlain = (upTo: number) => {
    if (upTo > plainStart) out.push(text.slice(plainStart, upTo));
  };

  while (cursor < text.length) {
    // 1. Kernel labeled format: `Room "..." (room:<id>)` or `"..." (card:<id>)`
    const isRoomLabeled = text.startsWith('Room "', cursor);
    const isQuoted = isRoomLabeled || text[cursor] === '"';
    if (isQuoted) {
      const quoteOpen = isRoomLabeled ? cursor + 5 : cursor;
      const quoteClose = text.indexOf('"', quoteOpen + 1);
      if (quoteClose !== -1 && text.startsWith(" (", quoteClose + 1)) {
        const parenStart = quoteClose + 3;
        const parenClose = text.indexOf(")", parenStart);
        if (parenClose !== -1) {
          const inner = text.slice(parenStart, parenClose);
          const ref = parseExplicitKey(inner, graph);
          if (ref !== null) {
            flushPlain(cursor);
            out.push(ref);
            cursor = parenClose + 1;
            plainStart = cursor;
            continue;
          }
        }
      }
    }

    // 2. Explicit `card:<id>`, `room:<id>`, `member:<id>` at a token boundary
    const atBoundary = cursor === 0 || !isIdChar(text[cursor - 1]!);
    if (atBoundary) {
      let end = cursor;
      while (end < text.length && isIdChar(text[end]!)) end += 1;
      const raw = trimId(text.slice(cursor, end));
      if (raw.length > 0) {
        const explicit = parseExplicitKey(raw, graph);
        if (explicit !== null) {
          flushPlain(cursor);
          out.push(explicit);
          cursor += raw.length;
          plainStart = cursor;
          continue;
        }
        // Bare known id (only when preceded by a word-bounded `Card ` / `Room ` / `Member `)
        const sincePlain = text.slice(plainStart, cursor);
        const contextPrefix = (prefix: string) =>
          sincePlain.endsWith(prefix) &&
          (sincePlain.length === prefix.length ||
            !isIdChar(sincePlain[sincePlain.length - prefix.length - 1]!));
        const byContext = contextPrefix("Card ")
          ? { ref: resolveKey("card", raw, graph), strip: 5 }
          : contextPrefix("Room ")
            ? { ref: resolveKey("room", raw, graph), strip: 5 }
            : contextPrefix("Member ")
              ? { ref: resolveKey("member", raw, graph), strip: 7 }
              : null;
        if (byContext?.ref) {
          flushPlain(cursor - byContext.strip);
          out.push(byContext.ref);
          cursor += raw.length;
          plainStart = cursor;
          continue;
        }
      }
      cursor = Math.max(cursor + 1, end);
      continue;
    }
    cursor += 1;
  }
  flushPlain(text.length);
  return out;
}

/** In place of an ID that says nothing to a person, for what is not on their map. */
const unseen = (key: string) =>
  key.startsWith("card:") ? "a card that is gone" : key.startsWith("room:") ? "a Room that is gone" : key;

function parseExplicitKey(token: string, graph: Graph): RefToken | null {
  if (token.startsWith("card:")) return resolveKey("card", token.slice(5), graph);
  if (token.startsWith("room:")) return resolveKey("room", token.slice(5), graph);
  if (token.startsWith("member:")) return resolveKey("member", token.slice(7), graph);
  return null;
}

function segmentsToText(segments: readonly Segment[]): string {
  return segments.map((part) => (typeof part === "string" ? part : part.label)).join("");
}

const PAUSES: Readonly<Record<string, string>> = {
  "restart-pages": "Restarted public pages",
  pause: "Paused kitshn",
  lockdown: "Put kitshn in lockdown",
  off: "Resumed kitshn",
};

/** Turns a kernel change summary (e.g. `card.move <uuid> to <roomId>`) into human-readable segments with chips. */
export function changeSegments(summary: string, graph: Graph, times: Times): Segment[] {
  const parts = summary.split(" ");
  const op = parts[0] ?? "";
  const cardPart = (id: string): Segment => resolveKey("card", id, graph) ?? id;
  const roomPart = (id: string): Segment => resolveKey("room", id, graph) ?? id;
  const memberPart = (id: string): Segment => resolveKey("member", id, graph) ?? id;

  if (!isChange(op)) return parseEntityText(summary, graph);
  const rest = parts.slice(1).join(" ");
  /** `<op> <cardId>`, and then details. */
  const card = cardPart(trimId(parts[1] ?? ""));
  switch (op) {
    case "card.move":
      if (parts.length === 4 && parts[2] === "to")
        return ["Moved ", cardPart(parts[1]!), " to ", roomPart(parts[3]!)];
      if (parts.length === 3) return ["Moved ", cardPart(parts[1]!), " to ", roomPart(parts[2]!)];
      break;
    case "card.create":
      if (parts.length === 5 && parts[3] === "in")
        return ["Created ", cardPart(parts[2]!), " in ", roomPart(parts[4]!)];
      break;
    case "card.delete":
    case "device.revoke":
    case "machine.join":
    case "machine.connect_again":
    case "machine.cut_off":
      // These summaries end with the ID, after a name that can span several words.
      if (parts.length >= 3) {
        const name = parts.slice(1, -1).join(" ");
        if (op === "machine.connect_again") return [`Connected ${name} again`];
        if (op === "machine.cut_off") return [`Cut off the computer of ${name}`];
        const verb = op === "card.delete" ? "Deleted" : op === "device.revoke" ? "Revoked" : "Joined";
        return [`${verb} ${name}`];
      }
      break;
    case "card.set_capability":
    case "card.remove_capability":
      if (parts.length === 3)
        return [
          op === "card.set_capability" ? `Updated ${parts[2]} on ` : `Removed ${parts[2]} from `,
          cardPart(parts[1]!),
        ];
      break;
    case "card.look":
      if (parts.length === 3)
        return ["Opened a look inside ", cardPart(parts[1]!), ` until ${times.clock(Number(parts[2]))}`];
      break;
    case "card.look_end":
      if (parts.length === 2) return ["Ended the look inside ", cardPart(parts[1]!)];
      if (parts.length === 3) return [`Ended that ${parts[2]} runs by itself on `, cardPart(parts[1]!)];
      break;
    case "card.set_tags":
      if (parts.length >= 3)
        return ["Updated tags on ", cardPart(parts[1]!), ` (${parts.slice(2).join(" ")})`];
      break;
    case "site.configure":
    case "proxy.configure":
    case "actions.configure":
      if (parts.length === 2) return [`Configured ${op.split(".")[0]} on `, cardPart(parts[1]!)];
      break;
    case "site.block_visitor":
    case "site.unblock_visitor":
      if (parts.length === 3)
        return [
          op === "site.block_visitor" ? "Blocked a visitor of " : "Unblocked a visitor of ",
          cardPart(parts[1]!),
          ` (${parts[2]})`,
        ];
      break;
    case "sharing.update":
      return ["Updated sharing"];
    case "identity.trust":
      return ["Updated verification settings"];
    case "login.sign_out":
      return ["Signed out another login of their own"];
    case "login.sign_out_all":
      return ["Signed everybody out everywhere"];
    case "login.untrust_device":
      return ["Stopped trusting a device of their own"];
    case "request.disown":
      return ["Said that a request under their name was not theirs"];
    case "client.grant":
      return ["Connected an app"];
    case "client.revoke":
      return ["Ended the connection of an app"];
    case "subscriptions.replace":
      return ["Changed the builds"];
    case "request.cancel":
      // Its ID comes last, for History.
      if (parts.length === 3 || parts.length === 4) {
        const [kind, id = ""] = parts[2]!.split(/:(.*)/s);
        return [
          "Took back a request of ",
          memberPart(parts[1]!),
          " for ",
          kind === "room" ? roomPart(id) : cardPart(id),
        ];
      }
      break;
    case "site.go_back":
      if (parts.length === 3)
        return [
          "Asked to take the data back in ",
          cardPart(parts[1]!),
          ` to ${times.full(Date.parse(parts[2]!))}`,
        ];
      break;
    case "site.went_back":
      if (parts.length === 3)
        return ["Took the data back in ", cardPart(parts[1]!), ` to ${times.full(Date.parse(parts[2]!))}`];
      break;
    case "site.undo_go_back":
      return ["Asked to undo going back in ", card];
    case "site.undid_go_back":
      return ["Undid going back in ", card];
    case "site.go_back_failed":
      if (parts.length === 2) return ["Could not change the time of ", cardPart(parts[1]!)];
      break;
    case "proxy.issue_token":
    case "proxy.revoke_token":
      if (parts.length >= 3)
        return [
          op === "proxy.issue_token"
            ? `Issued proxy token ${parts.slice(2).join(" ")} on `
            : `Revoked proxy token ${parts.slice(2).join(" ")} on `,
          cardPart(parts[1]!),
        ];
      break;
    case "card.set_data":
      if (parts.length >= 2) {
        const keys = parts.slice(2).join(" ");
        return keys ? ["Updated ", cardPart(parts[1]!), ` (${keys})`] : ["Updated ", cardPart(parts[1]!)];
      }
      break;
    case "routes.configure":
      if (parts.length === 3)
        return ["Configured routes for ", cardPart(parts[1]!), " on ", cardPart(parts[2]!)];
      break;
    case "card.set_place":
      if (parts.length === 3) return ["Set place of ", cardPart(parts[1]!), " to ", cardPart(parts[2]!)];
      break;
    case "place.set_ingress":
      if (parts.length === 3) return ["Set ingress of ", cardPart(parts[1]!), ` to ${parts[2]}`];
      break;
    case "place.set_mesh":
      if (parts.length === 3) return ["Set loopback mesh of ", cardPart(parts[1]!), ` to ${parts[2]}`];
      break;
    case "place.set_local_network":
      if (parts.length === 3)
        return ["Set the direct route on the local network of ", cardPart(parts[1]!), ` to ${parts[2]}`];
      break;
    case "place.set_build_cache":
      if (parts.length === 3)
        return [
          "Set the build cache of ",
          cardPart(parts[1]!),
          Number.isInteger(Number(parts[2])) ? ` to at most ${parts[2]} GB` : ` to ${parts[2]}`,
        ];
      break;
    case "organize.createRoomAndMove":
      if (parts.length === 4)
        return [
          "Created ",
          roomPart(parts[1]!),
          ` with ${parts[2]} ${parts[2] === "1" ? "card" : "cards"} and ${parts[3]} ${parts[3] === "1" ? "Wire" : "Wires"}`,
        ];
      break;
    case "room.create":
      if (parts.length >= 2) {
        const name = parts.slice(1).join(" ");
        const room = [...graph.rooms.values()].find((each) => each.name === name);
        return ["Created Room ", room ? { kind: "room", id: room.id, label: room.name } : name];
      }
      break;
    case "room.rename":
      if (parts.length >= 2)
        return ["Renamed ", resolveKey("room", parts[1]!, graph) ?? unseen(`room:${parts[1]!}`)];
      break;
    case "room.delete":
      if (parts.length >= 3) return [`Deleted Room ${parts.slice(1, -1).join(" ")}`];
      break;
    case "room.move":
      if (parts.length === 4 && parts[2] === "into")
        return ["Moved ", roomPart(parts[1]!), " into ", roomPart(parts[3]!)];
      break;
    case "room.turn_into_room":
      if (parts.length === 2) return ["Turned ", roomPart(parts[1]!), " into a top-level Room"];
      break;
    case "wire.set": {
      if (parts.length === 4 && parts[2] === "on") {
        const wire = graph.wires.get(parts[1]! as WireId);
        const target = parseExplicitKey(parts[3]!, graph) ?? unseen(parts[3]!);
        if (wire) return ["Granted ", memberPart(wire.who), ` ${wire.level.toUpperCase()} on `, target];
        return ["Updated access on ", target];
      }
      break;
    }
    case "wire.share":
      // `wire.share <card|room>:<id> <people> [<memberId>]`: one person goes by name, if the reader sees them.
      if (parts.length === 3 || parts.length === 4) {
        const one = parts[3] === undefined ? null : resolveKey("member", parts[3], graph);
        const shared = ["Shared ", parseExplicitKey(parts[1]!, graph) ?? unseen(parts[1]!)];
        if (one) return [...shared, " with ", one];
        return [...shared, ` with ${parts[2]} ${parts[2] === "1" ? "person" : "people"}`];
      }
      break;
    case "wire.delete":
      return ["Removed access grant"];
    case "member.attest":
      if (parts.length >= 2) return [`Identified caller ${parts.slice(1).join(" ")}`];
      break;
    case "member.set":
      if (parts.length >= 2) return ["Updated Member ", memberPart(parts[1]!)];
      break;
    case "oauth.disconnect":
      // `oauth.disconnect <memberId> <name>`: the Member is gone, so its name comes from the summary.
      if (parts.length >= 3) return ["Disconnected ", parts.slice(2).join(" ")];
      break;
    case "diagnostics.set_history":
      // `diagnostics.set_history <historySteps>`.
      if (parts.length > 1) return [`Changed how long History stays: ${parts.slice(1).join(" ")}`];
      break;
    case "oauth.set":
      if (parts.length === 2) return [`Turned connected apps ${parts[1]}`];
      break;
    case "oauth.connect":
      // `oauth.connect <memberId> <cards> <name>`. A disconnected app is no Member any more.
      if (parts.length >= 4)
        return [
          "Connected app ",
          resolveKey("member", parts[1]!, graph) ?? parts.slice(3).join(" "),
          ` with ${parts[2]} ${parts[2] === "1" ? "card" : "cards"}`,
        ];
      break;
    case "member.delete":
      // `member.delete <id> <name>`: the Member is gone, so its name comes from the summary.
      if (parts.length >= 2)
        return [
          "Deleted Member ",
          resolveKey("member", parts[1]!, graph) ?? (parts.slice(2).join(" ") || parts[1]!),
        ];
      break;
    case "deploy.ask_again":
      // `deploy.ask_again <memberId> <app>`.
      if (parts.length >= 3)
        return ["Let ", memberPart(parts[1]!), ` ask again for ${parts.slice(2).join(" ")}`];
      break;
    case "pause.set":
      // `pause.set <mode> <who approved it>…`. An entry from before that has no mode.
      return [
        PAUSES[parts[1] ?? ""] ?? "Changed pause state",
        ...parts.slice(2).flatMap((id, at) => [at === 0 ? ", approved by " : " and ", memberPart(id)]),
      ];
    case "subscriptions.create":
    case "subscriptions.update":
    case "subscriptions.delete":
    case "subscriptions.end":
      // `subscriptions.<op> <id> <event> <card|room>:<id>`.
      if (parts.length === 4) {
        const [kind, ...id] = parts[3]!.split(":");
        const subject = kind === "room" ? roomPart(id.join(":")) : cardPart(id.join(":"));
        const verb = {
          create: "Subscribed to",
          update: "Changed the subscription to",
          delete: "Deleted the subscription to",
          end: "Ended the subscription to",
        }[op.slice("subscriptions.".length) as "create" | "update" | "delete" | "end"];
        return [`${verb} ${parts[2]} of `, subject];
      }
      break;
    case "ask.answer":
      return [parts[2] ? `Approved a request (${parts[2]})` : "Approved a request"];
    case "ask.revoke":
      return ["Withdrew approval grants"];
    case "change.undo":
      return ["Undid a change"];
    case "domains.add":
      return [`Added the domain ${rest}`];
    case "domains.remove":
      return [`Removed the domain ${rest}`];
    case "address.take_over":
      return [`Took over the address ${rest}`];
    case "device.join":
      return [`Added the device ${rest}`];
    case "member.repo":
      return [`Added the repository ${rest}`];
    case "member.repo_id":
      return [`Noted the number of the repository ${rest}`];
    case "machine.reset-key":
      return [`Reset the key ${rest}`];
    case "diagnostics.set_plan":
      return [`Set the Cloudflare plan ${rest}`];
    case "release.deploy":
      return ["Deployed ", card];
    case "deploy.ensure_card":
      return ["Set up the app ", card];
    case "deploy.preview_ensure":
      return ["Set up the preview ", card];
    case "deploy.start":
      return ["Changed the proxies of ", card];
    case "github.link_repo":
      return ["Changed the repository of ", card];
    case "github.delete_run_logs":
      return ["Deleted workflow logs of ", card];
    default:
      // A change without a text does not compile.
      op satisfies never;
  }
  return parseEntityText(summary, graph);
}

/** The same as plain text. */
export const changeText = (summary: string, graph: Graph, times: Times): string =>
  segmentsToText(changeSegments(summary, graph, times));
