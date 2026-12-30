// What an operation does, in the words that a person reads: the push and the bell of the Worker, Activity and every
// request screen take them from here. Details keep the exact operation and its input.
// Free of `effect`: the UI imports it.
import type { BuiltinName } from "./builtin-client.ts";
import type { JobKind } from "./jobs.ts";

/**
 * What somebody wants to do and what they did, each before the name of a card or a Room. `into`: the same for a target
 * that only takes part, such as the machine of a deploy or the vault of a command.
 */
export type OpWords = readonly [want: string, did: string, into?: string];

const SETTINGS: OpWords = ["change the settings of", "changed the settings of"];
const DEPLOY: OpWords = ["deploy", "deployed", "deploy an app to"];
const REMOVE: OpWords = ["take down", "took down"];
const RESTART: OpWords = ["restart", "restarted"];
const ROLL_BACK: OpWords = ["roll back", "rolled back"];
const BACK_UP: OpWords = ["back up", "backed up"];
const RESTORE: OpWords = ["restore", "restored"];
const VALUES: OpWords = ["change the values in", "changed the values in"];
const READ_VALUES: OpWords = ["read the values in", "read the values in"];
const CONNECT: OpWords = ["connect to", "connected to"];
const PORT: OpWords = ["open a port of", "opened a port of"];
const LOGS: OpWords = ["read the logs of", "read the logs of"];
const STATUS: OpWords = ["read the status of", "read the status of"];
const DATA: OpWords = ["change the data of", "changed the data of"];
const READ_DATA: OpWords = ["read the data of", "read the data of"];
const COMMAND: OpWords = ["run a command on", "ran a command on", "run a command with the values in"];
const ACTION: OpWords = ["run an Action on", "ran an Action on", "run an Action with the values in"];
const JOBS: OpWords = ["read the Jobs of", "read the Jobs of"];
const FILES: OpWords = ["delete files of", "deleted files of"];
const SEND: OpWords = ["send a file to", "sent a file to"];
const CHECK_RUN: OpWords = ["set a check on GitHub for", "set a check on GitHub for"];
const REPO: OpWords = ["look up a repository through", "looked up a repository through"];
const PREVIEW: OpWords = ["deploy a preview of", "deployed a preview of", "deploy a preview to"];
const DEVICE: OpWords = ["remove a device from", "removed a device from"];

/** Nobody is asked for these, so no page ever says them. Every other operation needs words, or it does not compile. */
type NoRequest =
  // The app or the page that sends them checks its person by itself.
  | `client.${"propose" | "status" | "disconnect" | "review" | "preview" | "revoke"}`
  | `ask.${"answer" | "cancel" | "read"}`
  | "command.status"
  | "copies.returned"
  | "state.access"
  | "state.readiness"
  // A machine reports with these.
  | `deliveries.${"claim" | "heartbeat" | "credentials" | "report" | "stopped" | "complete"}`
  | "deliveries.replay"
  | "events.publish"
  // Their request is the one of `release.deploy`, which they only continue.
  | `release.${"activate" | "bundle" | "cancel" | "inspect" | "missing" | "revise" | "upload"}`;
/** Rights that a share can name, and an operation from before that History still holds. */
type NoOperation = `screen.${"read" | "arrange"}` | "events.run" | "compose.deploy";

