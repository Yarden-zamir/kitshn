// The demo of the Events of a card: subscriptions of the repo card example/riffle (two builds that go to GitHub
// Actions when no machine can, and an op of dana's), of riffle, of studio and of the uploads of trek-site, and
// deliveries in every state. Replay, Cancel and Delete change the demo state as the Worker would.
import type {
  CardId,
  DeliveryState,
  DeliveryView,
  EventEnvelope,
  MemberId,
  SubscriptionSpec,
  SubscriptionView,
} from "@kitshn/core/client";
import { HIDDEN_RUN } from "@kitshn/core/client";
import type { PluginOpResult } from "../lib/op.ts";
import { DEMO_VIEWER } from "../ask/demo.ts";
import type { EventsSource } from "./events.ts";

const MINUTE = 60_000;
const SHA = "9f3c2a1d84e6b0c55f1a2e3d4c5b6a7980f1e2d3";

const subscription = (
  id: string,
  spec: Partial<SubscriptionSpec> & Pick<SubscriptionSpec, "on" | "handler">,
  owner: string = DEMO_VIEWER,
  at = 0,
): SubscriptionView => ({
  version: 1,
  id,
  owner,
  spec: { where: { subject: "riffle-gh" as CardId }, ...spec } as SubscriptionSpec,
  createdAt: at,
  updatedAt: at,
});

