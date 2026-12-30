// The map for an owner whose access needs a passkey: `/op/<op>` refuses each op, and `/op/passkey/<op>` runs it once the
// passkey login finished. The screens use their real HTTP sources.
import {
  buildGraph,
  type CardId,
  type JobId,
  type MemberId,
  type SubscriptionView,
} from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPasskeySession, subscribeLoginPrompt, type PendingLogin } from "../lib/op.ts";
import { httpStats } from "../panels/source.ts";
import { httpEndpoints } from "../viewers/endpoint.ts";
import { httpRecipes } from "../viewers/recipes.ts";
import { httpStores } from "../viewers/stores.ts";
import { actionsOf, httpActionSchedules, httpRunAction } from "./actions.ts";
import { httpAppOps } from "./app-ops.ts";
import { CardOps } from "./AppOps.tsx";
import { capabilityCard } from "./capability-card.ts";
import { CardEvents } from "./CardEvents.tsx";
import { demoEvents } from "./demo-events.ts";
import { demoJob } from "./demo-exec.ts";
import { demoGraph } from "./demo.ts";
import { httpEvents } from "./events.ts";
import { httpJobs } from "./jobs.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const YOU = "you" as MemberId;
const RIFFLE = "riffle" as CardId;
const graph = buildGraph(demoGraph(NOW));

const card = capabilityCard({
  id: "riffle",
  roomId: "home",
  capabilities: {
    workload: { driver: "compose" },
    actions: { nightly: { title: "Nightly", level: "use", run: ["nightly"], schedule: "0 3 * * *" } },
  },
});
const job = demoJob({
  jobId: "j1" as JobId,
  cardId: RIFFLE,
  placeId: "studio" as CardId,
  kind: "exec.run",
  state: "running",
  caller: YOU,
  callerName: "you",
  summary: "backfill",
  exitCode: null,
  signal: null,
  createdAt: NOW,
  endedAt: null,
});

/** What the Worker answers through the passkey route; any other op answers `{}`. */
let answers: Record<string, unknown>;
/** The ops that ran, in order. */
let ran: string[];
let signedIn: boolean;
/** Whether the person finishes the login in the popup, or closes it. */
let confirms: boolean;
let popups: number;
let prompt: PendingLogin | null;
let stopPrompts: () => void;

beforeEach(async () => {
  const events = await demoEvents(async () => {}, NOW).list();
  answers = {
    "jobs.list": { jobs: [job] },
    "diagnostics.read": { scope: "card", cloudflare: [], jobs: [] },
    "actions.schedules": { schedules: [] },
    "subscriptions.list": { subscriptions: events.subscriptions },
    "deliveries.list": { deliveries: events.deliveries },
    "secrets.list": { keys: [] },
  };
  ran = [];
  signedIn = false;
  confirms = true;
  popups = 0;
  resetPasskeySession();
  // The App shows the prompt that a request waits on.
  stopPrompts = subscribeLoginPrompt((each) => (prompt = each));
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.startsWith("/op/passkey/"))
      return Response.json(
        { ok: false, error: { code: "passkey", message: "This op needs a passkey." } },
        { status: 403 },
      );
    if (!signedIn) return new Response(null, { status: 302 });
    const op = url.slice("/op/passkey/".length);
    ran.push(op);
    return Response.json({ ok: true, data: answers[op] ?? {} });
  });
  vi.spyOn(window, "open").mockImplementation(() => {
    popups++;
    const popup = { closed: !confirms, close: () => {} };
    if (confirms)
      queueMicrotask(() => {
        signedIn = true;
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: window.location.origin,
            data: { type: "kitshn:passkey-ready" },
          }),
        );
      });
    return popup as unknown as Window;
  });
});
afterEach(() => {
  stopPrompts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("asks for the passkey before it says what keeps a card, and removes nothing", async () => {
  const answer = (decision: string, message: string) => ({
    decision,
    reason: decision,
    message,
    action: "stop",
    requirements: [],
    checkedAt: 1,
    observedAt: null,
    unconfirmed: [],
  });
  const calls: string[] = [];
  const answersWith = (last: object) =>
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      const passkey = url.startsWith("/op/passkey/");
      if (passkey && !signedIn) return new Response(null, { status: 302 });
      return Response.json({ ok: true, data: passkey ? last : answer("passkey", "Use a passkey.") });
    });
  answersWith(answer("refused", "Card riffle holds values. Delete them first."));
  expect(await httpAppOps.cardStays(RIFFLE)).toBe("Card riffle holds values. Delete them first.");
  expect(popups).toBe(1);
  answersWith(answer("ready", "Nothing keeps it."));
  expect(await httpAppOps.cardStays(RIFFLE)).toBeNull();
  answersWith(answer("approval", "Request approval."));
  expect(await httpAppOps.cardStays(RIFFLE)).toBeNull();
  expect(new Set(calls)).toEqual(new Set(["/op/state.readiness", "/op/passkey/state.readiness"]));
});

