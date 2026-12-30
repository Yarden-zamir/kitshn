// The requests of the demo (packages/ui/src/ask/demo-calls.ts) say what the contracts here say of the same calls.
import {
  afterOf,
  type AskDecision,
  buildGraph,
  cardTarget,
  inputLines,
  labeledLines,
  askText,
  renderAsk,
  said,
  type After,
  type AnyShows,
  type AskNames,
  type AskTemplate,
  labelOf,
  type CardId,
} from "@kitshn/core";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { ActiveConfig } from "@kitshn/core/active-site";
import { M, card, leaf, onCard, onRoom, room, wire, world } from "../../../../core/src/testkit.ts";
import { demoCallAsks } from "../../../../ui/src/ask/demo-calls.ts";
import { demoChangeAsks } from "../../../../ui/src/ask/demo-changes.ts";
import { demoDeployAsks } from "../../../../ui/src/ask/demo-deploy.ts";
import { demoMapAsks } from "../../../../ui/src/ask/demo-map.ts";
import { demoReleaseAsks } from "../../../../ui/src/ask/demo-releases.ts";
import { contracts } from "../../../scripts/operations.ts";
import { configureNeeds } from "../plugins/site-config.ts";
import { SERVES_NOTHING, releaseLines, releaseTitle, type ReleaseView } from "../plugins/release-shows.ts";
import { moreThanHeld } from "./gives.ts";
import {
  accessOf,
  classified,
  decisionOf,
  giftLines,
  proposedEffects,
  requirementsText,
  type AskSpec,
} from "./asks.ts";
import { changedLines } from "./version-lines.ts";

interface Contract {
  readonly input: Schema.Decoder<{ readonly cardId: string }>;
  readonly ask?: AskTemplate;
  readonly shows: AnyShows;
  readonly after: After;
}
const ops = contracts({} as never).all as unknown as Readonly<Record<string, Contract>>;

const NAMES: Readonly<Record<string, string>> = {
  "shop-keys": "Shop keys",
  "backup-keys": "Backup keys",
  shop: "Shop",
};
const names: AskNames = {
  card: (id) => said`${NAMES[id] ?? id}`,
  room: (id) => said`${id}`,
  member: (id) => said`${id}`,
  author: () => "bob",
  caller: () => "alice",
  features: () => ({}),
  storedActions: (_cardId, actions) => actions,
  open: (id) => id === "status-page",
  uses: () => false,
  spends: () => false,
  machineOf: () => null,
  onMachine: () => false,
  icon: () => null,
  config: (id) => (id === "game-server" ? { driver: "port", port: 25565, protocol: "tcp" } : null),
  hostnames: (id) => (id === "old-forum" ? ["forum.example.com"] : []),
  preview: () => false,
  proxies: () => [],
  builds: () => [],
  repository: () => ({ settings: null, also: [], hidden: 0 }),
  previousRelease: () => "20261218091500-4f0c2ab",
  starts: () => [],
  machine: () => null,
  maybeOld: () => false,
  held: () => undefined,
  versionAt: () => null,
  branch: () => null,
  backedUp: () => false,
  hostnamesElsewhere: () => [],
  setAt: () => null,
  backupTime: () => null,
};