/** By operation for a request or a change, and by kind for a Job. */
export const OP_WORDS: Readonly<Record<string, OpWords>> = {
  deploy: DEPLOY,
  "screen.read": ["see what is open and selected on", "looked at"],
  "screen.arrange": ["place the tiles of", "placed the tiles of"],
  "screen.open": ["open something in front of you on", "opened something on"],
  "screen.open_any": ["open something in front of anybody on", "opened something in front of somebody on"],
  "screen.select": ["select cards on", "selected cards on"],
  "screen.search": ["search on", "searched on"],
  "compose.deploy": DEPLOY,
  "cf-app.deploy": DEPLOY,
  "cf-app.assets_upload": DEPLOY,
  "release.deploy": DEPLOY,
  "deploy.start": DEPLOY,
  "deploy.ensure_card": DEPLOY,
  "deploy.redeploy": ["redeploy", "redeployed"],
  "deploy.preview_ensure": PREVIEW,
  "deploy.preview_remove": ["remove the preview of", "removed the preview of"],
  "deploy.recipe_save": ["save the recipe of", "saved the recipe of", "save the recipe of"],
  "deploy.ask_again": ["let a repository ask again in", "let a repository ask again in"],
  "service.apply": DEPLOY,
  "service.publish": DEPLOY,
  "github.rerun_on_allow": DEPLOY,
  teardown: REMOVE,
  "compose.remove": REMOVE,
  "cf-app.teardown": REMOVE,
  "service.remove": REMOVE,
  "site.remove": REMOVE,
  "localhost.stop": ["take down", "took down"],
  restart: RESTART,
  "compose.restart": RESTART,
  rollback: ROLL_BACK,
  "compose.rollback": ROLL_BACK,
  "site.rollback": ROLL_BACK,
  backup: BACK_UP,
  "backup.run": BACK_UP,
  "backup.list": ["read the backups of", "read the backups of"],
  restore: RESTORE,
  "backup.restore": RESTORE,
  "service.start": ["start", "started"],
  "service.stop": ["stop", "stopped"],
  "service.status": STATUS,
  "service.logs": LOGS,
  "compose.logs": LOGS,
  "compose.stats": ["read the metrics of", "read the metrics of"],
  "place.stats": ["read the metrics of", "read the metrics of"],
  "secrets.list": ["list the keys of", "listed the keys of"],
  "secrets.names": ["list the keys of", "listed the keys of"],
  "deploy.context": ["read the recipe of", "read the recipe of"],
  "deploy.recipe_list": ["read the recipe of", "read the recipe of"],
  "deploy.recipe_read": ["read the recipe of", "read the recipe of"],
  "compose.logs_live": LOGS,
  "cf-app.logs": LOGS,
  "cf-app.logs_live": LOGS,
  "exec.run": COMMAND,
  // No operation: the right that a machine needs to run the commands and functions of subscriptions.
  "events.run": ["run commands for events on", "ran a command for an event on"],
  "exec.ssh": ["open a terminal on", "opened a terminal on"],
  "exec.forward": PORT,
  "exec.ssh_key": ["use an SSH key of", "used an SSH key of"],
  action: ACTION,
  "action.run": ACTION,
  "jobs.list": JOBS,
  "jobs.get": JOBS,
  "jobs.output": JOBS,
  "jobs.attach": ["join a running Job on", "joined a running Job on"],
  "jobs.stop": ["stop a Job on", "stopped a Job on"],
  "localhost.share": ["share a local port of", "shared a local port of"],
  "ports.open_door": PORT,
  "ports.set": PORT,
  "ports.remove": ["close a port of", "closed a port of"],
  "ports.connect": CONNECT,
  session: CONNECT,
  "beam.send": SEND,
  "files.drop_offline": SEND,
  "files.delete": FILES,
  "ssh-agent.identities": ["read the SSH keys of", "read the SSH keys of"],
  "ssh-agent.sign": ["sign with an SSH key of", "signed with an SSH key of"],
  "clipboard.write": ["write to the clipboard of", "wrote to the clipboard of"],
  "clipboard.read": ["read the clipboard of", "read the clipboard of"],
  "clipboard.clear": ["clear the clipboard of", "cleared the clipboard of"],
  "values.set": VALUES,
  "values.delete": VALUES,
  "secrets.set": VALUES,
  "secrets.delete": VALUES,
  "stores.set_bindings": ["change which values go to", "changed which values go to"],
  "values.read": READ_VALUES,
  "secrets.read": READ_VALUES,
  "secrets.inject": READ_VALUES,
  "stores.env": READ_VALUES,
  "stores.check": ["check the values for", "checked the values for"],
  "stores.consumers": ["see which apps use the values in", "saw which apps use the values in"],
  "state.read": ["see", "looked at"],
  "card.create": ["create a card in", "created a card in", "create a card on"],
  "card.set_data": ["edit", "edited"],
  "card.stage_icon": ["upload an icon for", "uploaded an icon for"],
  "card.move": ["move", "moved", "move a card to"],
  "card.delete": ["delete", "deleted"],
  "card.set_place": ["move", "moved", "move a card to"],
  "card.look": ["look inside", "looked inside"],
  "card.look_end": ["end a look inside", "ended a look inside"],
  "card.set_tags": ["change the tags of", "changed the tags of"],
  "card.set_capability": SETTINGS,
  "card.remove_capability": SETTINGS,
  "routes.configure": ["change the addresses of", "changed the addresses of"],
  "actions.configure": SETTINGS,
  "actions.schedules": ["read the schedules of", "read the schedules of"],
  "actions.webhook_token": ["read the webhook key of", "read the webhook key of"],
  "proxy.configure": SETTINGS,
  "site.configure": SETTINGS,
  "place.set_ingress": SETTINGS,
  "place.set_mesh": SETTINGS,
  "place.set_local_network": SETTINGS,
  "place.set_build_cache": SETTINGS,
  "place.update": ["close what is open for the update of", "closed what was open for the update of"],
  "site.releases": ["read the versions of", "read the versions of"],
  "site.time": ["see how far back the data goes of", "saw how far back the data goes of"],
  "site.go_back": ["go back in time with the data of", "went back in time with the data of"],
  "site.undo_go_back": ["undo going back in time with", "undid going back in time with"],
  "site.visitors": ["see the visitors of", "saw the visitors of"],
  "site.block_visitor": ["block a visitor of", "blocked a visitor of"],
  "site.unblock_visitor": ["let a blocked visitor back into", "let a blocked visitor back into"],
  "site.approvals": ["see who approved the hooks of", "saw who approved the hooks of"],
  "site.deliveries": ["read the hook calls of", "read the hook calls of"],
  "site.replay": ["repeat a hook call of", "repeated a hook call of"],
  "site.rows_list": READ_DATA,
  "site.sql": READ_DATA,
  "site.kv_get": READ_DATA,
  "site.uploads_stats": READ_DATA,
  "site.upload_add": ["store a file in", "stored a file in"],
  "site.upload_read": ["read a file of", "read a file of"],
  "site.export": ["export the data of", "exported the data of"],
  "site.import": ["replace the data of", "replaced the data of"],
  "site.rows_mutate": DATA,
  "site.kv_set": DATA,
  "site.kv_patch": DATA,
  "site.kv_delete": DATA,
  "proxy.issue_token": ["make a key for", "made a key for"],
  "proxy.revoke_token": ["end a key of", "ended a key of"],
  "proxy.list_tokens": ["list the keys of", "listed the keys of"],
  "github.link_repo": ["link a repository to", "linked a repository to", "link a repository to"],
  "github.mint_token": ["get a GitHub key for", "got a GitHub key for"],
  "github.set_check_run": CHECK_RUN,
  "github.dispatch": ["start a workflow of", "started a workflow of"],
  "github.delete_run_logs": ["delete workflow logs of", "deleted workflow logs of"],
  "github.resolve_repo": REPO,
  "client.grant": ["connect an app to", "connected an app to", "connect an app to"],
  "wire.set": ["share", "changed who can use", "share"],
  "wire.share": ["share", "shared", "add someone to"],
  "wire.delete": ["remove access to", "removed access to"],
  "room.create": ["create a Room in", "created a Room in"],
  "room.rename": ["rename", "renamed"],
  "room.delete": ["delete", "deleted"],
  "room.move": ["move", "moved", "move a Folder to"],
  "room.turn_into_room": ["make a Room of its own from", "made a Room of its own from", "add a Room to"],
  "organize.createRoomAndMove": ["create a Room in", "created a Room in", "create a Room with"],
  // On the card of a machine it connects that machine again.
  "machine.join": ["let another computer take over", "let another computer take over", "add a machine to"],
  "member.set": ["add or change a Member of", "added or changed a Member of"],
  "member.delete": ["remove a Member from", "removed a Member from"],
  "device.invite": ["add a device to", "added a device to"],
  "device.revoke": DEVICE,
  "copies.list": ["list the copies of", "listed the copies of"],
  "copies.make": ["make a copy of", "made a copy of"],
  "copies.read": ["download a copy of", "downloaded a copy of"],
  "copies.recovery_key": ["see the recovery key of", "saw the recovery key of"],
  "copies.machines": ["read which machine keeps the copies of", "read which machine keeps the copies of"],
  "copies.keep_on": ["choose the machine for the copies of", "chose the machine for the copies of"],
  "domains.list": ["list the domains of", "listed the domains of"],
  "domains.check": ["check a domain for", "checked a domain for"],
  "domains.add": ["add a domain to", "added a domain to"],
  "domains.remove": ["remove a domain from", "removed a domain from"],
  "storage.check": ["check the Site storage of", "checked the Site storage of"],
  "storage.create_bucket": ["create the storage bucket of", "created the storage bucket of"],
  "storage.test": ["test the Site storage of", "tested the Site storage of"],
  "diagnostics.set_plan": ["set the Cloudflare plan of", "set the Cloudflare plan of"],
  "diagnostics.set_history": ["change how long History stays in", "changed how long History stays in"],
  "identity.set": ["change how people approve in", "changed how people approve in"],
  "identity.status": ["read how people approve in", "read how people approve in"],
  "oauth.review": ["read what an app asks for in", "read what an app asked for in"],
  "oauth.grant": ["connect an app to", "connected an app to"],
  "oauth.deny": ["say no to an app for", "said no to an app for"],
  "oauth.list": ["list the connected apps of", "listed the connected apps of"],
  "oauth.disconnect": ["disconnect an app from", "disconnected an app from"],
  "oauth.set": ["choose whether apps connect to", "chose whether apps connect to"],
  "pause.set": ["pause or resume", "paused or resumed"],
  "change.undo": ["undo a change of", "undid a change of", "undo a change of"],
  "plugins.list": ["read the plugins of", "read the plugins of"],
  "diagnostics.read": ["look for problems in", "looked for problems in"],
  "subscriptions.create": ["set up automatic work for events of", "set up automatic work for events of"],
  "subscriptions.update": [
    "change the automatic work for events of",
    "changed the automatic work for events of",
  ],
  "subscriptions.replace": ["run its builds with", "changed its builds for events of"],
  "subscriptions.end": ["stop the automatic work for events of", "stopped the automatic work for events of"],
  "subscriptions.list": ["see what events start on", "saw what events start on"],
  "deliveries.list": ["see the runs that events started on", "saw the runs that events started on"],
  "deliveries.cancel": ["cancel a run that an event started on", "cancelled a run that an event started on"],
  "subscriptions.delete": ["end the automatic work for events of", "ended the automatic work for events of"],
} satisfies Record<Exclude<BuiltinName, NoRequest> | JobKind | NoOperation, OpWords>;

