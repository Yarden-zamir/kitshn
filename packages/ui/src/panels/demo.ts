// The `?demo=1` fake of the panel routes. Machines and the Library come from the demo graph; jobs, push devices,
// notifications and waiting runs are local fixtures that the actions change.
import {
  EVERYONE_MEMBER_ID,
  type CardId,
  type GraphInput,
  type OpName,
  type OpResult,
} from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
import type { Call } from "../rooms/source.ts";
import { PluginOpRefused } from "../lib/op.ts";
import { cardFace } from "../rooms/face.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";
import type {
  Change,
  Job,
  NotificationFeed,
  NotificationKind,
  MuteUntil,
  PanelsSource,
  PluginsList,
  PushDevice,
  WaitingRun,
} from "./source.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LIBRARY_KINDS = new Set(["file", "site"]);
const PLACE_KIND = "place";

export interface DemoPanelsOptions {
  readonly wait: () => Promise<unknown>;
  readonly graph: () => GraphInput;
  readonly changes: (cardId: CardId | null) => readonly Change[];
  /** Runs a kernel op on the demo map, so an edit shows in History like on the Worker. */
  readonly run: (call: Call) => OpResult<OpName>;
}

const isStrings = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

/** The manual labels of a place card body: in `body.machine` when it has one, else in `body` (as the kernel). */
function labelsOf(body: unknown): readonly string[] {
  if (!isRecord(body)) return [];
  const labels = isRecord(body["machine"]) ? body["machine"]["labels"] : body["labels"];
  return isStrings(labels) ? labels : [];
}

const backupJob = (id: string, cardId: string, at: number, extra: Partial<Job> = {}): Job => ({
  id,
  cardId,
  kind: "backup",
  state: "succeeded",
  callerName: "kitshn schedule",
  summary: "snapshot 1.2 GB",
  createdAt: at,
  progress: { runId: `run-${id}`, paths: ["data"] },
  ...extra,
});

type Op = PluginsList["edgePlugins"][number]["ops"][number];
const ops = (plugin: string, level: Op["level"], names: readonly string[], mode: Op["mode"] = "call"): Op[] =>
  names.map((name) => ({ name: `${plugin}.${name}`, level, mode }));

/** The built-in daemon plugins of a connected v3 machine, with an external one on `studio`. */
const daemonPlugins = (external: boolean): PluginsList["machines"][number]["plugins"] => [
  {
    name: "compose",
    version: "3.0.0",
    scope: "builtin",
    ops: [
      ...ops("compose", "use", ["status", "logs"]),
      ...ops("compose", "use", ["logs_live"], "session"),
      ...ops("compose", "control", ["deploy", "stop"]),
    ],
  },
  { name: "localhost", version: "3.0.0", scope: "builtin", ops: ops("localhost", "use", ["open"]) },
  { name: "ports", version: "3.0.0", scope: "builtin", ops: ops("ports", "view", ["list"]) },
  {
    name: "exec",
    version: "3.0.0",
    scope: "builtin",
    ops: ops("exec", "control", ["run", "ssh", "forward"]),
  },
  ...(external
    ? [
        {
          name: "t3",
          version: "0.9.2",
          scope: "external" as const,
          ops: [...ops("t3", "use", ["threads"]), ...ops("t3", "control", ["send", "restart_server"])],
        },
      ]
    : []),
];

