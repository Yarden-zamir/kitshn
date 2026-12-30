// What a request is bound to (`approval/bound-parts`): it ends when one of these is another one. Each request is bound to
// which card or Room it is about, to its name, its Room and its machine, to the people that it names, and to a Wire that
// it replaces or removes. This table adds what the operation reads or replaces.
import {
  externalCapability,
  isRecord,
  type BuiltInCapability,
  type Card,
  type CardId,
  type CardParts,
  type Graph,
} from "@kitshn/core";
import { KITSHN2_PLUGIN } from "@kitshn/core/plugin-names";
import { envBindings } from "./recipes.ts";

type Look = Exclude<keyof CardParts, "name" | "capabilities">;
/**
 * `config`: every capability. `action`: the one Action that runs. `bindings`: where an app takes its keys from.
 * `imported`: the addresses that a page from kitshn 2 still names, which a release clears.
 */
type Part = Look | BuiltInCapability | "config" | "action" | "bindings" | "imported";
export interface Binds {
  readonly parts: readonly Part[];
  /**
   * The page says who can open the target or loses it, so another audience ends the request. `approver`: only until the
   * call starts, and not when the same person approved that change too (ask-keep.ts).
   */
  readonly audience: "none" | "approver" | "anyone";
  /** It deletes the files of a Site, so another live version ends the request too. */
  readonly version?: true;
  /** Its deploy changes these parts itself, so once it started, its record compares them (`OpBase.starts`). */
  readonly untilStart?: true;
}

const to = (...parts: Part[]): Binds => ({ parts, audience: "none" });
const withAudience = (...parts: Part[]): Binds => ({ parts, audience: "anyone" });
const saysWhoOpens = (...parts: Part[]): Binds => ({ parts, audience: "approver" });

const ITSELF = to();
const REPO = to("repo");
const WORKLOAD = to("workload");
const SITE = to("workload", "data");
const DATA = to("data");
const RELEASE = saysWhoOpens("workload", "data", "imported");
const withVersion = (binds: Binds): Binds => ({ ...binds, version: true });

