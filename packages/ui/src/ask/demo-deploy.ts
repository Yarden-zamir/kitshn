// The first-deploy Asks of `?demo=1` (`deploy.ensure_card`): one whose suggested Room does not exist yet, with Wires
// that need new Members and one that kitshn skips, and one into an existing Room that opens the app to everyone.
import { line, type AskId, type CardId, type MemberId, type RoomId } from "@kitshn/core/client";
import type { AskView, DeployPart, SuggestedWire, WaitingRun } from "./model.ts";

const MINUTE = 60_000;

const wire = (index: number, label: string, rest: Partial<SuggestedWire>): SuggestedWire => ({
  index,
  label,
  whoKind: "member",
  memberId: null,
  create: null,
  level: "use",
  ops: null,
  needsPasskey: false,
  asks: null,
  asksName: null,
  expiresIn: null,
  skipped: null,
  ...rest,
});

/** What `deployView` gives an approver who is not the caller: every card Room, every Member. */
const pickable: Pick<DeployPart, "rooms" | "members"> = {
  rooms: ["Private", "Sites", "Home lab"].map((name) => ({
    name,
    id: name.toLowerCase().replaceAll(" ", "-") as RoomId,
    canPlace: true,
  })),
  members: ["everyone", "family", "t3-studio"].map((name) => ({
    id: name as MemberId,
    name,
    kind: name === "family" ? "set" : "leaf",
    verifier: name === "everyone" ? "everyone" : name === "family" ? null : "token",
    open: name === "everyone",
  })),
};

const MACHINES = [
  {
    id: "studio" as CardId,
    label: "studio",
    detail: "linux arm64",
    sets: ["Deploy machines", "Docker"],
    online: true,
    canApprove: true,
  },
  {
    id: "pi" as CardId,
    label: "pi",
    detail: "offline 3h",
    sets: ["Deploy machines", "Docker"],
    online: false,
    canApprove: true,
  },
];