/**
 * What somebody can do who may call one of these as often as they like. The words of the operation do not say how far
 * that goes. `can`: before the name of its target. `also`: at the end of the sentence.
 */
type AnyOf = { readonly what: string; readonly can: string; readonly also?: string };
export const ANY_OF: Readonly<Record<string, AnyOf>> = {
  "exec.run": { what: "command", can: "run any command on" },
  "exec.ssh": { what: "command", can: "open a terminal and run any command on" },
  "jobs.attach": {
    what: "running Job",
    can: "join any running Job on",
    also: ", and type any command into an open terminal",
  },
  "actions.configure": { what: "command", can: "set up any command as an Action of" },
  "github.dispatch": {
    what: "workflow",
    can: "start any workflow of",
    also: ", on any branch and with any input",
  },
  "site.configure": {
    what: "setting",
    can: "change any setting of",
    also: ": who may read, add and upload there, and with it what strangers can start",
  },
} satisfies Partial<Record<BuiltinName, AnyOf>>;

/** For an operation of an outside plugin: its name never shows. */
const OTHER: OpWords = ["change", "changed"];

/** What a yes to a new app gives it outside of its own card, `app.run.<card>` and `app.keys.<card>` (kernel/app-rights.ts). */
const APP_RIGHTS: Readonly<Record<string, OpWords>> = {
  "app.run.": ["run the code of one app on", "ran the code of one app on"],
  // The machine was connected again since, so its next version asks.
  "app.before.": ["ask to run the code of one app on", "asked to run the code of one app on"],
  "app.keys.": ["give the builds of one app all keys of", "gave the builds of one app all keys of"],
};
/** Each Action is an operation of its own, `action.<name>`. */
export const opWords = (op: string): OpWords => {
  if (Object.hasOwn(OP_WORDS, op)) return OP_WORDS[op]!;
  if (op.startsWith("action.")) return ACTION;
  return Object.entries(APP_RIGHTS).find(([right]) => op.startsWith(right))?.[1] ?? OTHER;
};