/** One entry for each operation that can ask. ask-binds.test.ts fails for one that has none. */
export const BINDS: Readonly<Record<string, Binds>> = {
  // Give access.
  "client.grant": ITSELF,
  "wire.set": ITSELF,
  "wire.share": ITSELF,
  "wire.delete": ITSELF,
  "device.invite": ITSELF,
  "device.revoke": ITSELF,
  "github.mint_token": REPO,
  "proxy.issue_token": to("proxy"),
  "proxy.revoke_token": ITSELF,
  "actions.webhook_token": to("actions"),

  // Run a command or open a connection.
  "exec.run": ITSELF,
  "exec.ssh": ITSELF,
  "exec.forward": ITSELF,
  "exec.ssh_key": ITSELF,
  "action.run": to("action"),
  "ports.connect": WORKLOAD,
  "jobs.attach": ITSELF,
  "jobs.stop": ITSELF,
  "place.update": ITSELF,
  "beam.send": ITSELF,
  "files.drop_offline": ITSELF,
  "ssh-agent.identities": ITSELF,
  "ssh-agent.sign": ITSELF,
  "github.rerun_on_allow": REPO,
  "github.dispatch": REPO,
  "github.set_check_run": REPO,
  "github.delete_run_logs": REPO,

  // Read.
  "compose.stats": ITSELF,
  "place.stats": ITSELF,
  "jobs.list": ITSELF,
  "jobs.get": ITSELF,
  "jobs.output": ITSELF,
  "compose.logs": ITSELF,
  "compose.logs_live": ITSELF,
  "service.status": ITSELF,
  "service.logs": ITSELF,
  "cf-app.logs": ITSELF,
  "cf-app.logs_live": ITSELF,
  "secrets.read": ITSELF,
  "secrets.inject": ITSELF,
  "values.read": ITSELF,
  "stores.check": ITSELF,
  "stores.env": ITSELF,
  "stores.consumers": ITSELF,
  "clipboard.read": ITSELF,
  "site.releases": ITSELF,
  "site.time": ITSELF,
  "site.visitors": ITSELF,
  "site.upload_read": ITSELF,
  "site.uploads_stats": ITSELF,
  "site.approvals": ITSELF,
  "site.deliveries": ITSELF,
  "site.rows_list": ITSELF,
  "site.sql": ITSELF,
  "site.export": ITSELF,
  "site.kv_get": ITSELF,
  "proxy.list_tokens": ITSELF,
  "actions.schedules": ITSELF,
  "backup.list": ITSELF,
  "plugins.list": ITSELF,
  "diagnostics.read": ITSELF,
  "secrets.list": ITSELF,
  "identity.status": ITSELF,
  "github.resolve_repo": ITSELF,
  "copies.list": ITSELF,
  "copies.read": ITSELF,

  // Change the map.
  // Its plan names each Wire that it moves, so another Wire is another plan.
  "organize.createRoomAndMove": withAudience(),
  "card.create": saysWhoOpens(),
  "card.move": saysWhoOpens(),
  // Undo brings back what the deletion took, but not a version that somebody published after the approval.
  "card.delete": withVersion(withAudience("config")),
  "card.set_place": WORKLOAD,
  "card.stage_icon": to("icon"),
  // Of these, only the ones that the call names (`AskSpec.fields`).
  "card.set_data": to("icon", "notes"),
  // It names what it opens, so another setting of the app opens nothing else.
  "card.look": ITSELF,
  "card.look_end": ITSELF,
  "card.set_tags": to("tags"),
  // The request does not say which capability in a form that kitshn could read again.
  "card.set_capability": to("config"),
  "card.remove_capability": to("config"),
  "room.create": withAudience(),
  "room.move": saysWhoOpens(),
  "room.turn_into_room": saysWhoOpens(),
  "room.delete": withAudience(),
  "room.rename": ITSELF,
  // `membershipContext` adds every Wire that the change of a group reaches.
  "member.set": ITSELF,
  "member.delete": ITSELF,
  "change.undo": to("config", "icon", "notes", "tags", "links"),
  // Who holds the whole map decides whom this can lock out.
  "identity.set": withAudience(),
  "oauth.grant": ITSELF,
  "oauth.deny": ITSELF,
  "oauth.disconnect": ITSELF,
  "oauth.set": ITSELF,
  "pause.set": ITSELF,
  "diagnostics.set_plan": ITSELF,
  "diagnostics.set_history": ITSELF,
  "copies.make": ITSELF,
  "copies.recovery_key": ITSELF,
  "copies.keep_on": ITSELF,
  "domains.list": ITSELF,
  "domains.check": ITSELF,
  "domains.add": ITSELF,
  "domains.remove": ITSELF,
  "storage.check": ITSELF,
  "storage.create_bucket": ITSELF,
  "storage.test": ITSELF,

  // Change a machine.
  "machine.join": to("place"),
  "place.set_ingress": to("place"),
  "place.set_mesh": to("place"),
  "place.set_local_network": to("place"),
  "place.set_build_cache": to("place"),

  // Change an app.
  "release.deploy": RELEASE,
  "release.bundle": RELEASE,
  "release.upload": RELEASE,
  "release.activate": RELEASE,
  "release.revise": RELEASE,
  "release.cancel": RELEASE,
  "deploy.ensure_card": withAudience("workload", "data", "place"),
  "deploy.preview_ensure": to("workload", "data", "links"),
  "deploy.preview_remove": to("workload", "links"),
  "deploy.start": { ...WORKLOAD, untilStart: true },
  "deploy.redeploy": WORKLOAD,
  "deploy.recipe_save": ITSELF,
  "deploy.ask_again": ITSELF,
  // The app gets another way in for everybody who may open it.
  "routes.configure": withAudience("workload", "place"),
  "compose.restart": WORKLOAD,
  "compose.rollback": WORKLOAD,
  "compose.remove": WORKLOAD,
  "service.publish": WORKLOAD,
  "service.apply": WORKLOAD,
  "service.start": WORKLOAD,
  "service.stop": WORKLOAD,
  "service.remove": WORKLOAD,
  "localhost.share": WORKLOAD,
  "localhost.stop": WORKLOAD,
  "ports.set": WORKLOAD,
  "ports.open_door": WORKLOAD,
  "ports.remove": WORKLOAD,
  "cf-app.assets_upload": WORKLOAD,
  "cf-app.deploy": saysWhoOpens("workload"),
  "cf-app.teardown": WORKLOAD,
  "files.delete": withVersion(WORKLOAD),
  "site.rollback": SITE,
  "site.remove": withVersion(SITE),
  "site.go_back": SITE,
  "site.undo_go_back": SITE,
  // The ID holds for one Site, whatever its settings are now.
  "site.block_visitor": ITSELF,
  "site.unblock_visitor": ITSELF,
  "site.configure": SITE,
  "site.replay": DATA,
  "site.upload_add": DATA,
  "site.rows_mutate": DATA,
  "site.import": DATA,
  "site.kv_set": DATA,
  "site.kv_patch": DATA,
  "site.kv_delete": DATA,
  "github.link_repo": REPO,
  // kitshn keeps no time of the last write of a value, so another value does not end these.
  "secrets.set": to("values_meta"),
  "secrets.delete": to("values_meta"),
  "values.set": to("values_meta"),
  "values.delete": to("values_meta"),
  "stores.set_bindings": to("bindings"),
  "proxy.configure": to("proxy"),
  "actions.configure": to("actions"),
  "clipboard.write": ITSELF,
  "screen.open": ITSELF,
  "screen.open_any": ITSELF,
  "screen.select": ITSELF,
  "screen.search": ITSELF,
  "clipboard.clear": ITSELF,
  "backup.run": ITSELF,
  "backup.restore": SITE,
};

