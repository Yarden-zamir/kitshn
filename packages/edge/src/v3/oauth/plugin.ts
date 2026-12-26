// `oauth.*`: the consent page of an app, the list of connected apps, and the switch of an owner. The page decides
// nothing that a person could not do on the map: it makes ordinary Wires for a new Member.
import {
  APP_DAYS,
  APP_MODES,
  decides,
  evaluateRule,
  KITSHN_ROOM_ID,
  kernelOps,
  line,
  roomTarget,
  type AppReview,
  type CardId,
  type ConnectedApps,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import { ACCESS_WINDOW_MS } from "@kitshn/core/client";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { loadGraph, nameOf } from "../kernel/graph.ts";
import { pauseModeOf } from "../kernel/op.ts";
import { oauthMember } from "../kernel/oauth-members.ts";
import { shownGraph } from "../kernel/shown-members.ts";
import { holdsTopRoom } from "../kernel/top-room.ts";
import { callOp, PluginError, stillAllowed, type OpContext, type Plugin } from "../plugins/contract.ts";
import {
  APPS_KEY,
  connectedBefore,
  appsOn,
  connectionOfMember,
  disconnectApp,
  endAllConnections,
  MAX_APPS,
  requestOf,
  type AppConnections,
  type ConnectionRow,
  type RequestRow,
} from "./connections.ts";
import { appKeeps, appWires, DAY_MS, everyoneSees, mayGive, offeredCards, personOf } from "./consent.ts";
import { encodePatch } from "../kernel/changes.ts";
import { hostOf } from "./asking.ts";
import { isThisComputer } from "./registration.ts";

const { cardId: CardIdSchema } = kernelOps["card.move"].input.fields;
const { memberId: MemberIdSchema } = kernelOps["member.delete"].input.fields;
const RequestId = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/));
const Days = Schema.Literals(APP_DAYS);
const ByMode = Schema.Struct({ see: Schema.Array(Days), ask: Schema.Array(Days) });

const Review = Schema.Struct({
  requestId: RequestId,
  state: Schema.Literals(["pending", "approved", "denied", "expired"]),
  clientName: Schema.String,
  returnHost: Schema.String,
  thisComputer: Schema.Boolean,
  paused: Schema.Boolean,
  expiresAt: Schema.Int,
  cards: Schema.Array(
    Schema.Struct({
      cardId: CardIdSchema,
      name: Schema.String,
      roomName: Schema.String,
      days: ByMode,
      others: Schema.Boolean,
    }),
  ),
  everyoneSees: Schema.Int,
  person: Schema.Struct({ name: Schema.String, address: Schema.String }),
  keeps: Schema.NullOr(
    Schema.Struct({
      names: Schema.Array(Schema.String),
      more: Schema.Int,
      until: Schema.NullOr(Schema.Int),
      asks: Schema.Boolean,
      ended: Schema.NullOr(Schema.Literals(["twice", "over"])),
    }),
  ),
  namesake: Schema.NullOr(Schema.String),
});

const App = Schema.Struct({
  memberId: MemberIdSchema,
  name: Schema.String,
  host: Schema.NullOr(Schema.String),
  connectedBy: Schema.String,
  cards: Schema.Int,
  rooms: Schema.Int,
  since: Schema.Int,
  endsAt: Schema.Int,
  lastUsedAt: Schema.NullOr(Schema.Int),
  ended: Schema.NullOr(Schema.String),
});

export interface OAuthSource {
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  readonly connections: AppConnections;
  /** Why apps cannot connect to this kitshn at all, or null. */
  problem(): string | null;
  /** What an owner reads while Cloudflare is not as they want it. null: it is. */
  waits(): string | null;
  /** Whether several people together decide about a share of this card (combined approvals). */
  several(person: MemberId, now: number): (cardId: CardId) => boolean;
  /** The map or the switch changed. */
  changed(changeId: import("@kitshn/core").ChangeId | null): void;
}

