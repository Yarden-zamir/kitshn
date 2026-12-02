// The `?demo=1` fake of the panel routes. Machines and the Library come from the demo graph; jobs, push devices,
// notifications and waiting runs are local fixtures that the actions change.
import type { CardId, GraphInput } from "@kitshn/core/client";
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

export function demoPanelsSource({ wait, graph, changes }: DemoPanelsOptions): PanelsSource {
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
          };
        });
    },
    async joinToken() {
      await wait();
      tokens += 1;
      return { token: `kjt_demo${String(tokens).padStart(4, "0")}`, expiresAt: Date.now() + HOUR };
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
            public: card.public,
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
