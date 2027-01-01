// The answers of the read ops and routes that agents, the CLI and the UI read: `plugins.list` (`GET /api/plugins`),
// `state.read`, `diagnostics.read` and `GET /api/cards/<cardId>/meta`. Pure, so the daemon CLI and the UI import the
// types without the Worker.
import type { HistoryKept } from "@kitshn/core/history";
import {
  CARD_TAGS,
  LEVELS,
  LINK_RELATIONS,
  LOCAL_ROUTE_STATES,
  OPEN_WORK,
  PAUSE_MODES,
  PROBLEM_EFFECTS,
  UPDATE_WAITS,
  VERIFIERS,
  type CardId,
  type CardLook,
  type CopiesProblem,
  type RoomId,
} from "@kitshn/core/client";
import { NextStepSchema } from "@kitshn/core";
import { Schema } from "effect";
import { KEY_STATUSES, KEY_VIA } from "../../../../kitshn/src/v3/env-rules.ts";
import { TunnelSample, DropAccept, IntegrationPresentation } from "../../../../daemon/src/v3/protocol.ts";

const Level = Schema.Literals(LEVELS);
const OpListing = Schema.Struct({
  name: Schema.String,
  /** null: the kernel gates the op by a record outside the graph (an Ask). */
  level: Schema.NullOr(Level),
  /** `session`: a machine op that answers a Pass for a Session (section 3). No op streams through the Worker. */
  mode: Schema.Literals(["call", "session"]),
});
export const EdgePlugin = Schema.Struct({
  name: Schema.String,
  scope: Schema.Literal("edge"),
  enabled: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
  /** The card looks (`cardLook`) whose cards the plugin serves. */
  looks: Schema.Array(Schema.String),
  ops: Schema.Array(OpListing),
});
const Protocol = Schema.Literals(["v3", "legacy", "offline"]);
const MachinePlugin = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  scope: Schema.Literals(["builtin", "external"]),
  presentation: Schema.optionalKey(IntegrationPresentation),
  ops: Schema.Array(OpListing),
  /** What the plugin takes when a person drops it on the map. Only an external plugin that declares it has it. */
  accepts: Schema.optionalKey(Schema.Array(DropAccept)),
});
export const MachineInfo = Schema.Struct({
  checkAllowed: Schema.optionalKey(Schema.Boolean),
  /** Whether a Session of this caller goes straight to the machine, or why not. Never where the machine is. */
  localRoute: Schema.optionalKey(Schema.Literals(LOCAL_ROUTE_STATES)),
  /** The machine is connected, and kitshn still makes the address of its Sessions at Cloudflare. */
  opening: Schema.optionalKey(Schema.Boolean),
  connection: Schema.optionalKey(
    Schema.Struct({
      agent: Schema.Literals(["connected", "legacy", "disconnected"]),
      generation: Schema.NullOr(Schema.String),
      lastSeen: Schema.NullOr(Schema.Number),
      tunnel: Schema.NullOr(
        Schema.Struct({
          ...TunnelSample.fields,
          singleSince: Schema.optionalKey(Schema.Number),
          large: Schema.optionalKey(
            Schema.Struct({
              lostSince: Schema.optionalKey(Schema.Number),
              changedAt: Schema.optionalKey(Schema.Number),
            }),
          ),
        }),
      ),
      tunnelAgeMs: Schema.optionalKey(Schema.Number),
      checkAllowed: Schema.optionalKey(Schema.Boolean),
      /** Why a connected machine still runs an older version. */
      update: Schema.optionalKey(
        Schema.Struct({
          why: Schema.Literals(UPDATE_WAITS),
          since: Schema.NullOr(Schema.Number),
          count: Schema.Int,
          takesRuns: Schema.optionalKey(Schema.Boolean),
          open: Schema.Array(
            Schema.Struct({
              jobId: Schema.String,
              what: Schema.NullOr(Schema.Literals(OPEN_WORK)),
              run: Schema.optionalKey(Schema.Literal(true)),
              who: Schema.NullOr(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
  placeId: Schema.String,
  name: Schema.String,
  connected: Schema.Boolean,
  protocol: Protocol,
  version: Schema.NullOr(Schema.String),
  /**
   * The platform and architecture of the connected daemon (`win32 x64`), or null when none is connected. Optional: an
   * older Worker sends none, and the CLI decodes `state.read` with this schema.
   */
  os: Schema.optionalKey(Schema.NullOr(Schema.String)),
  plugins: Schema.Array(MachinePlugin),
});
const Runtime = Schema.Struct({
  version: Schema.NullOr(Schema.String),
  host: Schema.NullOr(Schema.String),
  zone: Schema.NullOr(Schema.String),
  reconcileEnabled: Schema.Boolean,
  daemonUpgradeEnabled: Schema.Boolean,
  storesConfigured: Schema.Boolean,
  backupConfigured: Schema.Boolean,
  /** The `github` plugin is on: a GitHub App and at least one trusted owner id. */
  githubAppConfigured: Schema.Boolean,
  cloudflareApiConfigured: Schema.Boolean,
  connectedMachines: Schema.Number,
  totalMachines: Schema.Number,
});
/** `GET /api/installation`: what Settings says about this installation beyond its flags. */
export interface InstallationRead {
  /** The version that runs; null on a Worker that does not know it. */
  readonly version: string | null;
  /** The newest supported version; null when GitHub did not answer. */
  readonly newest: string | null;
  /** The version that runs is a newer build than that one. */
  readonly ahead: boolean;
  /** Each app of the daily backup with its last good one. `at` null: it has none. Empty: nothing to back up. */
  readonly backups: readonly { readonly cardId: string; readonly at: number | null }[];
  /**
   * What the GitHub App lacks for the subscriptions to its events (kernel/github-hook.ts). `text` ends before the link
   * to `url`, the page of GitHub where a person repairs it. null: there is no page, and `text` is whole.
   */
  readonly github: readonly { readonly text: string; readonly url: string | null }[];
  /** How long kitshn keeps History, how many changes it has now, and the size of its whole database. */
  readonly history: { readonly kept: HistoryKept; readonly changes: number; readonly bytes: number };
  /** Who goes on calling with a program that is older than this kitshn, for more than a day (kernel/outdated-calls.ts). */
  readonly oldPrograms: readonly {
    readonly memberId: string;
    readonly program: "cli" | "desktop";
    readonly at: number;
  }[];
  /** Why no passkey counts now, and what an owner does about it. */
  readonly passkeyLogin: { readonly text: string; readonly at: "account" | "token" | "app" | "setup" } | null;
  /**
   * Why somebody who needs a passkey cannot register one in the App Launcher. `foreign`: it is not of kitshn, and lacks the
   * policy `policy`. `again`: somebody took it away, and kitshn turned it on again. null: it is as it has to be.
   */
  readonly enrollment: { readonly state: "foreign" | "again"; readonly policy: string } | null;
  /** The shares that gave nothing until kitshn changed over to combined approvals, for four weeks. */
  readonly sharesSinceMove: readonly string[];
  /** Every full control of kitshn asks for a passkey, so a broken passkey login leaves nobody who can change it. */
  readonly passkeyOnly: boolean;
  /** The address from before a move, and the last call to it. null: there is none, or nobody called since kitshn counts. */
  readonly oldAddress: { readonly host: string; readonly usedAt: number | null } | null;
  /** The copies of kitshn itself (kernel/copies.ts). */
  readonly copies: {
    /** What this installation lacks to keep copies, or null. */
    readonly missing: "storage" | "recovery-key" | null;
    /** The last one that reached the storage. `unknown`: entries that this version does not know, so it left them out. */
    readonly last: {
      readonly at: number;
      readonly bytes: number;
      readonly unknown: readonly string[];
    } | null;
    /** Why a later one did not. `beforeUpdate`: the data has a new form since, and no copy holds the old one. */
    readonly problem: {
      readonly at: number;
      /** The first failure since the last copy that worked. `last` can be older: a day without a change makes none. */
      readonly since: number;
      readonly beforeUpdate: boolean;
      readonly message: string;
    } | null;
    /** Whether an owner ever looked at the recovery key. Without it, no secret comes back. */
    readonly keySeen: boolean;
    /** The machine that also keeps them, or null when no owner chose one. */
    readonly machine: {
      /** null: the machine was removed. */
      readonly cardId: string | null;
      readonly name: string | null;
      readonly online: boolean;
      /** Whether it looked for copies since kitshn last told it about one. */
      readonly looked: boolean;
      /** When kitshn made the newest copy there. null: none that kitshn knows of. */
      readonly newest: number | null;
      /** The folder of the copies there, as the machine names it. */
      readonly folder: string | null;
      /** When kitshn made the oldest copy that the machine still lacks and that is newer than each one there. */
      readonly lacksSince: number | null;
      /** Why the newest one is not there, or null. */
      readonly problem: CopiesProblem | null;
    } | null;
  };
}
const CardName = { cardId: Schema.String, name: Schema.String };
/** The answer of `copies.returned`. `ReturnedCopy` of the core says what each field means. */
export const ReturnedCopyView = Schema.Struct({
  madeAt: Schema.Number,
  returnedAt: Schema.Number,
  from: Schema.Struct({ address: Schema.String, sameAccount: Schema.Boolean }),
  checked: Schema.Boolean,
  before: Schema.NullOr(Schema.String),
  owners: Schema.Array(
    Schema.Struct({ memberId: Schema.String, email: Schema.String, added: Schema.Boolean }),
  ),
  members: Schema.Array(
    Schema.Struct({
      memberId: Schema.String,
      name: Schema.String,
      kind: Schema.Literals(["person", "agent", "machine", "repository", "token"]),
      email: Schema.NullOr(Schema.String),
      machineId: Schema.NullOr(Schema.String),
      fullControl: Schema.Literals(["yes", "asks", "no"]),
    }),
  ),
  machines: Schema.Array(
    Schema.Struct({
      ...CardName,
      state: Schema.Literals(["connected", "waiting", "connect-again"]),
      sshAgain: Schema.Boolean,
    }),
  ),
  webhooks: Schema.Array(Schema.Struct({ ...CardName, action: Schema.String, title: Schema.String })),
  keySeen: Schema.Boolean,
  secrets: Schema.Array(Schema.Struct({ ...CardName, keys: Schema.Array(Schema.String) })),
  sites: Schema.Array(Schema.Struct(CardName)),
  addresses: Schema.Struct({
    state: Schema.Literals(["closed", "closing", "unmanaged"]),
    unknown: Schema.Array(Schema.String),
  }),
});
export const PluginsList = Schema.Struct({
  edgePlugins: Schema.Array(EdgePlugin),
  machines: Schema.Array(MachineInfo),
  runtime: Runtime,
});
export type PluginsList = typeof PluginsList.Type;

// Extended readers display the complete conjunction. Legacy flags remain for
// the map's scope index and cannot authorize execution.
export const PolicyFields = {
  requirements: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("approval"),
          memberId: Schema.String,
          self: Schema.Boolean,
        }),
        Schema.Struct({ kind: Schema.Literal("page") }),
        Schema.Struct({
          kind: Schema.Literal("verification"),
          methods: Schema.Array(Schema.String),
          maxAgeMs: Schema.NullOr(Schema.Number),
        }),
        Schema.Struct({
          kind: Schema.Literal("signed-check"),
          predicate: Schema.String,
          subject: Schema.String,
          parameters: Schema.Record(Schema.String, Schema.String),
          issuers: Schema.Array(Schema.String),
        }),
      ]),
    ),
  ),
  defaultAgeMs: Schema.optionalKey(Schema.Number),
};
/** false: the approver never approves their own request. An older kitshn does not say it. */
export const OwnRequests = Schema.optionalKey(Schema.Literal(false));
export const WireView = Schema.Struct({
  ...PolicyFields,
  id: Schema.String,
  targetKind: Schema.Literals(["room", "card"]),
  targetId: Schema.String,
  who: Schema.String,
  whoName: Schema.String,
  level: Level,
  ops: Schema.NullOr(Schema.Array(Schema.String)),
  needsPasskey: Schema.Boolean,
  asks: Schema.NullOr(Schema.String),
  self: OwnRequests,
  endsAt: Schema.NullOr(Schema.Number),
});
const GrantView = Schema.Struct({
  ...PolicyFields,
  leafId: Schema.String,
  name: Schema.String,
  verifier: Schema.Literals(VERIFIERS),
  level: Level,
  ops: Schema.NullOr(Schema.Array(Schema.String)),
  needsPasskey: Schema.Boolean,
  asks: Schema.NullOr(Schema.String),
  self: OwnRequests,
  endsAt: Schema.NullOr(Schema.Number),
  wireId: Schema.String,
  /** `room:<id>` or `card:<id>`: where the Wire of the grant sits. */
  on: Schema.String,
});
export const CardStatusView = Schema.Struct({
  status: Schema.String,
  facts: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  /** The config of the card does not decode for its plugin. */
  problem: Schema.optionalKey(Schema.String),
});
const JsonObject = Schema.Record(Schema.String, Schema.Json);
export const CapabilityView = Schema.Struct({
  version: Schema.Number,
  config: JsonObject,
  grantedBy: Schema.NullOr(Schema.String),
});
export const CardView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  icon: Schema.NullOr(Schema.String),
  notes: Schema.String,
  /** What the map shows for the card (`cardLook`): a workload driver, `place`, `vault`, `external:<plugin>`, ... */
  look: Schema.String,
  roomId: Schema.String,
  placeId: Schema.NullOr(Schema.String),
  ingress: Schema.optionalKey(Schema.Literals(["lan", "tunnel"])),
  /** Anyone gets `view`: a full-level `everyone` Wire on the card or a Room above it. */
  publicView: Schema.Boolean,
  /** A Site or file card without its first file. `publish`: the caller may publish one. */
  empty: Schema.optionalKey(Schema.Literals(["publish", "view"])),
  /** The live version of a Site on the edge. It starts with the time of its deploy in UTC, to the millisecond. */
  release: Schema.optionalKey(Schema.String),
  /**
   * kitshn still connects the addresses that the card has now. `failed`: Cloudflare refused one of its objects or did
   * not answer, and kitshn tries again.
   * Missing: nothing waits, or the card has no address. For a Site or a Worker its addresses are connected then. For an
   * app that a machine runs, it only says that the machine has the settings.
   */
  connecting: Schema.optionalKey(Schema.Literals(["waiting", "failed"])),
  capabilities: Schema.Record(Schema.String, CapabilityView),
  links: Schema.Array(
    Schema.Struct({
      relation: Schema.Literals(LINK_RELATIONS),
      toCardId: Schema.String,
      config: JsonObject,
    }),
  ),
  tags: Schema.Array(Schema.Literals(CARD_TAGS)),
  status: Schema.NullOr(CardStatusView),
  wires: Schema.Array(WireView),
  /** Every grant for a caller who controls the card in full, else only the caller's own. */
  grants: Schema.Array(GrantView),
});
export const RoomView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  parentRoomId: Schema.NullOr(Schema.String),
  /**
   * Everyone can open a new Card here. `wires` cannot tell: everyone can be in a group, or come from a parent Room.
   * An older kitshn does not say it.
   */
  publicView: Schema.optionalKey(Schema.Boolean),
  wires: Schema.Array(WireView),
});
const MemberView = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["leaf", "identity", "set"]),
  name: Schema.String,
  verifier: Schema.NullOr(Schema.Literals(VERIFIERS)),
  externalId: Schema.NullOr(Schema.String),
  /** The leaves of an identity, or the members of a set. */
  memberIds: Schema.Array(Schema.String),
  /** Who keeps the members of an automated set (`all:people`, `place:docker`); null for every other Member. */
  managedBy: Schema.NullOr(Schema.Struct({ plugin: Schema.String, key: Schema.String })),
  /** Set on a person whom sharing created, who leaves with their last share. */
  guest: Schema.optionalKey(Schema.Literal(true)),
});
export const AskSummary = Schema.Struct({
  effects: Schema.optionalKey(Schema.Array(Schema.String)),
  id: Schema.String,
  callerName: Schema.String,
  approverName: Schema.String,
  op: Schema.String,
  text: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  roomId: Schema.NullOr(Schema.String),
  intent: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
});
export const StateSummary = Schema.Struct({
  viewer: Schema.Struct({ memberId: Schema.String, name: Schema.String }),
  admin: Schema.Boolean,
  /**
   * The zone of kitshn, which every member reads: `kitshn login` opens the Access login of its session hosts. The
   * Worker always answers it; an answer of a Worker from before has none.
   */
  zone: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pauseMode: Schema.Literals(PAUSE_MODES),
  rooms: Schema.Array(RoomView),
  cards: Schema.Array(CardView),
  places: Schema.Array(MachineInfo),
  members: Schema.Array(MemberView),
  /** What owners said no to, for the Members of repositories (`OwnerNo`). Missing: nothing. */
  noes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        request: Schema.String,
        memberId: Schema.String,
        by: Schema.NullOr(Schema.String),
        at: Schema.Number,
        text: Schema.NullOr(Schema.String),
      }),
    ),
  ),
  /** The pending Asks that the caller can answer. */
  asksToAnswer: Schema.Array(AskSummary),
  /** The caller's own pending Asks. */
  myAsks: Schema.Array(AskSummary),
});
export type StateSummary = typeof StateSummary.Type;

