// The account requests of `?demo=1`: the same list that an installation with sign-in serves, with a fake authority.
import { line, type RequestResponse, type RequestView } from "@kitshn/core/client";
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
    effects: ["Family gains full use on Journal permanently.", "Current recipients (3) · dana, sam, you."],
    decision: {
      headline: "Family gains full use on Journal permanently.",
      lines: [
        "Family gains full use on Journal permanently.",
        "Current recipients (3) · dana, sam, you.",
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

export function demoRequests(): RequestSource {
  let requests = [...seeded(Date.now()), answered(Date.now()), ran(Date.now())];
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
    reconnect: async () => {},
  };
}