describe("a call that a person starts", () => {
  const action = actionsOf(card)[0]!;
  const calls: Record<string, () => Promise<{ readonly ok: boolean }>> = {
    "subscriptions.delete": () => httpEvents.deleteSubscription("sub-1"),
    "deliveries.replay": () => httpEvents.replay("dl-1"),
    "deliveries.cancel": () => httpEvents.cancel("dl-1"),
    "jobs.stop": () => httpJobs.stop(RIFFLE, job.jobId, { passkey: false }),
    "jobs.attach": () => httpJobs.attach(RIFFLE, job.jobId, "key-1", {}),
    "jobs.output": () => httpJobs.output(RIFFLE, job.jobId, { out: 0, err: 0 }, {}),
    "action.nightly": () => httpRunAction(RIFFLE, action, {}, { passkey: false }),
    "compose.remove": () => httpAppOps.remove(RIFFLE, false),
    "service.remove": () => httpAppOps.removeService(RIFFLE),
    "site.remove": () => httpAppOps.removeSite(RIFFLE),
    "cf-app.teardown": () => httpAppOps.teardown(RIFFLE),
    "compose.restart": () => httpAppOps.restart(RIFFLE, { passkey: false }),
    "compose.rollback": () => httpAppOps.rollback(RIFFLE, "v1", { passkey: false }),
    "deploy.redeploy": () => httpAppOps.redeploy(RIFFLE, { passkey: false }),
  };
  it.each(Object.keys(calls))("%s asks for the passkey, then runs once", async (op) => {
    expect(await calls[op]!()).toMatchObject({ ok: true });
    expect(popups).toBe(1);
    expect(ran).toEqual([op]);
  });

  it("runs nothing and says why when the person closes the prompt", async () => {
    confirms = false;
    expect(await httpEvents.replay("dl-1")).toEqual({
      ok: false,
      error: { code: "passkey", message: "Passkey confirmation cancelled." },
    });
    expect(ran).toEqual([]);
  });
});

describe("a read that the page starts", () => {
  const reads: Record<string, () => Promise<unknown>> = {
    "actions.schedules": () => httpActionSchedules(RIFFLE),
    "diagnostics.read": () => httpAppOps.diagnostics(RIFFLE),
    "subscriptions.list": () => httpEvents.list(),
    "secrets.list": () => httpStores.list(RIFFLE),
    "stores.consumers": () => httpStores.consumers(RIFFLE),
    "stores.check": () => httpStores.check({ cardId: RIFFLE }),
    "deploy.recipe_read": () => httpRecipes.read({ cardId: RIFFLE }),
    "proxy.list_tokens": () => httpEndpoints.tokens!.list(RIFFLE),
    "compose.stats": () => httpStats.compose(RIFFLE, "6h"),
    "place.stats": () => httpStats.place(RIFFLE, "6h"),
  };
  it.each(Object.keys(reads))("%s never prompts and says that it is locked", async (op) => {
    const prompts = vi.fn();
    const stop = subscribeLoginPrompt(prompts);
    prompts.mockClear();
    await expect(reads[op]!()).rejects.toMatchObject({ locked: true });
    stop();
    expect(prompts).not.toHaveBeenCalled();
    expect(popups).toBe(0);
    expect(ran).toEqual([]);
  });

  it("uses a passkey login that still holds", async () => {
    signedIn = true;
    expect(await httpActionSchedules(RIFFLE)).toEqual([]);
    expect(popups).toBe(0);
  });
});