export const CfObjectView = Schema.Struct({
  kind: Schema.String,
  key: Schema.String,
  state: Schema.Literals(["applied", "pending", "deleting", "error"]),
  error: Schema.NullOr(Schema.String),
  attempts: Schema.Number,
  retryAt: Schema.NullOr(Schema.Number),
  // Optional, because an older Worker sends none of these.
  /** The card of the object; null for one of kitshn itself. */
  cardId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What the failure does to people, as the reconciler saw it at the end of its last run. null: no failure. */
  effect: Schema.optionalKey(Schema.NullOr(Schema.Literals(PROBLEM_EFFECTS))),
  /** When the failure began; null when an older kitshn recorded it. */
  since: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /** Until then kitshn may still repair the failure by itself, so nobody needs to hear of it. */
  quietUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /** The Worker that holds the address in place of kitshn. */
  holder: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The Access application that guards the address and that kitshn did not make. `alone`: it guards no other one. */
  guard: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ name: Schema.String, address: Schema.String, alone: Schema.Boolean })),
  ),
  /** `offer`: an owner may let kitshn take the address over from the holder. `approved`: one did, and it waits. */
  takeover: Schema.optionalKey(Schema.NullOr(Schema.Literals(["offer", "approved"]))),
});
const ChangeView = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  memberName: Schema.String,
  summary: Schema.String,
  undoneBy: Schema.NullOr(Schema.String),
});
export const JobView = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  callerName: Schema.String,
  summary: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
});
const CardDiagnostics = Schema.Struct({
  scope: Schema.Literal("card"),
  card: CardView,
  room: RoomView,
  /** The parent Room of a Folder; null for a top-level Room. */
  parentRoom: Schema.NullOr(RoomView),
  /** The Wires of every Room above the card, which the card inherits: its Room, the parent Room and the top Room. */
  inheritedWires: Schema.Array(WireView),
  /** The Cloudflare objects of the card: its Access apps and policies, and the DNS records and routes of its hostnames. */
  cloudflare: Schema.Array(CfObjectView),
  /** The machine that runs the card, or the machine that the place card is. */
  machine: Schema.NullOr(MachineInfo),
  /** Empty unless the caller controls the card in full. */
  changes: Schema.Array(ChangeView),
  jobs: Schema.Array(JobView),
});
const SystemDiagnostics = Schema.Struct({
  scope: Schema.Literal("system"),
  plugins: PluginsList,
  pauseMode: Schema.Literals(PAUSE_MODES),
  counts: Schema.Struct({
    rooms: Schema.Number,
    cards: Schema.Number,
    members: Schema.Number,
    wires: Schema.Number,
    pendingAsks: Schema.Number,
  }),
  /** The count of `cf_objects` rows of each kind, and the rows that failed or wait for a retry. */
  cloudflare: Schema.Struct({
    counts: Schema.Record(Schema.String, Schema.Number),
    /** The worst first. */
    problems: Schema.Array(CfObjectView),
    /** How many more there are than `problems` holds. */
    moreProblems: Schema.optionalKey(Schema.Number),
  }),
  changes: Schema.Array(ChangeView),
  failedJobs: Schema.Array(JobView),
});
export const Diagnostics = Schema.Union([CardDiagnostics, SystemDiagnostics]);
export type Diagnostics = typeof Diagnostics.Type;