function seed(now: number): { subscriptions: SubscriptionView[]; deliveries: DeliveryView[] } {
  const subscriptions = [
    subscription("sub-ci", {
      on: "github.pushed",
      where: { subject: "riffle-gh" as CardId, match: { branch: "main" } },
      runOn: "place:docker" as MemberId,
      handler: { kind: "command", run: "bun install && bun run build" },
      debounce: { key: "branch", period: 30_000 },
      fallback: "build.yml",
    }),
    subscription("sub-pr", {
      on: "github.pr_synced",
      runOn: "t3-studio" as MemberId,
      handler: { kind: "command", run: "bun install && bun test" },
      concurrency: { mode: "cancel-previous", key: "pr" },
      fallback: "build.yml",
    }),
    subscription(
      "sub-check",
      {
        on: "github.pr_synced",
        handler: {
          kind: "op",
          op: "github.set_check_run",
          input: { cardId: "riffle-gh", name: "kitshn review", status: "queued" },
        },
      },
      "dana",
    ),
    subscription("sub-mac", {
      on: "github.tagged",
      where: { subject: "riffle-gh" as CardId },
      runOn: "t3-studio" as MemberId,
      handler: { kind: "command", run: 'scripts/mac-build.sh "$KITSHN_SHA" "$KITSHN_TAG"' },
      files: ["release/*.dmg", "release/latest-mac.yml"],
    }),
    subscription("sub-crash", {
      on: "service.crashed",
      where: { subject: "riffle" as CardId },
      handler: { kind: "op", op: "action.run", input: { cardId: "riffle", action: "restart", detach: true } },
    }),
    subscription(
      "sub-ended",
      {
        on: "job.ended",
        where: { subject: "riffle" as CardId },
        runOn: "t3-studio" as MemberId,
        // A controller of the subject sees someone else's subscription without its command (K-2111).
        handler: { kind: "command", run: HIDDEN_RUN },
      },
      "dana",
    ),
    subscription("sub-login", {
      on: "place.login",
      where: { subject: "studio" as CardId },
      runOn: "t3-studio" as MemberId,
      handler: { kind: "command", run: "open -a Mail" },
      offline: true,
    }),
    subscription("sub-upload", {
      on: "site.uploaded",
      where: { subject: "trek-site" as CardId },
      runOn: "t3-studio" as MemberId,
      handler: { kind: "command", run: '~/bin/sort-files "$KITSHN_FILE"' },
    }),
    subscription("sub-signup", {
      on: "site.submitted",
      where: { subject: "trek-site" as CardId },
      runOn: "pi-agent" as MemberId,
      handler: { kind: "command", run: "~/bin/print-badge" },
    }),
  ];
  let seq = 0;
  const delivery = (
    subscriptionId: string,
    type: EventEnvelope["type"],
    subject: string,
    ago: number,
    state: DeliveryState,
    more: Partial<DeliveryView> = {},
    data: Record<string, unknown> = {},
  ): DeliveryView => {
    seq += 1;
    const time = now - ago * MINUTE;
    return {
      id: `dl-${seq}`,
      subscriptionId,
      subscriptionVersion: 1,
      executions: [],
      target: more.fallback
        ? "edge-fallback"
        : subscriptions.find((each) => each.id === subscriptionId)?.spec.handler.kind === "op"
          ? "edge-op"
          : "machine",
      event: {
        id: `ev-${seq}`,
        source: subject === "studio" ? "place:studio" : "kitshn",
        type,
        v: 1,
        subject,
        time,
        seq,
        causationId: null,
        depth: 0,
        data: data as EventEnvelope["data"],
      },
      state,
      attempt: state === "pending" ? 0 : 1,
      snoozes: 0,
      placeId: null,
      nextAt: state === "pending" ? time : null,
      leaseUntil: state === "leased" ? now + 2 * MINUTE : null,
      error: null,
      fallback: false,
      createdAt: time,
      updatedAt: time,
      ...more,
    } as DeliveryView;
  };
  const pushed = { repo: "example/riffle", repoId: "101", ref: "refs/heads/main", branch: "main", sha: SHA };
  const onGitHub = {
    fallback: true,
    placeId: "place-edge" as CardId,
    error: "studio gave it back: on battery.",
  } as const;
  const run = "https://github.com/example/riffle/actions/runs/1862";
  const pr = (number: number, trusted: boolean) => ({
    repo: "example/riffle",
    repoId: "101",
    pr: number,
    headSha: SHA,
    fork: !trusted,
    trusted,
  });
  const tagged = { repo: "example/riffle", repoId: "101", tag: "v1.4.0", sha: SHA, defaultBranch: "main" };
  const release = {
    url: "https://github.com/example/riffle/releases/tag/v1.4.0",
    files: [
      { name: "Riffle-1.4.0-arm64.dmg", size: 128_400_000 },
      { name: "latest-mac.yml", size: 512 },
    ],
  };
  const photo = (filename: string, sizeBytes: number) => ({
    uploadId: `${filename.length}`,
    filename,
    contentType: filename.endsWith(".pdf")
      ? "application/pdf"
      : `image/${filename.endsWith(".png") ? "png" : "jpeg"}`,
    sizeBytes,
  });
  const deliveries = [
    delivery(
      "sub-ci",
      "github.pushed",
      "riffle-gh",
      3,
      "leased",
      { placeId: "studio" as CardId, check: { title: "Runs on our own machine" } },
      pushed,
    ),
    delivery(
      "sub-mac",
      "github.tagged",
      "riffle-gh",
      6,
      "succeeded",
      { placeId: "studio" as CardId, release, check: { title: "Passed" } },
      tagged,
    ),
    delivery(
      "sub-pr",
      "github.pr_synced",
      "riffle-gh",
      9,
      "pending",
      { check: { title: "Waits for a machine" } },
      pr(415, true),
    ),
    delivery(
      "sub-pr",
      "github.pr_synced",
      "riffle-gh",
      26,
      "leased",
      { ...onGitHub, check: { title: "Runs on GitHub Actions", url: run } },
      pr(416, true),
    ),
    delivery("sub-check", "github.pr_synced", "riffle-gh", 26, "succeeded", {}, pr(416, true)),
    delivery(
      "sub-ci",
      "github.pushed",
      "riffle-gh",
      55,
      "failed",
      {
        attempt: 2,
        placeId: "studio" as CardId,
        error: "The command ended with exit code 2.",
        check: { title: "Failed with exit code 2" },
      },
      pushed,
    ),
    delivery(
      "sub-ci",
      "github.pushed",
      "riffle-gh",
      90,
      "succeeded",
      { ...onGitHub, check: { title: "Passed on GitHub Actions", url: run } },
      pushed,
    ),
    delivery(
      "sub-pr",
      "github.pr_synced",
      "riffle-gh",
      130,
      "canceled",
      { error: "Canceled by the newer event ev-2.", check: { title: "Cancelled" } },
      pr(415, true),
    ),
    delivery(
      "sub-ci",
      "github.pushed",
      "riffle-gh",
      200,
      "dropped",
      { error: "Debounced by the newer event ev-6.", check: { title: "Cancelled" } },
      pushed,
    ),
    delivery("sub-crash", "service.crashed", "riffle", 42, "succeeded", { placeId: "place-edge" as CardId }),
    delivery("sub-ended", "job.ended", "riffle", 61, "succeeded", { placeId: "studio" as CardId }),
    delivery("sub-login", "place.login", "studio", 480, "failed", {
      placeId: "studio" as CardId,
      error: "exit 1",
    }),
    delivery(
      "sub-signup",
      "site.submitted",
      "trek-site",
      0,
      "pending",
      { error: "It waits because every machine is offline. It starts when one is back." },
      { collection: "signups", rowId: "row-18" },
    ),
    delivery(
      "sub-upload",
      "site.uploaded",
      "trek-site",
      1,
      "pending",
      {
        error:
          "It waits for a machine that can take the file: the version of kitshn on each online machine is too old. Update kitshn there.",
      },
      photo("Summit_at_dawn.jpg", 4_812_300),
    ),
    delivery(
      "sub-upload",
      "site.uploaded",
      "trek-site",
      4,
      "leased",
      { placeId: "studio" as CardId },
      photo("Route_day_3.pdf", 912_400),
    ),
    delivery(
      "sub-upload",
      "site.uploaded",
      "trek-site",
      18,
      "succeeded",
      { placeId: "studio" as CardId },
      photo("Packing_list.pdf", 48_200),
    ),
    delivery(
      "sub-upload",
      "site.uploaded",
      "trek-site",
      40,
      "dropped",
      { attempt: 1, error: "The upload was deleted before the handler started." },
      photo("Wrong_file.png", 210_000),
    ),
  ];
  // A chain of handlers that publish stops at depth 4: a dead letter that its subscriber can replay.
  const deep = delivery("sub-crash", "service.crashed", "riffle", 300, "dead", {
    error: "Loop guard: the event is 4 handlers deep.",
    attempt: 0,
  });
  deliveries.push({ ...deep, event: { ...deep.event, causationId: "dl-9", depth: 4 } });
  return { subscriptions, deliveries };
}