const SHIPS: ReadonlySet<OpWords> = new Set([DEPLOY, PREVIEW, REMOVE, RESTART, ROLL_BACK]);
/** Whether it ships or removes an app. Its words say so, and each operation has some. */
export const shipsApp = (op: string): boolean => op.startsWith("deploy.") || SHIPS.has(opWords(op));

/** What came of a call, for whoever said yes to it: "Restarted Shop.". `job`: it goes on after the answer. */
export function doneWords(op: string, name: string, job: boolean): string {
  if (op.startsWith("action."))
    return `${job ? "Started" : "Ran"} the Action ${op.slice("action.".length)} on ${name}.`;
  const [want, did] = opWords(op);
  return job ? `Started to ${want} ${name}.` : `${did.charAt(0).toUpperCase()}${did.slice(1)} ${name}.`;
}

/** The card or Room that an approver answers for. */
export interface RequestTarget {
  readonly kind: "card" | "room";
  /** The operation acts on something else, and this only takes part, such as the machine of a deploy. */
  readonly part?: boolean | undefined;
  /** Several people decide. Such a change comes from the sharing editor and can also take access away. */
  readonly several?: boolean | undefined;
}

/**
 * What a share for one operation lets somebody do as often as they like, with a card or with all of a Room. It says how far
 * that goes: a share on a Room covers each card in it, now and later.
 */
