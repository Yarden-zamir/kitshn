// The `?demo=1` fixture: a queue of Asks, the pending moves of the demo map and a fake Worker, so the route runs
// with no backend.
import {
  cardTarget,
  line,
  roomTarget,
  type AskDecision,
  type AskId,
  type CardId,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { DURATIONS, type AskView } from "./model.ts";
import { demoCallAsks } from "./demo-calls.ts";
import { demoChangeAsks } from "./demo-changes.ts";
import { demoMapAsks } from "./demo-map.ts";
import { demoAnsweredAsks, demoDeployAsks } from "./demo-deploy.ts";
import { CHANGES_ON_TAP, demoEndedAsks, demoReleaseAsks } from "./demo-releases.ts";
import { demoKindAsks } from "./demo-kinds.ts";
import { answerDemoAsk, readDemoQueue, unanswered } from "./demo-queue.ts";
import type { AskSource } from "./source.ts";

/** The leaf Member that the demo runs as. */
export const DEMO_VIEWER = "you" as MemberId;
const MINUTE = 60_000;
const LATENCY_MS = 350;

/** The decision of an op whose effects are all in its text. */
export const says = (undo: AskDecision["undo"]): AskDecision => ({
  headline: null,
  lines: [],
  undo,
  access: "none",
});

export function demoAsks(now: number): AskView[] {
  return [
    {
      id: "ask-deploy" as AskId,
      caller: { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" },
      approver: "you",
      card: { id: "riffle" as CardId, name: "riffle" },
      room: { id: "home-lab" as RoomId, name: "Home lab" },
      op: "deploy.start",
      level: "use",
      command: "deploy.start riffle\n  image: ghcr.io/example/riffle:sha-4f2c1d9\n  env:   +FEED_LIMIT=200",
      intent: "Ship the feed limit fix that the tests passed on.",
      decision: says("call"),
      requested: "once",
      needsPasskey: false,
      expiresAt: now + 30 * MINUTE,
      placeRunsOn: "Docker",
      choices: [
        {
          id: "studio" as CardId,
          label: "studio",
          detail: "linux arm64",
          sets: ["Deploy machines", "Docker"],
          online: true,
          canApprove: true,
        },
        {
          id: "nas" as CardId,
          label: "nas",
          detail: "linux amd64",
          sets: ["Deploy machines", "Docker", "storage"],
          online: false,
          canApprove: true,
        },
        {
          id: "office-box" as CardId,
          label: "office-box",
          detail: "linux amd64",
          sets: ["Deploy machines", "Docker"],
          online: true,
          canApprove: false,
        },
      ],
      chosenPlaceId: null,
      deploy: null,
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
      command: "run docker builder prune --force in /srv on studio",
      intent: "Disk is at 94%. Free the build cache.",
      decision: says({ lost: "Undo cannot take back what a command did." }),
      requested: "1h",
      needsPasskey: true,
      expiresAt: now + 12 * MINUTE,
      placeRunsOn: null,
      choices: null,
      chosenPlaceId: null,
      deploy: null,
      state: { status: "pending" },
    },
    {
      id: "ask-page" as AskId,
      caller: { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" },
      approver: "you",
      card: null,
      room: { id: "sites" as RoomId, name: "Sites" },
      op: "card.create",
      level: "control",
      command: 'publish the page "Trek report" at https://trek-report.example.com',
      decision: {
        headline: 'New page "Trek report" in Sites.',
        lines: [
          'New page "Trek report" in Sites.',
          "Address: https://trek-report.example.com",
          "Who can open it: dana@example.com, sam@example.com.",
          "3 files: index.html, map.svg, style.css. Digest 4f1c09a7d2be6835.",
        ].map(line.change),
        undo: "history",
        access: "forever",
      },
      newVersions: true,
      intent: "The report that you asked for.",
      requested: "once",
      needsPasskey: false,
      expiresAt: now + 40 * MINUTE,
      placeRunsOn: null,
      choices: null,
      chosenPlaceId: null,
      deploy: null,
      state: { status: "pending" },
    },
    {
      id: "ask-secret" as AskId,
      caller: { id: "trek-site" as MemberId, name: "example/trek-site", verifier: "repo" },
      approver: "you",
      card: { id: "trek-secrets" as CardId, name: "trek-secrets" },
      room: { id: "sites" as RoomId, name: "Sites" },
      op: "secrets.set",
      level: "control",
      command: "secrets.set trek-secrets MAP_TOKEN=•••• (sealed)",
      decision: says({ lost: "A value that this replaces goes for good." }),
      intent: null,
      requested: "24h",
      needsPasskey: false,
      expiresAt: now + 50 * MINUTE,
      placeRunsOn: null,
      choices: null,
      chosenPlaceId: null,
      deploy: null,
      state: {
        status: "approved",
        by: "dana@example.com",
        byYou: false,
        choice: { duration: "24h", targetScope: "card", opScope: "op" },
        wire: { kind: "unknown" },
      },
    },
  ];
}

/** A pending move Ask, with the text that the kernel writes (`ops.ts`). */
function moveAsk(
  id: string,
  caller: AskView["caller"],
  approver: string,
  cardRef: { readonly id: string; readonly name: string },
  from: { readonly id: string; readonly name: string },
  to: { readonly id: string; readonly name: string },
  intent: string | null,
  expiresAt: number,
): AskView {
  const headline = `Move ${cardRef.name} → ${JSON.stringify(to.name).replace(/^"(\w+)"$/, "$1")}`;
  return {
    id: id as AskId,
    caller,
    approver,
    card: { id: cardRef.id as CardId, name: cardRef.name },
    room: { id: from.id as RoomId, name: from.name },
    op: "card.move",
    decision: { headline, lines: [line.change(headline)], undo: "history", access: "none" },
    level: "control",
    moves: { what: cardTarget(cardRef.id as CardId), toRoomId: to.id as RoomId },
    command: `move the card ${cardRef.id} to the Room ${to.id}`,
    intent,
    requested: "once",
    needsPasskey: false,
    expiresAt,
    state: { status: "pending" },
    placeRunsOn: null,
    choices: null,
    chosenPlaceId: null,
    deploy: null,
  };
}

/** The pending moves of the demo: one that an agent asks you to approve, and a card and a Folder of yours that wait for dana. */
export function demoMoveAsks(now: number): { readonly toAnswer: AskView[]; readonly mine: AskView[] } {
  return {
    toAnswer: [
      moveAsk(
        "ask-move-docs",
        { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" },
        "you",
        { id: "docs", name: "docs" },
        { id: "sites", name: "Sites" },
        { id: "home-lab", name: "Home lab" },
        "Serve the docs next to riffle on the home lab.",
        now + 40 * MINUTE,
      ),
    ],
    mine: [
      moveAsk(
        "ask-move-minecraft",
        { id: DEMO_VIEWER, name: "you", verifier: "person" },
        "dana",
        { id: "minecraft", name: "minecraft" },
        { id: "games", name: "Games" },
        { id: "sites", name: "Sites" },
        null,
        now + 55 * MINUTE,
      ),
      {
        ...moveAsk(
          "ask-move-previews",
          { id: DEMO_VIEWER, name: "you", verifier: "person" },
          "dana",
          { id: "previews", name: "Previews" },
          { id: "sites", name: "Sites" },
          { id: "games", name: "Games" },
          null,
          now + 50 * MINUTE,
        ),
        // A Folder move names no card: the kernel stores the Room of the Folder.
        card: null,
        op: "room.move",
        moves: { what: roomTarget("previews" as RoomId), toRoomId: "games" as RoomId },
        command: "move the Room previews and everything in it into the Room games",
      },
    ],
  };
}

const wait = () => new Promise((resolve) => setTimeout(resolve, LATENCY_MS));

/**
 * The demo Worker of the Ask queue: the seeded Asks and the Asks that the demo map made (demo-queue.ts), less the ones
 * answered in this demo session, in the Inbox or on `/ask`. `moves: false` leaves out the seeded move (tests).
 */
export function demoSource({ moves = true }: { readonly moves?: boolean } = {}): AskSource {
  let wires = 0;
  let tapped = false;
  return {
    // The move that waits for the viewer comes after the first Ask: the queue opens on the deploy Ask as before.
    load: async (askId) => {
      const now = Date.now();
      const queue = readDemoQueue();
      return unanswered(
        [
          ...[
            ...demoAnsweredAsks(now),
            ...demoCallAsks(now),
            ...demoReleaseAsks(now),
            ...demoChangeAsks(now),
            ...demoMapAsks(now),
            ...demoEndedAsks(now, tapped),
          ].filter((ask) => ask.id === askId),
          ...demoAsks(now),
          ...(moves ? demoMoveAsks(now).toAnswer : []),
          ...demoDeployAsks(now),
          ...demoKindAsks(now),
          ...queue.made,
        ],
        queue,
      );
    },
    async answer(input) {
      if (input.askId === CHANGES_ON_TAP) {
        await wait();
        tapped = true;
        return {
          ok: false,
          error: { code: "refused", message: "Something that this request decides on changed." },
        };
      }
      answerDemoAsk(input.askId, input.answer === "approve" ? "approved" : "denied");
      await wait();
      const timed = input.answer === "approve" && input.duration !== "once";
      wires += 1;
      const ids = [`wire-demo-${wires}` as WireId];
      const ms = timed ? DURATIONS[input.duration].ms : null;
      return {
        ok: true,
        data: timed
          ? {
              grants: {
                wireIds: ids,
                active: ids,
                changed: [],
                details: [],
                remaining: [],
                endsAt: ms === null ? null : Date.now() + ms,
                revoked: false,
              },
            }
          : {},
      };
    },
    async revoke() {
      await wait();
      return {
        ok: true,
        data: {
          grants: {
            wireIds: [],
            active: [],
            changed: [],
            details: [],
            remaining: [],
            endsAt: Date.now(),
            revoked: true,
          },
        },
      };
    },
    subscribe: () => () => {},
  };
}
