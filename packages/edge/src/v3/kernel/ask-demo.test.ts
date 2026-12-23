// The requests of the demo (packages/ui/src/ask/demo-calls.ts) say what the contracts here say of the same calls.
import {
  afterOf,
  type AskDecision,
  cardTarget,
  inputLines,
  askText,
  renderAsk,
  said,
  type After,
  type AnyShows,
  type AskNames,
  type AskTemplate,
  labelOf,
} from "@kitshn/core";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { demoCallAsks } from "../../../../ui/src/ask/demo-calls.ts";
import { contracts } from "../../../scripts/operations.ts";
import { classified, decisionOf, requirementsText } from "./asks.ts";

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
  config: (id) => (id === "game-server" ? { driver: "port", port: 25565, protocol: "tcp" } : null),
  hostnames: () => [],
  preview: () => false,
  proxies: () => [],
  previousRelease: () => "20261218091500-4f0c2ab",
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
      ? askText(render(shown), [{ shown, is: "card", render }])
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
