// The Asks of `?demo=1` that the other demo files leave out: one per kind of effect, with the exact texts of the
// Worker (proposedEffects and requestedWireEffects of packages/edge/src/v3/kernel/asks.ts, memberLines of member-page.ts, and the
// `client.grant` text of client-grants.ts) and with the longest texts that a live map has.
import {
  addressNotes,
  addressNoteText,
  endText,
  KITSHN_ROOM_ID,
  line,
  said,
  SIGNED_IN_LINE,
  startSaid,
  type AskId,
  type CardId,
  type MemberId,
  type RoomId,
  type UploadRun,
} from "@kitshn/core/client";
import type { AskView } from "./model.ts";
import { demoDeployAsks } from "./demo-deploy.ts";

const MINUTE = 60_000;
const ONE_WAY =
  "This kitshn can never go back to a release from before combined approvals, even after you turn this off.";
const SCRIPT = [
  "set -euo pipefail",
  "cd /srv/riffle",
  "docker compose exec -T db pg_dump --clean --if-exists riffle > /srv/backups/riffle-before-upgrade.sql",
  "docker compose down --remove-orphans",
  "docker volume rm riffle_search-index riffle_thumbnails",
  "docker compose pull",
  "docker compose up --detach --wait",
  "docker compose exec -T web bin/migrate --yes --drop-legacy-tables",
  "docker image prune --all --force --filter until=168h",
].join("\\n");

const SORTS: UploadRun = {
  runOn: "studio",
  handler: { kind: "command", run: '~/bin/sort-files "$KITSHN_FILE"' },
};