export function demoDeployAsks(now: number): AskView[] {
  const base = {
    approver: "you",
    op: "deploy.ensure_card",
    level: "control",
    intent: null,
    requested: "once",
    needsPasskey: false,
    expiresAt: now + 45 * MINUTE,
    state: { status: "pending" },
    placeRunsOn: "Docker",
    chosenPlaceId: null,
    decision: {
      headline: null,
      lines: [line.change("Give the deployer permanent control of the new card.")],
      undo: "call",
      access: "forever",
    },
  } as const;
  return [
    {
      ...base,
      id: "ask-first-deploy" as AskId,
      // A new app of a repository with no Wire: the owner answers (`deploys/new-app`).
      decision: {
        ...base.decision,
        lines: [
          line.change('Create Compose app "app" at pantry.example.com.'),
          line.change(
            "example/pantry has no app here yet. Check that the name is yours. Its GitHub number is 123456789.",
          ),
          ...base.decision.lines,
        ],
      },
      caller: { id: "pantry-repo" as MemberId, name: "example/pantry", verifier: "repo" },
      card: { id: "pantry" as CardId, name: "pantry" },
      room: { id: "private" as RoomId, name: "Private" },
      command:
        'deploy.ensure_card pantry: create Compose app "app" in Room Private (private) on a machine with deploy, docker, hostnames: pantry.example.com; suggests the new Room "Homelab" 5 Wire(s)',
      choices: MACHINES,
      deploy: {
        roomId: "private" as RoomId,
        roomName: "Private",
        missingRoom: "Homelab",
        wires: [
          wire(0, "everyone", { whoKind: "everyone", memberId: "everyone" as MemberId, level: "view" }),
          wire(1, "alice@example.com", {
            whoKind: "email",
            create: { verifier: "person", externalId: "alice@example.com" },
            needsPasskey: true,
          }),
          wire(2, "t3 on studio", { whoKind: "machine", memberId: "t3-studio" as MemberId }),
          wire(3, "example/other-app", {
            whoKind: "repo",
            create: { verifier: "repo", externalId: "example/other-app" },
            ops: ["action.migrate"],
          }),
          wire(4, "ops-team", { skipped: "no Member named ops-team" }),
        ],
        envSummary: [
          { key: "DB_PASSWORD", kind: "secret", optional: false },
          { key: "SESSION_KEY", kind: "secret", optional: false },
          { key: "MAIL_PASS", kind: "secret", optional: false },
          { key: "STRIPE_KEY", kind: "secret", optional: true },
          { key: "LOG_LEVEL", kind: "value", optional: false },
          { key: "BUILT_AT", kind: "literal", optional: false },
        ],
        approvedRoom: null,
        transition: null,
        ...pickable,
      },
    },
    {
      ...base,
      id: "ask-first-deploy-sites" as AskId,
      caller: { id: "riffle-repo" as MemberId, name: "example/riffle", verifier: "repo" },
      card: { id: "riffle-api" as CardId, name: "riffle-api" },
      room: { id: "sites" as RoomId, name: "Sites" },
      command:
        'deploy.ensure_card riffle-api: create Worker app "api" in Room Sites (sites), hostnames: riffle-api.example.com; suggests 3 Wire(s)',
      placeRunsOn: null,
      choices: null,
      deploy: {
        roomId: "sites" as RoomId,
        roomName: "Sites",
        missingRoom: null,
        wires: [
          wire(0, "everyone", { whoKind: "everyone", memberId: "everyone" as MemberId, level: "use" }),
          wire(1, "family", { memberId: "family" as MemberId, level: "view", expiresIn: "7d" }),
          wire(2, "gpu machines", { whoKind: "machine", skipped: "no machine with gpu" }),
        ],
        envSummary: [{ key: "UPSTREAM", kind: "value", optional: false }],
        approvedRoom: null,
        transition: null,
        ...pickable,
      },
    },
    {
      ...base,
      id: "ask-move-to-site" as AskId,
      op: "release.deploy",
      needsPasskey: true,
      oneUse: true,
      decision: {
        headline: null,
        lines: [
          { text: 'cf-worker → site on "Cloudflare edge". Keep the Room and its Wires.', kind: "change" },
          { text: "Retire Worker script kitshn-blog", kind: "final" },
          { text: "Permanently delete KV namespace CACHE", kind: "final" },
          { text: "Permanently delete any Durable Object data of the Worker", kind: "final" },
          { text: "control on blog · release.deploy", kind: "detail" },
          { text: "control on blog · site.configure", kind: "detail" },
          { text: "use on api · site.configure", kind: "detail" },
          { text: "control on blog · secrets.read.TOKEN", kind: "detail" },
          { text: "control on blog · cf-app.teardown", kind: "detail" },
          { text: "control on Sites · release.deploy", kind: "detail" },
          { text: "Publishes 3 files.", kind: "decides", of: 0 },
          { text: "Files: assets/app.js, assets/style.css, index.html", kind: "detail", of: 0 },
          {
            text: "Hook newsletter: Whoever may use the app can make it send a POST to api at the path /subscribe. It checks visitors with Turnstile, with the key TOKEN of blog",
            kind: "decides",
            of: 1,
          },
          {
            text: "Hook newsletter · Works with the access of: example/team-with-a-long-name/blog",
            kind: "detail",
            of: 1,
          },
          {
            text: "Collection comments: Whoever may open the app can read an entry. Whoever may use the app can add one. Whoever added it can change one. Whoever added it can delete one.",
            kind: "decides",
            of: 1,
          },
          { text: "Stays as it is: the address blog.example.com", kind: "detail" },
          { text: "Commit: 4f0c2ab91d37e6c05b8f2a7de1934c60a5b7f812", kind: "detail" },
          { text: "Name in its recipe: site", kind: "detail" },
          {
            text: "Checksum of the files: 9c1185a5c5e9fc54612808977ee8f548b2258d31ddadef707ba19a2d6f6b1f4e",
            kind: "detail",
          },
        ],
        things: [
          { kind: "files", name: "3 files", short: "Publishes the app", group: "now" },
          {
            kind: "settings",
            name: "2 settings",
            short: "Hook newsletter and Collection comments",
            group: "now",
          },
        ],
        things: [
          { kind: "files", name: "3 files", short: "Publishes the app", group: "now" },
          {
            kind: "settings",
            name: "2 settings",
            short: "Hook newsletter and Collection comments",
            group: "now",
          },
        ],
        undo: { lost: "Undo cannot restore a retired workload." },
        access: "none",
      },
      caller: { id: "blog-repo" as MemberId, name: "example/team-with-a-long-name/blog", verifier: "repo" },
      card: null,
      room: { id: "sites" as RoomId, name: "Sites" },
      command: "move blog (blog-prod) to a Site at https://blog.example.com",
      spots: [{ at: 5, length: 16, is: "card" }],
      placeRunsOn: null,
      choices: null,
      deploy: {
        roomId: "sites" as RoomId,
        roomName: "Sites",
        missingRoom: null,
        wires: [],
        envSummary: [],
        approvedRoom: null,
        transition: {
          cardId: "blog-prod" as CardId,
          cardName: "blog",
          from: "cf-worker",
          fromPlaceId: "place-edge" as CardId,
          fromPlaceName: "Cloudflare edge",
          toPlaceId: "place-edge" as CardId,
          toPlaceName: "Cloudflare edge",
          retire: "Worker script kitshn-blog",
          deletes: ["KV namespace CACHE", "any Durable Object data of the Worker"],
          hostnames: ["blog.example.com"],
        },
        rooms: [],
        members: [],
      },
    },
  ];
}

/** Answered requests of a new app, each only on its own page: what happens with the run that waits (`runText`). */
export function demoAnsweredAsks(now: number): AskView[] {
  const asked = demoDeployAsks(now)[0]!;
  const url = "https://github.com/example/pantry/actions/runs/1234567890";
  const approved = (id: string, state: WaitingRun["state"], why: string | null = null): AskView => ({
    ...asked,
    id: id as AskId,
    state: {
      status: "approved",
      by: "you",
      byYou: true,
      choice: { duration: "once", targetScope: "card", opScope: "op", selectedPlaceId: "studio" as CardId },
      wire: { kind: "none" },
      run: { state, why, url },
    },
  });
  return [
    approved("ask-run-starts", "started"),
    approved("ask-run-waits", "waits"),
    approved("ask-run-failed", "failed", "GitHub answered 403: Resource not accessible by integration."),
    approved("ask-run-by-hand", "byHand"),
    {
      ...asked,
      id: "ask-app-exists" as AskId,
      state: { status: "exists", run: { state: "byHand", why: null, url } },
    },
  ];
}