export function demoPanelsSource({ wait, graph, changes, run }: DemoPanelsOptions): PanelsSource {
  const now = Date.now();
  let jobs: Job[] = [
    backupJob("b-riffle-2", "riffle", now - 9 * HOUR, { summary: "snapshot 214 MB" }),
    backupJob("b-riffle-1", "riffle", now - 33 * HOUR, { summary: "snapshot 209 MB" }),
    backupJob("b-mc-1", "minecraft", now - 9 * HOUR, { summary: "snapshot 3.4 GB" }),
    backupJob("b-photos-1", "photos", now - 9 * HOUR, {
      state: "failed",
      summary: "pi is offline",
    }),
    { ...backupJob("d-riffle", "riffle", now - 2 * HOUR), kind: "deploy", callerName: "you", summary: null },
  ];
  let devices: PushDevice[] = [
    {
      id: "dev-phone",
      endpoint: "https://fcm.googleapis.com/fcm/send/demo",
      label: "Android",
      createdAt: now - 20 * DAY,
    },
  ];
  let mutes: NotificationFeed["mutes"] = {};
  let runs: WaitingRun[] = [
    {
      cardId: "riffle-gh" as CardId,
      runId: "9120044711",
      actor: "octo-contrib",
      title: "PR #88 Fix feed paging",
    },
  ];
  let tokens = 0;
  let rekeys = 0;
  const cards = () => graph().cards;

  return {
    async changes(cardId) {
      await wait();
      return changes(cardId);
    },
    async jobs() {
      await wait();
      return jobs;
    },
    async machines() {
      await wait();
      return cards()
        .filter((card) => card.kind === PLACE_KIND)
        .map((card) => {
          const online = cardFace(card).status === "online";
          return {
            id: card.id,
            name: cardFace(card).title,
            roomId: card.roomId,
            online,
            version: online ? "3.0.0" : null,
            os: online ? "linux/arm64" : null,
            labels: labelsOf(card.body),
            factLabels: online ? ["os:linux", "arch:arm64"] : [],
          };
        });
    },
    async setMachineLabels(placeId, labels) {
      await wait();
      const result = run({ name: "place.set_labels", input: { placeId, labels: [...labels] } });
      if (!result.ok)
        throw new PluginOpRefused(
          "askId" in result ? "This change waits for an approval." : result.error.message,
        );
    },
    async joinToken() {
      await wait();
      tokens += 1;
      return { token: `kjt_demo${String(tokens).padStart(4, "0")}`, expiresAt: Date.now() + HOUR };
    },
    async resetKey(placeId) {
      await wait();
      if (!cards().some((card) => card.id === placeId && card.kind === PLACE_KIND))
        throw new Error(`No machine ${placeId}.`);
      rekeys += 1;
      const code = `kjr_demo${String(rekeys).padStart(4, "0")}`;
      return { code, expiresAt: Date.now() + HOUR, command: `kitshn rekey ${code}` };
    },
    async plugins() {
      await wait();
      const machines = cards()
        .filter((card) => card.kind === PLACE_KIND)
        .map((card): PluginsList["machines"][number] => {
          const connected = cardFace(card).status === "online";
          return {
            placeId: card.id,
            name: cardFace(card).title,
            connected,
            protocol: connected ? "v3" : "offline",
            version: connected ? "3.0.0" : null,
            plugins: connected ? daemonPlugins(card.id === "studio") : [],
          };
        });
      return {
        edgePlugins: [
          {
            name: "kernel",
            scope: "edge",
            enabled: true,
            cardKinds: ["place"],
            ops: [
              ...ops("card", "control", ["create", "move", "delete", "set_data"]),
              ...ops("wire", "control", ["set", "end"]),
              ...ops("ask", null, ["answer"]),
            ],
          },
          {
            name: "cf-access",
            scope: "edge",
            enabled: true,
            cardKinds: ["site", "port"],
            ops: ops("cf-access", "control", ["sync"]),
          },
          {
            name: "stores",
            scope: "edge",
            enabled: true,
            cardKinds: ["secrets", "values"],
            ops: [...ops("stores", "use", ["get", "list"]), ...ops("stores", "control", ["set", "delete"])],
          },
          {
            name: "files",
            scope: "edge",
            enabled: true,
            cardKinds: ["file", "site"],
            ops: [...ops("files", "view", ["list"]), ...ops("files", "control", ["publish", "delete"])],
          },
          {
            name: "plugins",
            scope: "edge",
            enabled: true,
            cardKinds: [],
            ops: ops("plugins", "view", ["list"]),
          },
          {
            name: "github",
            scope: "edge",
            enabled: false,
            reason: "DEPLOY_OWNER_IDS is not set.",
            cardKinds: [],
            ops: [],
          },
          {
            name: "cf-app",
            scope: "edge",
            enabled: false,
            reason: "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set.",
            cardKinds: [],
            ops: [],
          },
        ],
        machines,
        runtime: {
          version: "3.0.0-demo",
          host: "kit.example.com",
          zone: "example.com",
          reconcileEnabled: true,
          daemonUpgradeEnabled: false,
          storesConfigured: true,
          backupConfigured: true,
          githubAppConfigured: false,
          cloudflareApiConfigured: false,
          connectedMachines: machines.filter((machine) => machine.connected).length,
          totalMachines: machines.length,
        },
      };
    },
    async library() {
      await wait();
      return cards()
        .filter((card) => LIBRARY_KINDS.has(card.kind))
        .map((card) => {
          const face = cardFace(card);
          return {
            id: card.id,
            kind: card.kind,
            name: face.title,
            // A full-level `view` Wire of `everyone` on the card makes a library item public.
            public: graph().wires.some(
              (wire) =>
                wire.who === EVERYONE_MEMBER_ID &&
                wire.targetKind === "card" &&
                wire.targetId === card.id &&
                wire.ops === null &&
                wire.asks === null,
            ),
            url: face.address === null ? null : addressUrl(face.address),
            size: null,
          };
        });
    },
    async deleteFiles() {
      await wait();
    },
    async notifications() {
      await wait();
      const muted = (kind: NotificationKind) => mutes[kind] !== undefined;
      return {
        events: [
          { id: "machine:pi", kind: "machine", at: null, title: "pi is offline", muted: muted("machine") },
          {
            id: "ask:ask-deploy",
            kind: "ask",
            at: now - 5 * MINUTE,
            title: "claude-laptop asks to run compose.deploy",
            muted: muted("ask"),
          },
          {
            id: "job:b-photos-1",
            kind: "job",
            at: now - 9 * HOUR,
            title: "backup failed: pi is offline",
            muted: muted("job"),
          },
        ],
        mutes,
      };
    },
    async mute(kind, until: MuteUntil | null) {
      await wait();
      const { [kind]: _old, ...rest } = mutes;
      mutes = until === null ? rest : { ...rest, [kind]: until };
    },
    async push() {
      await wait();
      return { vapidPublicKey: "BDemoKeyOnlyForTheDemo", devices };
    },
    async subscribePush(device) {
      await wait();
      devices = [
        ...devices,
        {
          id: `dev-${devices.length + 1}`,
          endpoint: device.endpoint,
          label: device.label ?? null,
          createdAt: Date.now(),
        },
      ];
    },
    async removePush(id) {
      await wait();
      devices = devices.filter((device) => device.id !== id);
    },
    async signOutAll() {
      await wait();
      return { revoked: ["riffle", "trek-site", "docs"], left: [] };
    },
    async waitingRuns() {
      await wait();
      return runs;
    },
    async allowRun(cardId, runId) {
      await wait();
      if (!cards().some((card) => card.id === cardId)) throw new PluginOpRefused(`No repo card ${cardId}.`);
      runs = runs.filter((run) => run.runId !== runId);
    },
    backups: {
      async backup(cardId) {
        await wait();
        jobs = [
          backupJob(`b-${cardId}-${jobs.length}`, cardId, Date.now(), {
            callerName: "you",
            state: "running",
            summary: null,
          }),
          ...jobs,
        ];
      },
      async restore(cardId) {
        await wait();
        jobs = [
          {
            ...backupJob(`r-${cardId}-${jobs.length}`, cardId, Date.now()),
            kind: "restore",
            callerName: "you",
            state: "running",
            summary: null,
          },
          ...jobs,
        ];
      },
    },
  };
}
