// The requests of `?demo=1` for calls whose operation has no sentence of its own: what they send says what happens.
// packages/edge/src/v3/kernel/ask-demo.test.ts holds the calls and checks these texts against the Worker.
import {
  labelOf,
  line,
  type AskDecision,
  type AskId,
  type CardId,
  type MemberId,
  type RoomId,
} from "@kitshn/core/client";
import type { AskView } from "./model.ts";

export type Call = readonly [
  id: string,
  op: string,
  level: AskView["level"],
  card: readonly [id: string, name: string],
  intent: string | null,
  command: string,
  decision: AskDecision,
];
const CALLS: readonly Call[] = [
  [
    "ask-actions",
    "actions.configure",
    "control",
    ["shop", "Shop"],
    "I moved the report into the app, so that it no longer runs from my laptop.",
    "set the Actions of Shop (shop)",
    {
      headline: null,
      lines: [
        line.decides(
          "Action clear_cache runs in the service web, in its own folder. Whoever may use the app can start it. Command: bin/cache clear --all",
        ),
        line.decides(
          'Action nightly_report runs in the service worker, in its own folder. Whoever controls the app can start it. It also starts every day at 03:00 UTC. It gets every key of "Shop keys". Command: node report.js --mail team@example.com',
        ),
        line.decides(
          "Action reindex runs in the service web, in its own folder. Whoever may use the app can start it. It also starts when somebody calls its webhook with its token. Command: bin/reindex",
        ),
        line.detail('Action clear_cache · Title: "Clear the cache"'),
        line.detail('Action nightly_report · Its schedule: "0 3 * * *" (UTC)'),
        line.detail('Action nightly_report · Title: "Nightly report"'),
        line.detail("Action nightly_report · Stops after: 10 minutes"),
        line.detail('Action reindex · Title: "Rebuild the search"'),
      ],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-service",
    "service.publish",
    "control",
    ["status-page", "Status page"],
    "The status page is ready. It answered on my machine.",
    "service.publish control on card:status-page",
    {
      headline: null,
      lines: [
        line.decides("Command: node server.js --public --port 8080"),
        line.decides("Address: status.example.com"),
        line.open("Anyone on the internet can open this app. Everyone may view it."),
        line.decides("Port of the machine: 8080"),
        line.detail("Starts again: always"),
      ],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-link-repo",
    "github.link_repo",
    "control",
    ["shop", "Shop"],
    "So that a push to the repository deploys the shop.",
    "github.link_repo control on card:shop",
    {
      headline: null,
      lines: [
        line.decides("Workflows of this repository can deploy the app: example/shop"),
        line.decides("Previews deploy without a question for: everyone who can push to the repository"),
        line.decides("Previews also deploy without a question for: dana-example, sam-example"),
        line.decides('The app itself is deployed only from: refs/heads/main, "refs/tags/v*"'),
      ],
      undo: "call",
      access: "forever",
    },
  ],
  [
    "ask-all-keys",
    "secrets.inject",
    "control",
    ["shop-keys", "Shop keys"],
    "I need the keys to start the shop on this machine.",
    "secrets.inject control on card:shop-keys",
    {
      headline: null,
      lines: [line.decides("Reads every secret and every value of the app.")],
      undo: { lost: "The caller keeps the secrets that it reads." },
      access: "none",
    },
  ],
  [
    "ask-open-door",
    "ports.open_door",
    "use",
    ["game-server", "Game server"],
    null,
    "ports.open_door use on card:game-server",
    {
      headline: null,
      lines: [line.decides("Opens the port 25565 (TCP) for the IP address: 203.0.113.24")],
      undo: "call",
      access: { ms: 43200000 },
    },
  ],
  [
    "ask-remove-app",
    "compose.remove",
    "control",
    ["old-forum", "Old forum"],
    "Nobody has opened the forum since spring.",
    "compose.remove control on card:old-forum",
    {
      headline: null,
      lines: [
        line.decides("It stops answering at: forum.example.com"),
        line.decides("Deletes the volumes."),
        line.decides("kitshn keeps no backup of this app."),
      ],
      undo: { lost: "The app and the data in its volumes go for good." },
      access: "none",
    },
  ],
  [
    "ask-proxy-token",
    "proxy.issue_token",
    "control",
    ["prices-api", "Prices API"],
    "The price checker runs outside of kitshn.",
    'issue the proxy token price-checker for "Prices API" (prices-api)',
    {
      headline: null,
      lines: [
        line.decides('Whoever holds the token can call: GET "/v1/prices/*"'),
        line.decides("Whoever holds the token can call: POST /v1/quotes"),
        line.decides("The token works for: 90 days"),
      ],
      undo: "call",
      access: { ms: 7776000000 },
    },
  ],
  [
    "ask-site-rollback",
    "site.rollback",
    "control",
    ["garden-notes", "Garden notes"],
    "The new release shows an empty page.",
    "site.rollback control on card:garden-notes",
    {
      headline: null,
      lines: [line.decides("Starts the release of: 18 Dec 2026, 09:15:00 UTC (20261218091500-4f0c2ab)")],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-dispatch",
    "github.dispatch",
    "control",
    ["shop", "Shop"],
    "Version 2.4.0 passed all checks.",
    "github.dispatch control on card:shop",
    {
      headline: null,
      lines: [
        line.decides("Workflow: release.yml"),
        line.decides("Branch or tag: main"),
        line.decides("Input channel: production"),
        line.decides("Input version: 2.4.0"),
      ],
      undo: { lost: "Undo cannot take back what the run does." },
      access: "none",
    },
  ],
  [
    "ask-files",
    "files.delete",
    "control",
    ["photo-drop", "Photo drop"],
    null,
    "files.delete control on card:photo-drop",
    {
      headline: null,
      lines: [line.decides("Deletes every file of the app. The files that its visitors uploaded stay.")],
      undo: { lost: "Undo in History does not bring a file back." },
      access: "none",
    },
  ],
  [
    "ask-ten-actions",
    "actions.configure",
    "control",
    ["importer", "Importer"],
    "Each part of the import gets a button.",
    "set the Actions of Importer (importer)",
    {
      headline: null,
      lines: [
        line.decides(
          'Action step_01 runs in the service worker, in its own folder. Whoever controls the app can start it. It gets every key of "Shop keys", "Backup keys" (a later one wins a name that both have). Command: bin/import --part 1 --of 10 --from /data/import/incoming',
        ),
        line.decides(
          "Action step_02 runs in the service worker, in its own folder. Whoever may use the app can start it. Command: bin/import --part 2 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_03 runs in the service worker, in its own folder. Whoever may use the app can start it. Command: bin/import --part 3 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_04 runs in the service worker, in its own folder. Whoever controls the app can start it. Command: bin/import --part 4 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_05 runs in the service worker, in its own folder. Whoever may use the app can start it. Command: bin/import --part 5 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_06 runs in the service worker, in its own folder. Whoever may use the app can start it. Command: bin/import --part 6 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_07 runs in the service worker, in its own folder. Whoever controls the app can start it. Command: bin/import --part 7 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_08 runs in the service worker, in its own folder. Whoever may use the app can start it. Command: bin/import --part 8 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_09 runs in the service worker, in its own folder. Whoever may use the app can start it. Command: bin/import --part 9 --of 10 --from /data/import/incoming",
        ),
        line.decides(
          "Action step_10 runs in the service worker, in its own folder. Whoever controls the app can start it. Command: bin/import --part 10 --of 10 --from /data/import/incoming",
        ),
        line.detail('Action step_01 · Title: "Part 1"'),
        line.detail('Action step_02 · Title: "Part 2"'),
        line.detail('Action step_03 · Title: "Part 3"'),
        line.detail('Action step_04 · Title: "Part 4"'),
        line.detail('Action step_05 · Title: "Part 5"'),
        line.detail('Action step_06 · Title: "Part 6"'),
        line.detail('Action step_07 · Title: "Part 7"'),
        line.detail('Action step_08 · Title: "Part 8"'),
        line.detail('Action step_09 · Title: "Part 9"'),
        line.detail('Action step_10 · Title: "Part 10"'),
      ],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-long-command",
    "service.apply",
    "control",
    ["photo-archive", "Photo archive"],
    "This moves the old photos to the archive disk.",
    "service.apply control on card:photo-archive",
    {
      headline: null,
      lines: [
        line.decides(
          'Command: bash -c "set -euo pipefail\\nrsync --archive --delete /srv/photos/2010/ /mnt/archive/photos/2010/\\nrsync --archive --delete /srv/photos/2011/ /mnt/archive/photos/2011/\\nrsync --archive --delete /srv/photos/2012/ /mnt/archive/photos/2012/\\nrsync --archive --delete /srv/photos/2013/ /mnt/archive/photos/2013/\\nrsync --archive --delete /srv/photos/2014/ /mnt/archive/photos/2014/\\nrsync --archive --delete /srv/photos/2015/ /mnt/archive/photos/2015/\\nrsync --archive --delete /srv/photos/2016/ /mnt/archive/photos/2016/\\nrsync --archive --delete /srv/photos/2017/ /mnt/archive/photos/2017/\\nrsync --archive --delete /srv/photos/2018/ /mnt/archive/photos/2018/\\nrsync --archive --delete /srv/photos/2019/ /mnt/archive/photos/2019/\\nrsync --archive --delete /srv/photos/2020/ /mnt/archive/photos/2020/\\nrsync --archive --delete /srv/photos/2021/ /mnt/archive/photos/2021/\\nrsync --archive --delete /srv/photos/2022/ /mnt/archive/photos/2022/\\nrsync --archive --delete /srv/photos/2023/ /mnt/archive/photos/2023/\\nrm -rf /srv/photos"',
        ),
        line.decides("Address: (none)"),
        line.detail("Starts again: on-failure"),
        line.decides("Folder: /srv"),
        line.decides("Variables (values hidden): ARCHIVE_PASSWORD, ARCHIVE_USER"),
      ],
      undo: "call",
      access: "none",
    },
  ],
];

/** Where kitshn put the card (`askText`). */
const spotOf = (command: string, label: string) => {
  const at = command.indexOf(label);
  return at < 0 ? {} : { spots: [{ at, length: label.length, is: "card" as const }] };
};
export const demoCallAsks = (now: number): AskView[] => asksOf(CALLS, now);
export const asksOf = (calls: readonly Call[], now: number): AskView[] =>
  calls.map(([id, op, level, [cardId, name], intent, command, decision]) => ({
    id: id as AskId,
    caller: { id: "claude-laptop" as MemberId, name: "claude-laptop", verifier: "token" },
    approver: "you",
    card: { id: cardId as CardId, name },
    room: { id: "home-lab" as RoomId, name: "Home lab" },
    op,
    level,
    command,
    ...spotOf(command, labelOf(name, cardId)),
    decision,
    intent,
    requested: "once",
    needsPasskey: false,
    review: `demo-${id}`,
    expiresAt: now + 35 * 60_000,
    state: { status: "pending" },
    placeRunsOn: null,
    choices: null,
    chosenPlaceId: null,
    deploy: null,
  }));