/** An operation of a plugin that kitshn does not ship says nothing about what it reads, so everything counts. */
const UNKNOWN = to("config", "icon", "notes", "tags", "links");
const ACTION = "action.";
export const bindsOf = (op: string): Binds => BINDS[op.startsWith(ACTION) ? "action.run" : op] ?? UNKNOWN;

/** The computer that acts as this machine. Another one takes its place with a key of its own (`machines/one-computer`). */
export function computerOf(graph: Graph, placeId: string | null): unknown {
  const machine = placeId && graph.cards.get(placeId as CardId)?.capabilities.place?.config["machine"];
  return isRecord(machine) ? (machine["key"] ?? null) : null;
}

/** The parts of a card that a request for `op` is bound to. `fields`: the ones that the call changes, when it says so. */
export function boundCard(graph: Graph, card: Card, op: string, fields?: readonly string[]): object {
  const { capabilities, id, name, roomId, placeId, ...look } = card;
  const config = (key: BuiltInCapability) => capabilities[key]?.config ?? null;
  const part = (key: Part) => {
    switch (key) {
      case "config":
        return capabilities;
      case "action":
        return config("actions")?.[op.slice(ACTION.length)] ?? null;
      case "bindings":
        return envBindings(card);
      case "imported":
        return capabilities[externalCapability(KITSHN2_PLUGIN)]?.config ?? null;
      case "icon":
      case "notes":
      case "tags":
      case "links":
        return look[key];
      default:
        return config(key);
    }
  };
  const computer = computerOf(graph, capabilities.place ? id : placeId);
  const parts = bindsOf(op).parts.filter((key) => fields === undefined || fields.includes(key));
  return { id, name, roomId, placeId, computer, parts: parts.map(part) };
}
