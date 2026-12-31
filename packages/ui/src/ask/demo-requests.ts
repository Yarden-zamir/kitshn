// The account requests of `?demo=1`: the same list that an installation with sign-in serves, with a fake authority.
import { endText, line, type RequestResponse, type RequestView } from "@kitshn/core/client";
import type { RequestSource } from "./RequestInbox.tsx";

const MINUTE = 60_000;
const account = { origin: "https://home.example.com", member: "you@example.com", installation: "home" };

const seeded = (now: number): RequestView[] => [
  {
    id: "request-share",
    installation: "home",
    caller: "dana@example.com",
    originDevice: null,
    op: "wire.set",
    target: "Journal",
    text: "give family use on the card journal: ops (none), asks (none), passkey false, until (none)",
    effects: [
      "Family can use Journal, with no end.",
      "Now that is dana, sam and you. Later members get it too.",
    ],
    decision: {
      headline: "Family can use Journal, with no end.",
      lines: [
        "Family can use Journal, with no end.",
        "Now that is dana, sam and you. Later members get it too.",
      ].map(line.change),
      undo: "history",
      access: "forever",
    },
    expiresAt: now + 25 * MINUTE,
    state: "pending",
    rows: [
      {
        id: "dana",
        kind: "approval",
        label: "Dana, who shares Journal",
        answered: true,
        validUntil: null,
        actions: [],
        nonce: null,
      },
      {
        id: "you",
        kind: "approval",
        label: "A second owner of Journal",
        answered: false,
        validUntil: null,
        actions: ["approve", "deny"],
        nonce: "demo",
      },
    ],
  },
  {
    id: "request-verify",
    installation: "home",
    caller: "you@example.com",
    originDevice: "Chrome on a Mac",
    login: { since: now - 90 * MINUTE, current: false, shared: false },
    op: "release.deploy",
    target: "Trek planning",
    text: 'release a new version of "Trek planning" (trek-planning) at https://trek.example.com',
    effects: [],
    decision: { headline: null, lines: [], undo: "call", access: "none" },
    expiresAt: now + 8 * MINUTE,
    state: "pending",
    rows: [
      {
        id: "verify",
        kind: "verification",
        label: "Your passkey",
        answered: false,
        validUntil: null,
        actions: ["verify"],
        nonce: "demo",
      },
    ],
  },
];

/** What the person of the demo asked: one waits for somebody, and one for them to do it again. */
const asked = (now: number): RequestView[] => {
  const until = now + 30 * 24 * 60 * MINUTE;
  const headline = `Kim can use Recipes, ${endText(until)}.`;
  const row = (label: string, answered: boolean) => ({
    id: label,
    kind: "approval" as const,
    label,
    answered,
    validUntil: null,
    actions: [],
    nonce: null,
  });
  const base = {
    installation: "home",
    caller: account.member,
    originDevice: null,
    effects: [],
    expiresAt: now + 25 * MINUTE,
  };
  return [
    {
      ...base,
      id: "request-asked",
      op: "wire.set",
      target: "Recipes",
      text: "give kim use on the card recipes",
      decision: { headline, lines: [line.change(headline)], undo: "history", access: { until } },
      state: "pending",
      rows: [row("Dana", true), row("Robin", false)],
    },
    {
      ...base,
      id: "request-approved",
      op: "card.move",
      target: "Trek planning",
      text: "move the card trek-planning to the Room Trips",
      decision: { headline: null, lines: [], undo: "history", access: "none" },
      state: "ready",
      rows: [row("Dana", true), row("Robin", true)],
    },
  ];
};

/** Not in the list: `/ask/request-run?demo=1&request=1` shows what happens with the workflow run that asked. */
const answered = (now: number): RequestView => ({
  id: "request-run",
  installation: "home",
  caller: "acme/shop",
  originDevice: null,
  op: "release.deploy",
  target: "Shop",
  text: 'release a new version of "Shop" (shop) at https://shop.example.com',
  effects: [],
  decision: {
    headline: null,
    lines: [
      line.change("Only files change: 2 changed. What the app does and who can open it stay the same."),
    ],
    undo: "call",
    access: "none",
  },
  expiresAt: now + 600 * MINUTE,
  state: "ready",
  run: {
    state: "retries",
    why: "GitHub answered 403: Resource not accessible by integration.",
    url: "https://github.com/acme/shop/actions/runs/1",
  },
  rows: ["Dana", "You"].map((label) => ({
    id: label,
    kind: "approval" as const,
    label,
    answered: true,
    validUntil: null,
    actions: [],
    nonce: null,
  })),
});

