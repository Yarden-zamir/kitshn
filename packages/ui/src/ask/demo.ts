// The `?demo=1` fixture: a queue of three Asks and a fake Worker, so the route runs with no backend.
import type { AskId, CardId, ChangeId, MemberId, RoomId, WireId } from "@kitshn/core/client";
import { DURATIONS, type AskView } from "./model.ts";
import type { AskSource } from "./source.ts";

const MINUTE = 60_000;
const LATENCY_MS = 350;

export function demoAsks(now: number): AskView[] {
  return [
    {
      id: "ask-deploy" as AskId,
      caller: { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" },
      approver: "you",
      card: { id: "riffle" as CardId, name: "riffle" },
      room: { id: "home-lab" as RoomId, name: "Home lab" },
      op: "compose.deploy",
      level: "use",
      command: "compose.deploy riffle\n  image: ghcr.io/example/riffle:sha-4f2c1d9\n  env:   +FEED_LIMIT=200",
      reason: "Ship the feed limit fix that the tests passed on.",
      requested: "once",
      needsPasskey: false,
      expiresAt: now + 30 * MINUTE,
      placeRunsOn: ["docker"],
      choices: [
        {
          id: "studio" as CardId,
          label: "studio",
          detail: "linux arm64",
          labels: ["deploy", "docker"],
          factLabels: ["os:linux", "arch:arm64"],
          online: true,
          canApprove: true,
        },
        {
          id: "nas" as CardId,
          label: "nas",
          detail: "linux amd64",
          labels: ["deploy", "docker", "storage"],
          factLabels: ["os:linux", "arch:amd64"],
          online: false,
          canApprove: true,
        },
        {
          id: "office-box" as CardId,
          label: "office-box",
          detail: "linux amd64",
          labels: ["deploy", "docker"],
          factLabels: ["os:linux", "arch:amd64"],
          online: true,
          canApprove: false,
        },
      ],
      chosenPlaceId: null,
      state: { status: "pending" },
    },
    {
      id: "ask-prune" as AskId,
      caller: { id: "t3-studio" as MemberId, name: "t3 on studio", verifier: "place" },
      approver: "admins",
      card: { id: "studio" as CardId, name: "studio" },
      room: { id: "machines" as RoomId, name: "Machines" },
      op: "exec.run",
      level: "control",
      command: "exec.run studio -- docker builder prune --force",
      reason: "Disk is at 94%. Free the build cache.",
      requested: "1h",
      needsPasskey: true,
      expiresAt: now + 12 * MINUTE,
      placeRunsOn: null,
      choices: null,
      chosenPlaceId: null,
      state: { status: "pending" },
    },
    {
      id: "ask-secret" as AskId,
      caller: { id: "trek-site" as MemberId, name: "example/trek-site", verifier: "repo" },
      approver: "you",
      card: { id: "trek-secrets" as CardId, name: "trek-secrets" },
      room: { id: "sites" as RoomId, name: "Sites" },
      op: "stores.set",
      level: "control",
      command: "stores.set trek-secrets MAP_TOKEN=•••• (sealed)",
      reason: null,
      requested: "24h",
      needsPasskey: false,
      expiresAt: now + 50 * MINUTE,
      placeRunsOn: null,
      choices: null,
      chosenPlaceId: null,
      state: {
        status: "approved",
        by: "dana@example.com",
        byYou: false,
        choice: { duration: "24h", targetScope: "card", opScope: "op" },
        wire: { kind: "active", id: "wire-dana" as WireId, endsAt: now + (DURATIONS["24h"].ms ?? 0) },
      },
    },
  ];
}

const wait = () => new Promise((resolve) => setTimeout(resolve, LATENCY_MS));

export function demoSource(): AskSource {
  let wires = 0;
  return {
    load: async () => demoAsks(Date.now()),
    async answer(input) {
      await wait();
      const timed = input.answer === "approve" && input.duration !== "once";
      wires += 1;
      return { ok: true, data: { wireId: timed ? (`wire-demo-${wires}` as WireId) : null } };
    },
    async revoke() {
      await wait();
      return { ok: true, data: { changeId: `change-demo-${Date.now()}` as ChangeId } };
    },
    subscribe: () => () => {},
  };
}