const gone = () => new PluginError("not-found", "No such request of an app. Start again in the app.");
const NEEDS_NO_PAGE = "A person decides on the consent page itself, or ends what they connected.";

export function oauthPlugin(source: OAuthSource): Plugin {
  const { sql } = source.storage;
  /** The request of the person who calls. Anybody else reads that there is none. */
  const own = ({ caller }: OpContext, id: string): RequestRow => {
    const row = requestOf(sql, id);
    if (row === null || row.initiator_id !== caller.memberId || caller.preview) throw gone();
    return row;
  };
  const manages = (graph: Graph, { caller, now }: OpContext) =>
    evaluateRule(
      graph,
      {
        caller: caller.memberId,
        passkey: caller.passkey === true,
        requirements: [{ ...roomTarget(KITSHN_ROOM_ID), level: "control", op: "member.delete" }],
      },
      now,
    ).verdict === "run";
  const reach = (graph: Graph, memberId: MemberId) => {
    const targets = (kind: "card" | "room") =>
      new Set(
        [...graph.wires.values()].flatMap((wire) =>
          wire.who === memberId && wire.targetKind === kind ? [wire.targetId] : [],
        ),
      ).size;
    return { cards: targets("card"), rooms: targets("room") };
  };
  const keeps = (graph: Graph, row: RequestRow, now: number) => {
    const known = connectedBefore(sql, row);
    if (!known?.member_id) return null;
    const ended =
      known.state === "connected" && known.expires_at > now
        ? null
        : (known.ended_reason ?? "").endsWith(" twice")
          ? ("twice" as const)
          : ("over" as const);
    return { ...appKeeps(graph, known.member_id, row.initiator_id, now), ended };
  };
  /** The page cannot say who is behind a name, only that this person knows another app by it. */
  const namesake = (row: RequestRow) => {
    const said = (name: string) => name.normalize("NFKC").trim().toLowerCase();
    const other = live().find(
      (each) =>
        each.granted_by === row.initiator_id &&
        each.client_id !== row.client_id &&
        said(each.client_name) === said(row.client_name),
    );
    return other === undefined ? null : (hostOf(other.redirect_host) ?? "this computer");
  };
  const paused = () => pauseModeOf(sql) !== "off";
  const live = () =>
    sql
      .exec<ConnectionRow>(
        "SELECT * FROM oauth_connections WHERE member_id IS NOT NULL ORDER BY created_at DESC",
      )
      .toArray();

  return {
    kind: "oauth",
    ops: {
      review: callOp({
        description:
          "Read what an app asks for before you connect it. Only the person who started it reads it.",
        input: Schema.Struct({ requestId: RequestId }),
        output: Review,
        level: "view",
        read: "caller",
        requires: () => [],
        async run(context, { requestId }): Promise<AppReview> {
          const row = own(context, requestId);
          const { now } = context;
          const graph = loadGraph(sql);
          const { initiator_id: person, status } = row;
          const pending = status === "proposed" && row.expires_at > now && appsOn(sql);
          const url = new URL(row.redirect_uri);
          return {
            requestId,
            state: pending
              ? ("pending" as const)
              : status === "denied"
                ? ("denied" as const)
                : status === "completed" || (status === "code_issued" && row.expires_at > now)
                  ? ("approved" as const)
                  : ("expired" as const),
            clientName: row.client_name,
            returnHost: url.host,
            thisComputer: isThisComputer(url),
            paused: paused(),
            expiresAt: row.expires_at,
            cards: pending ? offeredCards(graph, person, now, source.several(person, now)) : [],
            everyoneSees: pending ? everyoneSees(graph, now) : 0,
            person: personOf(graph, person),
            keeps: pending ? keeps(graph, row, now) : null,
            namesake: pending ? namesake(row) : null,
          };
        },
      }),
      grant: callOp({
        description:
          "Connect the app of a request with the cards, the choice and the days that its person picked. The answer is the address that takes the browser back to the app.",
        input: Schema.Struct({
          requestId: RequestId,
          cardIds: Schema.Array(CardIdSchema).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(100),
            Schema.isUnique(),
          ),
          mode: Schema.Literals(APP_MODES),
          days: Days,
        }),
        output: Schema.Struct({ returnUrl: Schema.String }),
        level: "control",
        gate: "handler",
        inPerson: true,
        ownScreen: NEEDS_NO_PAGE,
        requires: () => [],
        async run(context, { requestId, cardIds, mode, days }) {
          const { caller, now } = context;
          const row = own(context, requestId);
          if (!appsOn(sql)) throw new PluginError("refused", "An owner turned connected apps off.");
          if (paused()) throw new PluginError("paused", "kitshn is paused, so no app connects now.");
          // The passkey login of a terminal counts, because its person confirmed there what this computer can do with it.
          // What they verified for a request of a program does not.
          if (caller.passkey !== true || caller.lately || now - (caller.passkeyAt ?? 0) > ACCESS_WINDOW_MS)
            throw new PluginError("passkey", "Confirm with your passkey.");
          const person = caller.memberId;
          const choice = { cardIds, mode, endsAt: now + days * DAY_MS };
          const giving = mayGive(loadGraph(sql), person, appWires(choice, person), true, now);
          if (giving === "others")
            throw new PluginError(
              "refused",
              "Other people decide about one of these cards too. Choose others.",
            );
          if (giving === "no")
            throw new PluginError(
              "refused",
              "You cannot share one of these cards for that long. Choose again.",
            );
          if (
            live().filter((each) => each.granted_by === person && each.state === "connected").length >=
            MAX_APPS
          )
            throw new PluginError("refused", `You have ${MAX_APPS} connected apps. Disconnect one first.`);
          const provedAt = caller.passkeyAt ?? now;
          const returnUrl = await source.connections.approve(
            row.id,
            choice,
            provedAt,
            {
              ...(caller.login && { login: caller.login.login }),
              ...(caller.signIn !== undefined && { signIn: caller.signIn }),
            },
            now,
            () => stillAllowed(context),
          );
          if (returnUrl === null) throw gone();
          return { returnUrl };
        },
      }),
      deny: callOp({
        description: "Say no to an app that asks to connect. The answer takes the browser back to the app.",
        input: Schema.Struct({ requestId: RequestId }),
        output: Schema.Struct({ returnUrl: Schema.String }),
        level: "control",
        gate: "handler",
        ownScreen: NEEDS_NO_PAGE,
        requires: () => [],
        async run(context, { requestId }) {
          const returnUrl = source.connections.deny(own(context, requestId).id, context.now);
          if (returnUrl === null) throw gone();
          return { returnUrl };
        },
      }),
      list: callOp({
        description:
          "List the apps that you connected, or all of them if you manage Members. What an app may do stands in its Wires.",
        input: Schema.Struct({}),
        output: Schema.Struct({
          enabled: Schema.Boolean,
          canSwitch: Schema.Boolean,
          address: Schema.NullOr(Schema.String),
          waits: Schema.NullOr(Schema.String),
          apps: Schema.Array(App),
        }),
        level: "view",
        read: "caller",
        requires: () => [],
        async run(context): Promise<ConnectedApps> {
          const { caller, now } = context;
          const graph = loadGraph(sql);
          const shown = shownGraph(graph, caller.memberId, now);
          const all = holdsTopRoom(graph, caller.memberId, "member.delete", now);
          const enabled = appsOn(sql);
          const canSwitch = holdsTopRoom(graph, caller.memberId, "oauth.set", now);
          return {
            enabled,
            canSwitch,
            address: enabled ? source.connections.address() : null,
            // It can name other applications of the account.
            waits: canSwitch ? source.waits() : null,
            apps: live()
              .filter((row) => all || row.granted_by === caller.memberId)
              .map((row) => ({
                memberId: row.member_id!,
                name: nameOf(shown, row.member_id!),
                host: hostOf(row.redirect_host),
                connectedBy: nameOf(shown, row.granted_by),
                ...reach(graph, row.member_id!),
                since: row.created_at,
                endsAt: row.expires_at,
                lastUsedAt: row.last_used_at,
                ended: row.state === "connected" && row.expires_at > now ? null : endedText(row),
              })),
          };
        },
      }),
      disconnect: callOp({
        description:
          "Disconnect an app that you connected, or any app if you manage Members. It loses its access at once and for good.",
        input: Schema.Struct({ memberId: MemberIdSchema }),
        output: Schema.Struct({ changeId: Schema.String }),
        level: "control",
        gate: "handler",
        ownScreen: NEEDS_NO_PAGE,
        lowersAccess: true,
        requires: () => [],
        async run(context, { memberId }) {
          const { caller, now } = context;
          const graph = loadGraph(sql);
          const row = connectionOfMember(sql, memberId);
          const mine = row !== null && row.granted_by === caller.memberId && !caller.preview;
          if (!oauthMember(graph, memberId) || !(mine || manages(graph, context)))
            throw new PluginError("not-found", `No connected app ${memberId}.`);
          const changeId = disconnectApp(source.storage, memberId, caller.memberId, now);
          source.changed(changeId);
          return { changeId };
        },
      }),
      set: callOp({
        description:
          "Let apps connect to this kitshn with OAuth, or turn that off. Turning it on opens six addresses to the internet without a login. Turning it off ends the connection of every app.",
        input: Schema.Struct({ enabled: Schema.Boolean }),
        output: Schema.Struct({ enabled: Schema.Boolean }),
        level: "control",
        lowersAccess: true,
        requires: () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "control" }],
        ask: { text: "set connected apps to {enabled}" },
        headline: ({ enabled }) =>
          enabled ? "Let apps connect to this kitshn" : "Turn off connected apps and end their connections",
        shows: { enabled: decides.when("Lets apps connect.", "Ends the connection of every app.") },
        after: ({ enabled }) =>
          enabled
            ? { undo: "call", access: null }
            : { undo: { lost: "Every app has to connect again." }, access: null },
        oneTimeReview: ({ enabled }) =>
          enabled
            ? [
                line.open("Six addresses of this kitshn answer everybody on the internet, without a login."),
                line.change(
                  "Each person can connect apps, and gives them only what they may share themselves.",
                ),
              ]
            : [line.final("Every connected app stops now.")],
        // Whoever opens an address to the internet is a person who is there.
        personPasskey: ({ enabled }) => enabled,
        beforeAsk({ enabled }) {
          const problem = enabled ? source.problem() : null;
          if (problem !== null) throw new PluginError("refused", problem);
        },
        async run({ caller, now }, { enabled }) {
          if (enabled && paused()) throw new PluginError("paused", "Resume kitshn first.");
          const by = caller.memberId;
          source.storage.transactionSync(() => {
            if (enabled !== appsOn(sql))
              store.addChange(sql, {
                at: now,
                member: by,
                summary: `oauth.set ${enabled ? "on" : "off"}`,
                patch: encodePatch([]),
                undoes: null,
                undoBlocked: "Change it in Settings, under Connected apps.",
              });
            if (enabled) store.putMeta(sql, APPS_KEY, "on");
            else {
              sql.exec("DELETE FROM meta WHERE key = ?", APPS_KEY);
              endAllConnections(sql, "turned off", now);
            }
          });
          source.changed(null);
          return { enabled };
        },
      }),
    },
  };
}

const ENDS: Readonly<Record<string, string>> = {
  "code twice": "Its code came twice, so somebody else may have it. Connect it again.",
  "renewal twice": "One of its tokens came twice, so somebody else may have it. Connect it again.",
  "signed out everywhere": "Somebody signed out everywhere. Connect it again.",
  "turned off": "An owner turned connected apps off meanwhile. Connect it again.",
};
const endedText = ({ ended_reason: reason }: ConnectionRow) =>
  ENDS[reason ?? ""] ?? "Its time is over. Connect it again to go on.";