/** Not in the list: `/ask/request-ran?demo=1&request=1` shows a request of another login that ran already. */
const ran = (now: number): RequestView => ({
  id: "request-ran",
  installation: "home",
  caller: "you@example.com",
  originDevice: "Chrome on a Mac",
  login: { since: now - 90 * MINUTE, current: false, shared: false },
  op: "exec.run",
  target: "card:studio",
  names: { caller: "you@example.com", target: "Studio" },
  text: "run a command on Studio",
  command: {
    argv: ["brew", "upgrade"],
    facts: [{ label: "Folder", value: "/Users/you" }],
    variables: [],
    input: "none",
  },
  ran: "well",
  effects: [],
  decision: { headline: null, lines: [], undo: "call", access: "none" },
  expiresAt: now - 10 * MINUTE,
  state: "consumed",
  rows: [
    {
      id: "dana",
      kind: "approval",
      label: "Dana",
      answered: true,
      validUntil: null,
      actions: [],
      nonce: null,
    },
  ],
});

const BACKUP = `#!/usr/bin/env -S bash -euo pipefail
# Copies the photos to the second disk and checks the copy.
from=/srv/photos
to="/mnt/backup/$1"

if ! mountpoint -q /mnt/backup; then
  echo "The second disk is not there." >&2
  exit 1
fi

mkdir -p "$to"
rsync --archive --delete --exclude=.cache/ "$from/" "$to/"

# Each file has to be the same on both sides.
cd "$from"
find . -type f -not -path './.cache/*' -print0 |
  sort -z |
  xargs -0 sha256sum > /tmp/photos.sha256
cd "$to"
sha256sum --check --quiet /tmp/photos.sha256
rm /tmp/photos.sha256

# Copies that are older than eight weeks go.
find /mnt/backup -mindepth 1 -maxdepth 1 -type d -mtime +56 -print0 |
  while IFS= read -r -d '' old; do
    echo "Removing $old"
    rm -rf -- "$old"
  done

df -h /mnt/backup
`;
/** Not in the list: a whole script for a machine, `/ask/request-script?demo=1&request=1` and `request-script-long`. */
const script = (
  now: number,
  id: string,
  text: string,
  name: string,
  words: readonly string[],
): RequestView => {
  const program = text.startsWith("#!/usr/bin/env -S")
    ? ["/usr/bin/env", "-S bash -euo pipefail"]
    : ["/usr/bin/env", "python3"];
  return {
    id,
    installation: "home",
    caller: "dana@example.com",
    originDevice: null,
    op: "exec.run",
    target: "studio",
    names: { caller: "Dana", target: "Studio" },
    text: "run a script on studio",
    effects: [],
    command: {
      argv: [...program, text, ...words],
      script: { at: program.length, name },
      facts: [
        { label: "Machine", value: "Studio" },
        { label: "As the user", value: "dana" },
        { label: "Folder", value: "the home folder" },
        { label: "What it runs", value: "this script, and the programs in it as they are at that moment" },
        { label: "Input", value: "none" },
      ],
      variables: [],
      input: "none",
    },
    decision: {
      headline: null,
      lines: [],
      undo: { lost: "Undo cannot take back what a command did." },
      access: "none",
    },
    expiresAt: now + 25 * MINUTE,
    state: "pending",
    rows: [
      {
        id: "you",
        kind: "approval",
        label: "An owner of Studio",
        answered: false,
        validUntil: null,
        actions: ["approve", "deny"],
        nonce: "demo",
      },
    ],
  };
};
const COUNT = `#!/usr/bin/env python3
import os
print(len(os.listdir("/srv/photos")), "photos")
`;

export function demoRequests(): RequestSource {
  const now = Date.now();
  let requests = [
    ...seeded(now),
    ...asked(now),
    answered(now),
    ran(now),
    ...[
      script(now, "request-script", COUNT, "count.py", []),
      script(now, "request-script-long", BACKUP, "backup.sh", ["2026-12-26"]),
    ].filter(({ id }) => location.pathname.endsWith(`/${id}`)),
  ];
  const answer = async (response: RequestResponse) => {
    requests = requests.map((request) =>
      request.id === response.requestId
        ? { ...request, state: response.action === "deny" ? ("denied" as const) : ("ready" as const) }
        : request,
    );
  };
  return {
    ...account,
    load: async () => ({ ...account, requests }),
    subscribe: () => () => {},
    respond: answer,
    verify: answer,
    disown: async (id) => {
      const ended = requests.find((request) => request.id === id)?.state === "consumed";
      requests = requests.filter((request) => request.id !== id);
      return ended
        ? "Chrome on a Mac is signed out. What the request did stays. Undo it by hand."
        : "Chrome on a Mac is signed out, and the request is closed.";
    },
    takeBack: async (id) => {
      requests = requests.map((request) =>
        request.id === id ? { ...request, state: "cancelled" as const } : request,
      );
    },
    reconnect: async () => {},
  };
}