const step = (n: number) => String(n).padStart(2, "0");
/** What the agent calls, by the id of the request. */
const CALLS: Readonly<Record<string, object>> = {
  "ask-actions": {
    actions: {
      clear_cache: {
        title: "Clear the cache",
        level: "use",
        service: "web",
        run: ["bin/cache", "clear", "--all"],
      },
      nightly_report: {
        title: "Nightly report",
        level: "control",
        service: "worker",
        run: ["node", "report.js", "--mail", "team@example.com"],
        schedule: "0 3 * * *",
        secrets: ["shop-keys"],
        timeoutMs: 600_000,
      },
      reindex: {
        title: "Rebuild the search",
        level: "use",
        service: "web",
        run: ["bin/reindex"],
        trigger: "webhook",
      },
    },
  },
  "ask-service": {
    command: ["node", "server.js", "--public", "--port", "8080"],
    hostnames: ["status.example.com"],
    port: 8080,
    key: "k".repeat(43),
    restart: "always",
  },
  "ask-link-repo": {
    repo: "example/shop",
    previewTrust: "same-repo",
    trustedActors: ["dana-example", "sam-example"],
    trustedRefs: ["refs/heads/main", "refs/tags/v*"],
  },
  "ask-all-keys": { keys: null },
  "ask-open-door": { ip: "203.0.113.24" },
  "ask-remove-app": { volumes: true },
  "ask-proxy-token": {
    name: "price-checker",
    rules: [
      { methods: ["GET"], path: "/v1/prices/*" },
      { methods: ["POST"], path: "/v1/quotes" },
    ],
    expiresInDays: 90,
  },
  "ask-site-rollback": {},
  "ask-dispatch": {
    workflow: "release.yml",
    ref: "main",
    inputs: { channel: "production", version: "2.4.0" },
  },
  "ask-files": { path: null },
  "ask-ten-actions": {
    actions: Object.fromEntries(
      Array.from({ length: 10 }, (_, at) => [
        `step_${step(at + 1)}`,
        {
          title: `Part ${at + 1}`,
          level: at % 3 === 0 ? "control" : "use",
          service: "worker",
          run: ["bin/import", "--part", String(at + 1), "--of", "10", "--from", "/data/import/incoming"],
          ...(at === 0 ? { secrets: ["shop-keys", "backup-keys"] } : {}),
        },
      ]),
    ),
  },
  "ask-long-command": {
    command: [
      "bash",
      "-c",
      [
        "set -euo pipefail",
        ...Array.from(
          { length: 14 },
          (_, at) => `rsync --archive --delete /srv/photos/${2010 + at}/ /mnt/archive/photos/${2010 + at}/`,
        ),
        "rm -rf /srv/photos",
      ].join("\n"),
    ],
    cwd: "/srv",
    env: { ARCHIVE_USER: "archive", ARCHIVE_PASSWORD: "not-on-the-page" },
  },
};

const asks = demoCallAsks(Date.UTC(2026, 11, 21, 12));
describe("the demo requests", () => {
  it("covers each call", () => {
    expect(asks.map(({ id }) => id)).toEqual(Object.keys(CALLS));
  });

  it.each(asks)("$id says what the Worker says", (ask) => {
    const op = ops[ask.op]!;
    const input = Schema.decodeUnknownSync(op.input)({ cardId: ask.card!.id, ...CALLS[ask.id] });
    const shown = labelOf(ask.card!.name, ask.card!.id);
    const render = (card: string) => renderAsk(op.ask!, input, { card });
    const { text, spots } = op.ask
      ? askText(render(shown), [{ id: shown, shown, is: "card", render }])
      : {
          text: requirementsText(ask.op, [{ ...cardTarget(ask.card!.id), level: ask.level, op: null }]),
          spots: [],
        };
    expect({ command: ask.command, spots: ask.spots ?? [], decision: ask.decision }).toEqual({
      command: text,
      spots,
      decision: decisionOf(
        classified(
          inputLines(op, input, names, false),
          afterOf(op.after, input) as Pick<AskDecision, "undo" | "access">,
        ) as never,
      ),
    });
  });
});

const files = (names: Readonly<Record<string, string>>) =>
  Object.entries(names).map(([path, sha256]) => ({ path, sha256, contentType: "text/html" }));