/** The answer of `GET /api/cards/<cardId>/meta`. */
export const SiteMeta = Schema.Struct({
  cardId: Schema.String,
  /** The address after redirects. */
  url: Schema.String,
  title: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  ogImage: Schema.NullOr(Schema.String),
  /** The same-origin favicon route, or null when the site has no favicon that kitshn could read. */
  faviconUrl: Schema.NullOr(Schema.String),
  faviconSource: Schema.optionalKey(Schema.Literals(["site", "fallback"])),
  frameable: Schema.Boolean,
  /** Why the site cannot load in a frame; null when it can. */
  frameReason: Schema.NullOr(Schema.String),
  checkedAt: Schema.Number,
});
export type SiteMeta = typeof SiteMeta.Type;

const KeyStatus = Schema.Literals(KEY_STATUSES);
/** What `stores.consumers` answers: the app cards that take keys from a store, and the keys that apps want from it. */
export const StoreConsumers = Schema.Struct({
  consumers: Schema.Array(
    Schema.Struct({
      cardId: Schema.String,
      appKey: Schema.NullOr(Schema.String),
      envKey: Schema.String,
      storeKey: Schema.String,
      kind: Schema.Literals(["secret", "value"]),
      constraint: Schema.String,
      via: Schema.Literals(KEY_VIA),
      status: KeyStatus,
      previewStatus: KeyStatus,
      message: Schema.NullOr(Schema.String),
    }),
  ),
  /** The apps that take every key of this card, whatever its name (`secrets` and `stores` of the recipe). */
  all: Schema.Array(Schema.Struct({ cardId: Schema.String, appKey: Schema.NullOr(Schema.String) })),
  /** Keys that an app wants from this card and that it lacks: a wired store, a convention store or the app itself. */
  wanted: Schema.Array(
    Schema.Struct({
      cardId: Schema.String,
      appKey: Schema.NullOr(Schema.String),
      envKey: Schema.String,
      kind: Schema.Literals(["secret", "value"]),
      constraint: Schema.String,
    }),
  ),
  /** In a look on approvals: how many apps that the caller does not see take a key from this card. Absent: none. */
  outside: Schema.optionalKey(Schema.Number),
});
export type StoreConsumers = typeof StoreConsumers.Type;