const ok: PluginOpResult = { ok: true, data: {} };
const refuse = (message: string): PluginOpResult => ({ ok: false, error: { code: "invalid", message } });

/** `paused`: whether the demo map is paused, so a replay waits for Resume as on the Worker (K-1504). */
export function demoEvents(
  wait: () => Promise<unknown>,
  now = Date.now(),
  paused: () => boolean = () => false,
): EventsSource {
  let state = seed(now);
  const change = (deliveryId: string, next: Partial<DeliveryView>) => {
    state = {
      ...state,
      deliveries: state.deliveries.map((each) =>
        each.id === deliveryId ? { ...each, ...next, updatedAt: Date.now() } : each,
      ),
    };
  };
  const find = (deliveryId: string) => state.deliveries.find((each) => each.id === deliveryId);
  return {
    async list() {
      await wait();
      return state;
    },
    async deleteSubscription(subscriptionId) {
      await wait();
      state = {
        subscriptions: state.subscriptions.filter((each) => each.id !== subscriptionId),
        deliveries: state.deliveries.filter((each) => each.subscriptionId !== subscriptionId),
      };
      return ok;
    },
    async endSubscription() {
      await wait();
      return ok;
    },
    async askAgain() {
      await wait();
      return ok;
    },
    async replay(deliveryId) {
      await wait();
      if (paused())
        return {
          ok: false,
          error: {
            code: "paused",
            message:
              "kitshn is paused. Resume with the Pause button in the top bar of the map, or call pause.set { paused: false }.",
          },
        };
      const row = find(deliveryId);
      if (
        row === undefined ||
        row.state === "pending" ||
        row.state === "leased" ||
        (row.state === "succeeded" && row.check === undefined)
      )
        return refuse("Only a delivery that failed, died, was canceled or dropped runs again.");
      const at = Date.now();
      const fresh = { state: "pending", snoozes: 0, error: null, nextAt: at } as const;
      if (row.check === undefined) {
        change(deliveryId, fresh);
        return ok;
      }
      const run: DeliveryView = {
        ...row,
        ...fresh,
        id: `${deliveryId}-${at}`,
        attempt: 0,
        executions: [],
        target: "machine",
        fallback: false,
        placeId: null,
        check: { title: "Waits for a machine" },
        createdAt: at,
        updatedAt: at,
      };
      state = { ...state, deliveries: [run, ...state.deliveries] };
      return ok;
    },
    async cancel(deliveryId) {
      await wait();
      const row = find(deliveryId);
      if (row === undefined || (row.state !== "pending" && row.state !== "leased"))
        return refuse("Only an open delivery cancels.");
      change(deliveryId, {
        state: "canceled",
        leaseUntil: null,
        nextAt: null,
        error: `Canceled by ${DEMO_VIEWER}.`,
      });
      return ok;
    },
  };
}