const control = { read: "control", create: "use", update: "author", delete: "author" } as const;
const view = { ...control, read: "view" } as const;
/** An app for a trip with a collection for each part of it. */
const TRIP = [
  ..."activities addresses albums answers bookings budget checklists comments contacts days documents drivers".split(
    " ",
  ),
  ..."expenses flights guests hotels ideas invites luggage meals notes payments places polls receipts".split(
    " ",
  ),
  ..."reminders routes tasks tickets votes".split(" "),
];
const trip = (notes: typeof view | typeof control): ActiveConfig => ({
  collections: Object.fromEntries(TRIP.map((name) => [name, { rules: name === "notes" ? notes : control }])),
});
/** A guest book whose newest entries stand on its first page. `more`: what the release adds to its hook. */
const guests = (columns: string, more: object = {}): ActiveConfig => ({
  collections: { entries: { rules: control } },
  hooks: {
    newsletter: {
      target: { kind: "card", cardId: "api" as CardId, path: "/subscribe" },
      grantedBy: AGENT,
      ...more,
    },
  },
  ops: { announce: { cardId: "api" as CardId, op: "site.kv_set", grantedBy: "dana" } },
  queries: { latest: { sql: `SELECT ${columns} FROM rows WHERE collection = 'entries'` } },
});
const PAGES = { "assets/app.js": "1", "assets/style.css": "1", "index.html": "1" };
const COMMIT = "4f0c2ab91d37e6c05b8f2a7de1934c60a5b7f812";

const AGENT = M("agent");
/** What each release sends, and the app before it. */
type Release = Pick<ReleaseView, "before" | "hostnames"> & {
  readonly features?: ActiveConfig;
  /** Everyone may open the app. */
  readonly open?: true;
  readonly manifest: Omit<ReleaseView["manifest"], "key" | "commit">;
};
const live = (all: Readonly<Record<string, string>>) => ({ files: files(all), serves: SERVES_NOTHING });
const RELEASES: Readonly<Record<string, Release>> = {
  "ask-release-files": {
    before: live({
      ...PAGES,
      "about.html": "1",
      "team.html": "1",
      "old-prices.html": "1",
      "de/index.html": "1",
    }),
    hostnames: ["report.example.com"],
    features: { collections: { notes: {}, votes: {} } },
    manifest: {
      files: files({
        "about.html": "2",
        "assets/app.js": "2",
        "assets/charts.js": "1",
        "assets/style.css": "2",
        "de/index.html": "2",
        "index.html": "2",
        "prices.html": "1",
        "sources.html": "1",
        "team.html": "1",
      }),
    },
  },
  "ask-release-shares": {
    before: live(PAGES),
    hostnames: ["report.example.com"],
    features: {
      collections: { entries: { rules: control } },
      uploads: { enabled: true, read: "control", create: "use", delete: "control" },
    },
    manifest: {
      files: files({ ...PAGES, "index.html": "2" }),
      active: {
        collections: { entries: { rules: view } },
        uploads: { enabled: true, read: "view", create: "use", delete: "control" },
      },
    },
  },
  "ask-release-one": {
    before: live(PAGES),
    hostnames: ["trip.example.com"],
    features: trip(control),
    manifest: { files: files(PAGES), active: trip(view) },
  },
  "ask-release-open": {
    before: live(PAGES),
    hostnames: ["guests.example.com"],
    features: guests("data_json"),
    open: true,
    manifest: {
      files: files(PAGES),
      active: guests("data_json, created_by", {
        turnstile: { secretStore: { storeId: "guest-book" as CardId, key: "TURNSTILE" } },
      }),
    },
  },
  "ask-move-to-site": {
    before: null,
    hostnames: ["blog.example.com"],
    manifest: {
      files: files(PAGES),
      active: {
        collections: {
          comments: { rules: { read: "view", create: "use", update: "author", delete: "author" } },
        },
        hooks: {
          newsletter: {
            target: { kind: "card", cardId: "api" as CardId, path: "/subscribe" },
            turnstile: { secretStore: { storeId: "blog-prod" as CardId, key: "TOKEN" } },
          },
        },
      },
    },
  },
};
const named = (id: string, name: string, roomId: string) => ({ ...card(id, roomId), name });
const graph = buildGraph(
  world([wire("owner", onRoom("kitshn"), "alice", { level: "control" })], {
    rooms: [
      { ...room("home-lab"), name: "Home lab" },
      { ...room("sites"), name: "Sites" },
    ],
    cards: [
      named("report", "Report", "home-lab"),
      named("trip-planner", "Trip planner", "home-lab"),
      named("guest-book", "Guest book", "home-lab"),
      named("blog-prod", "blog", "sites"),
      named("api", "api", "sites"),
      { ...card("place-edge", "private", { place: true }), name: "Cloudflare edge" },
    ],
  }),
);