export function mayDo(
  op: string,
  target: {
    readonly kind: "card" | "room";
    readonly name: string;
    /** It is the Room of all of kitshn. */
    readonly whole?: boolean;
  },
): string {
  const [want, , into] = opWords(op);
  const { can = want, also = "" } = Object.hasOwn(ANY_OF, op) ? ANY_OF[op]! : {};
  const does = op.startsWith("action.") ? `run the Action ${op.slice("action.".length)} on` : can;
  if (target.kind === "card") return `${does} ${target.name}${also}`;
  const shares = op.startsWith("wire.");
  if (target.whole) {
    if (op === "state.read") return "see every Room, card, person and share";
    if (!ON_ROOM.test(op)) return `${does} every card${also}`;
    return /create/.test(op)
      ? `${want} ${target.name}`
      : `${want} every Room and ${shares ? "card" : "Folder"}`;
  }
  if (ON_ROOM.test(op)) return `${want} ${target.name}, and each ${shares ? "card and " : ""}Folder in it`;
  return `${does} each card in ${target.name}${into === undefined ? "" : `, and ${into} it`}${also}`;
}

/** The same for one choice that covers several places, such as the Room that a card leaves and the one that it goes to. */
export function mayDoIn(
  op: string,
  on: readonly { readonly kind: "card" | "room"; readonly name: string }[],
): string {
  const names = (kind: "card" | "room") =>
    on
      .filter((each) => each.kind === kind)
      .map(({ name }) => name)
      .join(" and ");
  const [cards, rooms] = [names("card"), names("room")];
  if (op === "card.move" && on.length > 1 && rooms !== "")
    return cards === "" ? `move cards between ${rooms}` : `move ${cards} to ${rooms}`;
  return on.map((target) => mayDo(op, target)).join(", and ");
}

/** The operations that act on a Room itself. Every other one only puts something into the Room that it names. */
const ON_ROOM = /^(?:card\.create|organize|room|wire)\b/;

/** What a request wants, before the name of its target: `deploy`, or `deploy an app to` for the Room of a new app. */
export function wantWords(op: string, { kind, part, several }: RequestTarget): string {
  if (op === "wire.set" && several === true) return "change who can use";
  const [want, , into] = opWords(op);
  // Without words for its part, "use" is still true: the operation needs that card, and does not act on it.
  if (part === true) return into ?? "use";
  return kind === "room" && !ON_ROOM.test(op) ? (into ?? want) : want;
}
