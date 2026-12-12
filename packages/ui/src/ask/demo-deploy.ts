// The first-deploy Asks of `?demo=1` (`deploy.ensure_card`): one whose suggested Room does not exist yet, with Wires
// that need new Members and one that kitshn skips, and one into an existing Room that opens the app to everyone.
import type { AskId, CardId, MemberId, RoomId } from "@kitshn/core/client";
import type { AskView, DeployPart, SuggestedWire } from "./model.ts";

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
  } as const;
  return [
    {
      ...base,
      id: "ask-first-deploy" as AskId,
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
      effects: [
        "Retire Worker script kitshn-blog",
        "Permanently delete KV namespace CACHE",
        "Permanently delete any Durable Object data of the Worker",
        "control on blog · release.deploy",
        "control on blog · site.configure",
        "use on api · site.configure",
        "control on blog · secrets.read.TOKEN",
        "control on blog · cf-app.teardown",
        "control on Sites · release.deploy",
      ],
      caller: { id: "blog-repo" as MemberId, name: "example/team-with-a-long-name/blog", verifier: "repo" },
      card: null,
      room: { id: "sites" as RoomId, name: "Sites" },
      command:
        "release.deploy blog-prod in Room sites. Move from cf-worker on place-edge to site on place-edge, retire Worker script kitshn-blog. Delete KV namespace CACHE, any Durable Object data of the Worker (cannot be undone). Hosts blog.example.com. 3 files, replace Active Site config.",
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
          additionalEffects: [
            "Replace Active Site config",
            "Use api",
            "Read secret TOKEN from blog (blog-prod)",
          ],
          from: "cf-worker",
          fromPlaceId: "place-edge" as CardId,
          fromPlaceName: "place-edge",
          toPlaceId: "place-edge" as CardId,
          toPlaceName: "place-edge",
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