/** What `deploy.recipe_list` answers: one line per stored compiled recipe that the caller may read. */
export const RecipeList = Schema.Struct({
  recipes: Schema.Array(
    Schema.Struct({
      repoId: Schema.String,
      repo: Schema.String,
      cards: Schema.Record(Schema.String, Schema.String),
      commit: Schema.NullOr(Schema.String),
      sha256: Schema.String,
      at: Schema.Number,
    }),
  ),
});
export type RecipeList = typeof RecipeList.Type;

const PROVIDER_PROBLEMS = ["permission", "unavailable", "unsupported", "opt-in", "conflict"] as const;
export type ProviderProblem = (typeof PROVIDER_PROBLEMS)[number];
export const isProviderProblem = (value: string): value is ProviderProblem =>
  (PROVIDER_PROBLEMS as readonly string[]).includes(value);
const Storage = Schema.Literals([
  ...PROVIDER_PROBLEMS,
  "missing",
  "unbound",
  "readable",
  "verified",
  "pending",
]);
export type StorageState = typeof Storage.Type;
const NextSteps = Schema.NullOr(NextStepSchema);

/** The answer of `domains.list`. Nobody gets the Cloudflare credential or a raw answer of Cloudflare. */
export const DomainList = Schema.Struct({
  domains: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      /** It came with the installer, so only the installer takes it away. */
      installed: Schema.Boolean,
      /** Whether Cloudflare shows it as active. null: nobody knows now. */
      observed: Schema.NullOr(Schema.Boolean),
      /** The addresses in it, and what else uses it. */
      dependents: Schema.Array(Schema.String),
    }),
  ),
  available: Schema.Array(Schema.Struct({ name: Schema.String, active: Schema.Boolean })),
  /** `partial`: the account has more domains than this names. */
  problem: Schema.NullOr(Schema.Literals([...PROVIDER_PROBLEMS, "partial"])),
  needs: NextSteps,
});
export type DomainList = typeof DomainList.Type;
/** The answer of `storage.check`. */
export const StorageCheck = Schema.Struct({
  storage: Storage,
  bucket: Schema.Literals([...PROVIDER_PROBLEMS, "present", "missing"]),
  worker: Schema.Literals([...PROVIDER_PROBLEMS, "readable"]),
  verifiedAt: Schema.NullOr(Schema.Number),
  /** The version to go back to, while the Worker needs a new binding. */
  bindingVersion: Schema.NullOr(Schema.String),
  /** The names of the Sites that need the bucket. */
  affected: Schema.Array(Schema.String),
  needs: NextSteps,
});
export type StorageCheck = typeof StorageCheck.Type;

/** One entry of `GET /api/library`: a `site` card that the viewer reaches. */
export interface LibraryItem {
  readonly id: CardId;
  readonly look: CardLook;
  readonly name: string;
  readonly roomId: RoomId;
  readonly public: boolean;
  /** null: the card has no hostname. */
  readonly url: string | null;
  readonly size: number | null;
}
