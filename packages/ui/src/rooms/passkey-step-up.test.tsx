// The map for an owner whose access needs a passkey: `/op/<op>` refuses each op, and `/op/passkey/<op>` runs it once the
// passkey login finished. The screens use their real HTTP sources.
import { buildGraph, type CardId, type JobId, type MemberId } from "@kitshn/core/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPasskeySession, subscribeLoginPrompt, type PendingLogin } from "../lib/op.ts";
import { UNLOCK } from "../lib/plugin-op.ts";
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
  it("locks the events when the Worker says that a passkey shows more of them", async () => {
    const plain = {
      "subscriptions.list": { subscriptions: [], needsPasskey: true },
      "deliveries.list": { deliveries: [] },
    };
    const worker = fetch;
    vi.stubGlobal("fetch", async (url: string) =>
      url.startsWith("/op/passkey/")
        ? worker(url)
        : Response.json({ ok: true, data: plain[url.slice("/op/".length) as keyof typeof plain] }),
    );
    await expect(httpEvents.list()).rejects.toMatchObject({ locked: true });
    expect(popups).toBe(0);
    expect(await httpEvents.list(UNLOCK)).toEqual({
      subscriptions: (answers["subscriptions.list"] as { subscriptions: unknown }).subscriptions,
      deliveries: (answers["deliveries.list"] as { deliveries: unknown }).deliveries,
    });
    expect(popups).toBe(1);
  });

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
    const row = await screen.findByRole("listitem", { name: "exec.run running" });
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
    const row = await screen.findByRole("listitem", { name: "exec.run running" });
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
        source={httpEvents}
        refreshKey=""
      />,
    );
    await unlock();
    await waitFor(() => expect([popups, prompt]).toEqual([1, null]));
    expect(screen.getByText("Locked")).toBeTruthy();
    confirms = true;
    await unlock();
    expect(await screen.findByRole("list", { name: "Subscriptions" })).toBeTruthy();
    expect(screen.queryByText("Locked")).toBeNull();
  });
});

// `callPluginOp` steps up by itself. These files send a request below it, and each handles the passkey on its own.
it("lets no new screen send an op below callPluginOp", () => {
  const root = new URL("..", import.meta.url).pathname;
  const low =
    /\b(callOp|postOp|fetchWithAuthRedirect|useOp|useOptimisticOp)\(|\bsource\.call\(|fetch\(\s*["'`]\/op\//;
  const users = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !/^(lib|ask|join)\//.test(file))
    .filter((file) => low.test(readFileSync(root + file, "utf8").replaceAll(/^\s*(\/\/|\*|\/\*).*$/gm, "")))
    .toSorted();
  expect(users).toEqual([
    "app/App.tsx", // `pause.set`: PauseDialog retries it
    "panels/Infrastructure.tsx", // a route with its own lock
    "panels/source.ts", // `ownerAct` and the plain login routes
    "rooms/SiteRecovery.tsx", // `command.status` answers its own caller
    "rooms/source.ts", // `RoomsSource.call`, for the store
    "rooms/store.ts", // `sendCalls` retries a batch
    "views/health.ts", // the mute route, plain login
  ]);
});