export function demoKindAsks(now: number): AskView[] {
  const base = {
    approver: "you",
    level: "control",
    intent: null,
    requested: "once",
    needsPasskey: false,
    expiresAt: now + 35 * MINUTE,
    state: { status: "pending" },
    placeRunsOn: null,
    choices: null,
    chosenPlaceId: null,
    deploy: null,
  } as const;
  const agent = { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" } as const;
  const journal = { id: "journal" as CardId, name: "Journal" };
  const homeLab = { id: "home-lab" as RoomId, name: "Home lab" };
  const site = demoDeployAsks(now).find((ask) => ask.id === "ask-move-to-site")!;
  const deletes = [
    "KV namespace CACHE",
    "KV namespace SESSIONS",
    "KV namespace FEATURE_FLAGS",
    "D1 database blog-comments-production",
    "D1 database blog-search-index",
    "R2 bucket blog-uploads-originals",
    "R2 bucket blog-uploads-thumbnails",
    "Queue blog-outgoing-newsletter",
    "Queue blog-image-resizer",
    "Durable Object namespace LiveReaders",
    "Durable Object namespace CommentThreads",
    "any Durable Object data of the Worker",
  ];
  // One letter off, at a domain that nobody uses, and as long as a phone has to show whole.
  const guest = "dana.whitfield-okonkwo@studio-examp1e.example.com";
  const guestNotes = addressNotes(guest, ["dana.whitfield-okonkwo@studio-example.example.com"]);
  const shareEnd = now + 4 * 24 * 60 * MINUTE;
  const guestGains = `${guest} can view Journal.`;
  const strangersGain = '"Anyone who signs in" can use "Trek site", with no end.';
  const share: AskView = {
    ...base,
    id: "ask-share" as AskId,
    caller: agent,
    card: journal,
    room: homeLab,
    op: "wire.share",
    oneUse: true,
    review: "demo-share",
    command: `share the card journal with ${guest}: view, ops (none), asks (none), passkey false, ${endText(shareEnd, "Europe/Berlin")}`,
    intent: "Dana asked for the notes of the trip.",
    share: {
      level: "view",
      endsAt: shareEnd,
      timeZone: "Europe/Berlin",
      people: [{ address: guest, name: null, state: "new-guest", notes: guestNotes }],
    },
    decision: {
      headline: guestGains,
      lines: [
        guestGains,
        `${guest} is new here. They become a guest, who gets only what is shared with them and leaves with their last share.`,
        ...guestNotes.map((note) => `Check the address: ${addressNoteText(guest, note)}`),
      ].map(line.change),
      undo: "history",
      access: { until: shareEnd },
    },
  };
  return [
    {
      ...base,
      id: "ask-builds" as AskId,
      caller: { id: "repo:acme/notes" as MemberId, name: "acme/notes", verifier: "repo" },
      card: { id: "studio" as CardId, name: "Studio" },
      room: homeLab,
      op: "subscriptions.replace",
      lasting: true,
      requested: "forever",
      review: "demo-builds",
      command: "Run the builds of acme/notes on your machines: studio, laptop, mac-signing",
      decision: {
        headline: "Run the builds of acme/notes on your machines",
        lines: [
          line.change("Run the builds of acme/notes on your machines"),
          line.change("acme/notes already has Notes here, under the same GitHub number 81240193."),
          line.decides("Starts when somebody pushes a tag to acme/notes."),
          line.decides("Runs on: Studio or Laptop"),
          line.decides(
            "The code of acme/notes runs there as the user of kitshn, and can do what that user can. New code and other commands do not ask again.",
          ),
          line.decides("Gets all keys of: Mac signing"),
          line.decides("GitHub runs the workflow mac-build.yml while no machine is online."),
        ],
        undo: "call",
        access: "forever",
      },
    },
    {
      ...base,
      id: "ask-wire" as AskId,
      caller: agent,
      card: journal,
      room: homeLab,
      op: "wire.set",
      oneUse: true,
      review: "demo-wire",
      command:
        'give everyone use on the card journal: ops (none), asks (none), passkey false, until (none) (Wire "wire-7c1e")',
      intent: "The readers of the newsletter need to leave comments without an account.",
      decision: {
        headline: "Everyone can use Journal, with no end.",
        lines: [
          line.change("Everyone can use Journal, with no end."),
          line.open("This Wire includes Everyone. Anyone on the internet receives this access."),
        ],
        undo: "history",
        access: "forever",
      },
    },
    {
      ...base,
      id: "ask-strangers" as AskId,
      caller: agent,
      card: { id: "trek-site" as CardId, name: "Trek site" },
      room: homeLab,
      op: "wire.set",
      level: "use",
      oneUse: true,
      review: "demo-strangers",
      command:
        "give all:signed-in use on the card trek-site: ops (none), asks (none), passkey false, until (none) (Wire (none))",
      intent: "Everybody on the trip should be able to add their photos.",
      decision: {
        headline: strangersGain,
        lines: [
          line.change(strangersGain),
          SIGNED_IN_LINE,
          line.open(
            startSaid({ who: "signed-in", handler: SORTS }, () => ({ name: said`studio`, group: false }))
              .text,
          ),
        ],
        undo: "history",
        access: "forever",
      },
    },
    {
      ...base,
      id: "ask-room" as AskId,
      caller: agent,
      card: null,
      room: { id: KITSHN_ROOM_ID, name: "kitshn" },
      op: "room.create",
      review: "demo-room",
      command: 'create the Room "Garden sensors"',
      intent: "The sensor apps belong together, away from the family photos.",
      decision: {
        headline: null,
        lines: [
          "The creator can ask to do anything in the new Room, permanently. Each request needs an approval from Sam.",
          "Sam does not control the new Room and can approve only what their own access allows. An owner can change this on the map.",
          "If you approve for longer than once, the creator controls the Rooms that it makes in that time without asking.",
        ].map(line.change),
        undo: "history",
        access: "none",
      },
    },
    {
      ...base,
      id: "ask-device" as AskId,
      caller: agent,
      card: null,
      room: { id: KITSHN_ROOM_ID, name: "kitshn" },
      op: "device.invite",
      oneUse: true,
      review: "demo-device",
      command: 'add the device "Test phone"',
      intent: "I want to check the app list on a phone.",
      decision: {
        headline: null,
        lines: [
          'The device "Test phone" joins Family, so it gets full control of kitshn without asking.',
          "Its login lasts one year. It can always do what Family can.",
          `${agent.name} gets the link and can use it instead of a device.`,
        ].map(line.change),
        undo: "call",
        access: { ms: 365 * 24 * 60 * 60_000 },
      },
    },
    share,
    {
      ...share,
      id: "ask-app" as AskId,
      caller: { id: "notes-assistant" as MemberId, name: "Notes assistant", verifier: "oauth" },
      app: { host: "assistant.example.com", by: "Dana", you: false, ends: true },
    },
    {
      ...base,
      id: "ask-client" as AskId,
      caller: { id: "dana" as MemberId, name: "dana@example.com", verifier: "person" },
      card: journal,
      room: homeLab,
      op: "client.grant",
      level: "use",
      oneUse: true,
      review: "demo-client",
      command: `Connect "Orbit Calendar Assistant" (assistant.orbit.example) via "Agent gateway" until ${new Date(
        now + 7 * 24 * 60 * MINUTE,
      )
        .toISOString()
        .slice(0, 16)
        .replace("T", " ")} UTC.`,
      decision: {
        headline: 'Connect "Orbit Calendar Assistant" (assistant.orbit.example) via "Agent gateway"',
        lines: [
          "Read · use limited to mcp.read. Read the content of the selected cards.",
          "Give this connection access to Journal.",
          'Give this connection access to "Family calendar".',
        ].map(line.change),
        undo: "call",
        access: { until: now + 7 * 24 * 60 * MINUTE },
      },
    },
    {
      ...base,
      id: "ask-job" as AskId,
      caller: {
        id: "t3-studio" as MemberId,
        name: "Upgrade riffle and clean up the disk · T3 on studio",
        verifier: "place",
      },
      card: { id: "studio" as CardId, name: "studio" },
      room: { id: "machines" as RoomId, name: "Machines" },
      op: "exec.run",
      needsPasskey: true,
      review: "demo-job",
      command: `run bash -c "${SCRIPT}" in /srv/riffle on studio, with the stores riffle-secrets`,
      intent:
        "riffle is three releases behind and the disk of studio is at 94%. This takes a dump first, then upgrades, runs the migrations and removes images older than a week. I checked that nobody is using riffle at the moment. The search index and the thumbnails are rebuilt on the first start, which takes about ten minutes.",
      decision: {
        headline: null,
        lines: [line.final("Start a detached Job immediately. Approval cannot undo its effects.")],
        undo: { lost: "Undo cannot take back what a command did." },
        access: "none",
      },
    },
    {
      ...base,
      id: "ask-member" as AskId,
      caller: agent,
      card: null,
      room: { id: "kitshn" as RoomId, name: "kitshn" },
      op: "member.delete",
      needsPasskey: true,
      review: "demo-member",
      command: "delete the Member sam",
      intent: "Sam left the project.",
      decision: {
        headline: null,
        lines: [
          line.change("Remove sam@example.com from Family"),
          line.final("Delete Sam and its direct Wires and requests. Undo cannot restore requests."),
          line.change("person sam@example.com loses use on Journal via Sam"),
          line.change('person sam@example.com loses view on "Home lab" via Family'),
          line.change('person sam@example.com loses control with passkey on "Trek planning" via Sam'),
          line.change(
            "person sam@example.com loses approval duty for claude-laptop · use on riffle via Family",
          ),
        ],
        undo: "history",
        access: "none",
      },
    },
    {
      ...base,
      id: "ask-identity" as AskId,
      caller: agent,
      card: null,
      room: { id: "kitshn" as RoomId, name: "kitshn" },
      op: "identity.set",
      oneUse: true,
      needsPasskey: true,
      review: "demo-identity",
      command:
        "set combined approvals and trusted devices to true, even with the offline machines attic, nas",
      intent: "You asked for changes to Journal that both you and Dana approve.",
      decision: {
        headline: "Turn on combined approvals and trusted devices",
        lines: [
          line.final(ONE_WAY),
          line.change(
            "These machines may stay offline and keep their current rules until they reconnect: attic, nas.",
          ),
          line.decides("Turns on combined approvals and trusted devices."),
        ],
        undo: { lost: ONE_WAY },
        access: "none",
      },
    },
    {
      ...base,
      id: "ask-delete-secret" as AskId,
      caller: { id: "trek-site" as MemberId, name: "example/trek-site", verifier: "repo" },
      card: { id: "trek-secrets" as CardId, name: "trek-secrets" },
      room: { id: "sites" as RoomId, name: "Sites" },
      op: "secrets.delete",
      review: "demo-secret",
      command: "delete the secret MAP_TOKEN of trek-secrets (only its preview value: false)",
      decision: { headline: null, lines: [], undo: { lost: "The value goes for good." }, access: "none" },
    },
    {
      ...base,
      id: "ask-connect-again" as AskId,
      caller: agent,
      card: { id: "studio" as CardId, name: "studio" },
      room: { id: "machines" as RoomId, name: "Machines" },
      op: "machine.join",
      oneUse: true,
      review: "demo-connect-again",
      command: "cut off the computer of the machine studio now and let another computer take its place",
      intent: "The laptop behind studio was stolen. A new one takes its place.",
      decision: {
        headline: null,
        lines: [
          line.final(
            "kitshn refuses the present computer now, before another one joins. Its public addresses close as soon as Cloudflare confirms, normally within seconds.",
          ),
          line.final("The other computer gets everything that this machine may do."),
          line.change(
            "The card keeps its Room, Wires, apps and schedules. The apps themselves are not copied.",
          ),
        ],
        undo: { lost: "Undo does not let the present computer back in. That takes a new code." },
        access: "forever",
      },
    },
    {
      ...base,
      id: "ask-go-back" as AskId,
      caller: agent,
      card: { id: "trek-site" as CardId, name: "trek-site" },
      room: { id: "sites" as RoomId, name: "Sites" },
      op: "site.go_back",
      needsPasskey: true,
      oneUse: true,
      review: "demo-go-back",
      command: "take the data of trek-site back to 2026-12-20T10:05:00Z",
      intent: "I deleted the wrong guestbook entries. This time is just before that.",
      decision: {
        headline: "Take the data of an app back to 20 Dec 2026, 10:05:00 UTC",
        lines: [
          line.change("Everything written in the app after 20 Dec 2026, 10:05:00 UTC leaves it."),
          line.change("That is also what people write in it from now on, until this runs."),
          line.change("Undo brings that back for 30 days, with the calls that wait now."),
          line.change(
            "The app closes for up to half a minute. Access, address, release and settings stay as they are now.",
          ),
          line.change("What went out stays out. No mail or webhook goes out a second time."),
          line.change("Uploaded files are not part of it. A file that was deleted since then stays deleted."),
          line.detail("Each approver confirms with a passkey."),
          line.final("After 30 days, what leaves the app now is gone for good."),
        ],
        undo: "call",
        access: "none",
      },
    },
    {
      ...site,
      id: "ask-move-many" as AskId,
      caller: agent,
      review: "demo-many",
      intent: "Move the blog to a Site, so that it no longer needs the Worker and its stores.",
      decision: {
        ...site.decision,
        lines: [
          "Retire Worker script kitshn-blog",
          ...deletes.map((item) => `Permanently delete ${item}`),
        ].map(line.final),
      },
      deploy: { ...site.deploy!, transition: { ...site.deploy!.transition!, deletes } },
    },
  ];
}