describe("the card panel", () => {
  const renderOps = () =>
    render(
      <CardOps
        card={card}
        source={httpAppOps}
        mutes={{ mute: async () => {} }}
        // The output of the Job stays closed here: only its Pass matters.
        jobs={{ ...httpJobs, sessions: { thumbprint: async () => "key-1", open: () => () => {} } }}
        runAction={httpRunAction}
        actionSchedules={httpActionSchedules}
        graph={graph}
        viewer={YOU}
        now={NOW}
        gateOptions={{ complete: true, pauseMode: "off" }}
        refreshKey=""
        onRemoved={() => {}}
      />,
    );
  const unlock = async () => userEvent.click((await screen.findAllByRole("button", { name: /Unlock/ }))[0]!);

  it("opens every locked part with one Unlock, then stops, attaches and removes", async () => {
    answers["jobs.attach"] = { kind: "session", jobId: "j1", placeId: "studio", pass: "p" };
    renderOps();
    // The problems and Jobs share one button; the next runs of the Actions have their own.
    await waitFor(() => expect(screen.getAllByText("Locked")).toHaveLength(2));
    expect(popups).toBe(0);
    await unlock();
    const row = await screen.findByRole("listitem", { name: "backfill command running" });
    await waitFor(() => expect(screen.queryByText("Locked")).toBeNull());
    expect(popups).toBe(1);

    await userEvent.click(within(row).getByRole("button", { name: "Attach" }));
    await waitFor(() => expect(ran.filter((op) => op === "jobs.attach")).toHaveLength(1));
    await userEvent.click(within(row).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(ran.filter((op) => op === "jobs.stop")).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "Remove app…" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove app" }));
    expect(await screen.findByText(/^Removed the app\./)).toBeTruthy();
    expect(ran.filter((op) => op === "compose.remove")).toHaveLength(1);
  });

  it("asks for the passkey on Stop when the login ended after the Jobs loaded", async () => {
    signedIn = true;
    renderOps();
    const row = await screen.findByRole("listitem", { name: "backfill command running" });
    signedIn = false;
    await userEvent.click(within(row).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(ran.filter((op) => op === "jobs.stop")).toHaveLength(1));
    expect(popups).toBe(1);
  });

  it("stays locked with its button when the person closes the prompt", async () => {
    confirms = false;
    render(
      <CardEvents
        card={graph.cards.get("riffle-gh" as CardId)!}
        graph={graph}
        viewer={YOU}
        now={Date.now()}
        source={httpEvents}
        refreshKey=""
      />,
    );
    await unlock();
    await waitFor(() => expect([popups, prompt]).toEqual([1, null]));
    expect(await screen.findByText("Passkey confirmation cancelled.")).toBeTruthy();
    expect(screen.getByText("Locked")).toBeTruthy();
    confirms = true;
    await unlock();
    expect(await screen.findByRole("list", { name: "Subscriptions" })).toBeTruthy();
    expect(screen.queryByText("Locked")).toBeNull();
  });
});

describe("events that only a passkey shows in part", () => {
  const show = (id: string) =>
    render(
      <div data-testid={id}>
        <CardEvents
          card={graph.cards.get(id as CardId)!}
          graph={graph}
          viewer={YOU}
          now={Date.now()}
          source={httpEvents}
          refreshKey=""
        />
      </div>,
    );
  const rows = (id: string) =>
    within(screen.getByTestId(id)).queryAllByRole("button", { name: "Delete" }).length;
  const locks = (id: string) => within(screen.getByTestId(id)).queryAllByText("Locked").length;

  // `trek-site`: visible. `docs`: locked. `riffle`: one of each. `studio`: none.
  beforeEach(() => {
    const base = (answers["subscriptions.list"] as { subscriptions: SubscriptionView[] }).subscriptions[0]!;
    const about = (id: string, subject: SubscriptionView["spec"]["where"]["subject"]) => ({
      ...base,
      id,
      spec: { ...base.spec, where: { subject } },
    });
    const open = [about("s-open", "trek-site" as CardId), about("s-mixed", "riffle" as CardId)];
    const closed = [about("s-docs", "docs" as CardId), about("s-mixed-2", "riffle" as CardId)];
    answers["subscriptions.list"] = { subscriptions: [...open, ...closed] };
    answers["deliveries.list"] = { deliveries: [] };
    const worker = fetch;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "/op/subscriptions.list")
        return Response.json({
          ok: true,
          data: { subscriptions: open, locked: closed.map((each) => each.spec.where.subject) },
        });
      if (url === "/op/deliveries.list") return Response.json({ ok: true, data: { deliveries: [] } });
      return worker(url);
    });
  });
  const state = () =>
    ["trek-site", "docs", "riffle", "studio"].map((id) => [id, rows(id), locks(id)] as const);
  const before = [
    ["trek-site", 1, 0],
    ["docs", 0, 1],
    ["riffle", 1, 1],
    ["studio", 0, 0],
  ];

  it("locks only the cards that they are about, beside what is visible, and one Unlock opens them all", async () => {
    for (const id of ["trek-site", "docs", "riffle", "studio"]) show(id);
    await waitFor(() => expect(state()).toEqual(before));
    expect(popups).toBe(0);
    await userEvent.click(within(screen.getByTestId("docs")).getByRole("button", { name: /Unlock/ }));
    await waitFor(() =>
      expect(state()).toEqual([
        ["trek-site", 1, 0],
        ["docs", 1, 0],
        ["riffle", 2, 0],
        ["studio", 0, 0],
      ]),
    );
    expect(popups).toBe(1);
  });

  it("keeps what is visible when the person closes the prompt", async () => {
    confirms = false;
    for (const id of ["trek-site", "docs", "riffle", "studio"]) show(id);
    await waitFor(() => expect(state()).toEqual(before));
    await userEvent.click(within(screen.getByTestId("riffle")).getByRole("button", { name: /Unlock/ }));
    await waitFor(() => expect([popups, prompt]).toEqual([1, null]));
    // Only the lock that the person pressed says why it stays.
    expect(
      await within(screen.getByTestId("riffle")).findByText("Passkey confirmation cancelled."),
    ).toBeTruthy();
    expect(screen.getAllByText("Passkey confirmation cancelled.")).toHaveLength(1);
    expect(state()).toEqual(before);
  });
});

// `callPluginOp` steps up by itself. These files send a request below it, and each handles the passkey on its own.
it("lets no new screen send an op below callPluginOp", () => {
  const root = join(import.meta.dirname, "..");
  const low = /\b(callOp|postOp|fetchWithAuthRedirect)\(|\bsource\.call\(|fetch\(\s*["'`]\/op\//;
  const users = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !/^(lib|ask|join)\//.test(file))
    .filter((file) =>
      low.test(readFileSync(join(root, file), "utf8").replaceAll(/^\s*(\/\/|\*|\/\*).*$/gm, "")),
    )
    .toSorted();
  expect(users).toEqual([
    "app/App.tsx", // `pause.set`: PauseDialog retries it
    "panels/source.ts", // `ownerAct` and the plain login routes
    "rooms/SiteRecovery.tsx", // `command.status` answers its own caller
    "rooms/source.ts", // `RoomsSource.call`, for the store
    "rooms/store.ts", // `sendCalls` retries a batch
    "views/health.ts", // the mute route, plain login
  ]);
});