const releases = [
  ...demoReleaseAsks(Date.UTC(2026, 11, 21, 12)),
  ...demoDeployAsks(Date.UTC(2026, 11, 21, 12)).filter(({ op }) => op === "release.deploy"),
];
describe("the demo releases", () => {
  it("covers each release", () => {
    expect(releases.map(({ id }) => id)).toEqual(Object.keys(RELEASES));
  });

  it.each(releases)("$id says what the Worker says", (ask) => {
    const { features = {}, before, hostnames, manifest, open = false } = RELEASES[ask.id]!;
    const transition = ask.deploy?.transition;
    const cardId = (transition?.cardId ?? ask.card!.id) as string;
    const release: ReleaseView = {
      cardId,
      machine: null,
      moves: transition != null,
      before,
      hostnamesBefore: hostnames,
      hostnames,
      serves: SERVES_NOTHING,
      manifest: { key: "site", commit: COMMIT, ...manifest },
      artifactDigest: "9c1185a5c5e9fc54612808977ee8f548b2258d31ddadef707ba19a2d6f6b1f4e",
    };
    const need = (op: string) => ({ ...onCard(cardId), level: "control", op });
    const spec = {
      op: "release.deploy",
      requirements: [
        need("release.deploy"),
        ...configureNeeds({ cardId: cardId as CardId, active: manifest.active ?? {} })
          .slice(manifest.active === undefined ? 1 : 0)
          .map((each) => ({ op: "site.configure", ...each })),
        ...(transition
          ? [need("cf-app.teardown"), { ...onRoom("sites"), level: "control", op: "release.deploy" }]
          : []),
      ],
      ...(transition ? { deploy: { transition } } : {}),
    } as unknown as AskSpec;
    const says: AskNames = {
      ...names,
      card: (id) => said`${graph.cards.get(id as never)?.name ?? id}`,
      features: () => features,
      caller: () => AGENT,
      member: (id) => said`${id === AGENT ? ask.caller.name : id}`,
      open: () => open,
    };
    const lines = [...proposedEffects(graph, spec, 1).lines, ...releaseLines(release, says)];
    const { undo, access } = ask.decision;
    const label = labelOf(graph.cards.get(cardId as never)!.name, cardId);
    const command = releaseTitle(release, label);
    expect({ command: ask.command, spots: ask.spots ?? [], decision: ask.decision }).toEqual({
      command,
      spots: [{ at: command.indexOf(label), length: label.length, is: "card" }],
      decision: decisionOf(classified(lines, { undo, access }) as never),
    });
  });
});

it("the demo Undo says what the Worker says", () => {
  const mapWith = (roomId: string) =>
    buildGraph(
      world(
        [
          wire("owner", onRoom("kitshn"), "alice", { level: "control" }),
          wire("open", onRoom("family"), "everyone"),
          wire("ci", onRoom("home-lab"), "ci", { level: "use" }),
        ],
        {
          rooms: [
            { ...room("family"), name: "Family" },
            { ...room("home-lab"), name: "Home lab" },
          ],
          cards: [{ ...card("photos", roomId), name: "Holiday photos" }],
        },
      ),
    );
  const [ask] = demoMapAsks(Date.UTC(2026, 11, 21, 12));
  const need = { ...onCard("photos"), level: "control", op: "change.undo" };
  const spec = { op: "change.undo", requirements: [need] } as unknown as AskSpec;
  const { lines, gained } = proposedEffects(mapWith("home-lab"), spec, 1, undefined, mapWith("family"));
  // The map of the tests writes its Members small.
  const said = lines.map((each) => ({ ...each, text: each.text.replaceAll("everyone", "Everyone") }));
  expect(ask!.decision).toEqual(
    decisionOf(classified(said, { undo: "history", access: accessOf(gained) }) as never),
  );
});

it("the demo move that an owner decides says what the Worker says", () => {
  const mapWith = (roomId: string) =>
    buildGraph(
      world(
        [
          wire("owner", onRoom("kitshn"), "bob", { level: "control" }),
          wire("family", onRoom("family"), "alice", { level: "control" }),
          wire("agent", onRoom("kitshn"), "agent", { level: "control", ops: ["*"] }),
        ],
        {
          rooms: [
            { ...room("family"), name: "Family" },
            { ...room("home-lab"), name: "Home lab" },
          ],
          cards: [{ ...card("photos", roomId), name: "Holiday photos" }],
          members: [{ ...leaf("agent", "token"), name: "claude-laptop" }],
        },
      ),
    );
  const [, ask] = demoMapAsks(Date.UTC(2026, 11, 21, 12));
  const [before, after] = [mapWith("home-lab"), mapWith("family")];
  const caller = M("agent");
  const gifts = moreThanHeld(before, after, [{ memberId: caller, passkey: false }], false, 1);
  const says = {
    ...names,
    card: (id: string) => said`${after.cards.get(id as CardId)!.name}`,
    member: (id: string) => said`${after.members.get(M(id))!.name}`,
  };
  const spec = {
    op: "card.move",
    requirements: [{ ...onCard("photos"), level: "control", op: "card.move" }],
  } as unknown as AskSpec;
  const { lines, headline, gained } = proposedEffects(
    before,
    spec,
    1,
    undefined,
    after,
    undefined,
    false,
    () => true,
  );
  const review = classified([...giftLines(before, after, gifts, caller, says), ...lines], {
    undo: "history",
    access: accessOf(gained),
    headline,
  });
  expect(ask!.decision).toEqual(decisionOf(review as never));
});

const KEYS =
  "API_URL CACHE_TTL CURRENCY DEFAULT_LANGUAGE FEATURE_CARDS FEATURE_GIFTS FEATURE_WISHLIST IMAGE_HOST LOG_LEVEL MAIL_FROM MAX_CART_ITEMS PAGE_SIZE PAYMENT_MODE REGION RETURN_DAYS SEARCH_URL SHIPPING_ZONES SUPPORT_MAIL TAX_REGION THEME".split(
    " ",
  );
const hidden = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, "hidden"]));
const SHOP = {
  module: "export default {}",
  hostnames: ["shop.example.com"],
  crons: ["0 3 * * *"],
  vars: hidden(KEYS),
  secrets: hidden(["MAIL_PASSWORD", "PAYMENT_KEY", "SESSION_KEY"]),
  kv: ["CARTS"],
};
const NEXT_COMMIT = "b81d3c5e0f2a49675d1e8c3b7a90f4d26e5c1b08";
/** What each deploy sends besides what runs. */
const CHANGES: Readonly<Record<string, object>> = {
  "ask-worker-changes": {
    module: "export default { changed: true }",
    crons: ["0 3 * * *", "0 15 * * *"],
    vars: hidden([...KEYS.filter((key) => key !== "FEATURE_WISHLIST"), "FEATURE_REVIEWS"]),
    compatibilityDate: "2026-12-01",
  },
  "ask-worker-same": {},
};
const changes = demoChangeAsks(Date.UTC(2026, 11, 21, 12));
describe("the demo deploys to an app that runs", () => {
  it("covers each deploy", () => {
    expect(changes.map(({ id }) => id)).toEqual(Object.keys(CHANGES));
  });
  it.each(changes)("$id says what the Worker says", (ask) => {
    const op = ops[ask.op]!;
    const says = (more: object) => {
      const input = Schema.decodeUnknownSync(op.input)({ cardId: ask.card!.id, ...SHOP, ...more });
      return {
        lines: labeledLines(op, input, names, false),
        content: JSON.stringify({ ...SHOP, ...more }.module),
        commit: {
          repoId: "7",
          repo: "example/shop",
          sha: more === CHANGES["ask-worker-changes"] ? NEXT_COMMIT : COMMIT,
        },
      };
    };
    const now = says(CHANGES[ask.id]!);
    expect(ask.decision.lines).toEqual(
      changedLines(says({}), now, now.lines).map(({ text, kind }) => ({ text, kind })),
    );
  });
});
