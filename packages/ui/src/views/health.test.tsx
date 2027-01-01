// What counts as "Fix now" (issue #693): the effect on people decides, a notice ends with its cause, and money is no
// outage. The view shows each issue in words, with one button or the name of who can fix it.
import type { PlanView } from "@kitshn/core/usage";
import { opNames } from "@kitshn/core";
import {
  buildGraph,
  type CardId,
  type GraphInput,
  type JobId,
  type MemberId,
  type WireId,
} from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { demoUsage } from "../panels/demo-usage.ts";
import { when } from "../panels/load.tsx";
import type { HealthDiagnostics } from "../panels/source.ts";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import { healthIssues, kindLabel, type HealthInput, type Issue } from "./health.ts";
import { HealthView } from "./HealthView.tsx";
import type { EnvRound } from "../rooms/use-env-checks.ts";
import { useHealth } from "./useHealth.ts";

const NO_ENV: EnvRound = { checks: new Map(), failed: false, missesSince: null, retry: () => {} };
const NOW = Date.UTC(2026, 11, 21, 9);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const C = (id: string) => id as CardId;
const M = (id: string) => id as MemberId;
type Problem = HealthDiagnostics["problems"][number];

const input = (over: Partial<HealthInput> = {}, online = true): HealthInput => ({
  graph: buildGraph(demoGraph(NOW)),
  now: NOW,
  pauseMode: "off",
  cardHealth: {},
  cardAlerts: {},
  connections: online ? { pi: { agent: "connected", generation: null, lastSeen: NOW, tunnel: null } } : {},
  liveMachines: {},
  diagnostics: null,
  failures: [],
  waitingRuns: [],
  ...over,
});

const diagnostics = (problems: readonly Problem[], over: Partial<HealthDiagnostics["plugins"]> = {}) => ({
  problems: [...problems],
  moreProblems: 0,
  plugins: {
    edgePlugins: [],
    machines: [],
    runtime: {
      version: "3.0.0",
      host: null,
      zone: null,
      reconcileEnabled: true,
      daemonUpgradeEnabled: true,
      storesConfigured: true,
      backupConfigured: true,
      githubAppConfigured: true,
      cloudflareApiConfigured: true,
      connectedMachines: 1,
      totalMachines: 1,
    },
    ...over,
  },
});

const problem = (over: Partial<Problem> = {}): Problem => ({
  kind: "worker-route",
  key: "docs:docs.example.com",
  state: "error",
  error: "Hostname 'docs.example.com' already has externally managed DNS records (81062).",
  attempts: 3,
  retryAt: NOW + HOUR,
  cardId: "docs",
  effect: "stale",
  since: NOW - 3 * HOUR,
  quietUntil: null,
  holder: "docs-old",
  ...over,
});

const only = (kind: string, issues: readonly Issue[]) => issues.filter((issue) => issue.kind === kind);

const failed = (jobId: string, at: number) =>
  ({
    kind: "job",
    key: jobId,
    at,
    cardId: "riffle",
    job: { jobId: jobId as JobId, kind: "action", state: "failed", summary: "exit 1", exitCode: 1 },
  }) as unknown as HistoryItem;

describe("what counts as Fix now", () => {
  it("replays the address notice of 21 December: quiet, then Can wait, then gone", () => {
    const at = (problems: readonly Problem[]) =>
      only("cloudflare_problem", healthIssues(input({ diagnostics: diagnostics(problems) })));
    // kitshn may still take the address over by itself.
    expect(at([problem({ quietUntil: NOW + MINUTE })])).toEqual([]);
    const [waiting] = at([problem({ quietUntil: NOW - MINUTE })]);
    expect(waiting).toMatchObject({
      when: "later",
      name: "docs",
      since: NOW - 3 * HOUR,
      text: "Works. kitshn does not manage its address yet, because the Worker docs-old holds it. kitshn tries again in 1 hour.",
    });
    // Only an owner can end it, so the row names no next try and offers the review.
    const host = { kind: "dns", key: "docs.example.com" };
    const offer = { ...host, takeover: "offer" } as const;
    expect(at([problem({ ...host, key: "a.example.com" }), problem(offer)])).toMatchObject([
      {
        text: "Works. kitshn does not manage its address yet, because the Worker docs-old holds it.",
        fix: {
          kind: "take-over",
          takeover: { cardId: "docs", host: "docs.example.com", worker: "docs-old", works: true },
        },
      },
    ]);
    expect(at([problem({ ...offer, effect: "unknown" })])).toMatchObject([
      {
        text: "The Worker docs-old holds its address, so visitors may get that instead.",
        fix: { takeover: { works: false } },
      },
    ]);
    expect(at([problem({ ...host, takeover: "approved", retryAt: null })])).toMatchObject([
      { text: "Takes its address over from the Worker docs-old.", fix: { kind: "card" } },
    ]);
    // kitshn holds the address: the row of the object is applied, so the read names no problem.
    expect(at([])).toEqual([]);
  });

  it("names the Access application that has the address, and never a way that opens it in between", () => {
    const says = (effect: "down" | "exposed", alone = true, cardId: string | null = "docs") => {
      const guard = { name: "Old portal", address: "docs.example.com", alone };
      const row = problem({ kind: "access_app", effect, holder: null, guard, cardId, retryAt: null });
      const [found] = only("cloudflare_problem", healthIssues(input({ diagnostics: diagnostics([row]) })));
      expect(found).toMatchObject({ when: "now", fix: { kind: cardId === null ? "settings" : "card" } });
      return found!.text;
    };
    const closed =
      "The Access application “Old portal” guards docs.example.com, so kitshn does not open that address. kitshn did not make that one and never changes it. ";
    expect(says("down")).toBe(
      `${closed}Give the card another address. Or first remove the address from what serves it now. Then remove that application. kitshn makes its own guard within an hour.`,
    );
    expect(says("down", false)).toContain("Then take the address out of that application.");
    // The sessions of the machines have no other address.
    expect(says("down", true, null)).toBe(
      `${closed}First remove the address from what serves it now. Then remove that application. kitshn makes its own guard within an hour.`,
    );
    // kitshn serves the address already, so the card leaves it first.
    expect(says("exposed")).toBe(
      "The Access application “Old portal” decides who gets in at docs.example.com, not the map. kitshn did not make that one and never changes it. Give the card another address. To use this one again, remove that application after that, and then give it back to the card.",
    );
    expect(says("exposed", true, null)).not.toContain("another address");
  });

  it("names each app that is not on the new computer of its machine, and the button that brings it back", () => {
    const missing = { lastDeploy: null, deployed: false, busy: false, missing: true };
    const placements = {
      riffle: missing,
      vite: missing,
      jellyfin: { ...missing, missing: false },
    };
    const rows = only("app_missing", healthIssues(input({ placements })));
    expect(rows).toMatchObject([
      {
        name: "riffle",
        when: "now",
        text: "Deploy the app again. This machine was set up again.",
        fix: { kind: "redeploy", cardId: "riffle" },
      },
      {
        text: "Start the app and connect its port again. This machine was set up again.",
        fix: { kind: "card" },
      },
    ]);
  });

  it("gives a missing app one line, without what the old computer said of it", () => {
    const missing = { lastDeploy: null, deployed: false, busy: false, missing: true };
    const old = {
      cardHealth: {
        photos: { state: "oom-killed", since: NOW, service: "web", restarts: 0, exitCode: 137 },
      },
      cardIssues: { photos: [{ kind: "disk.full", severity: "critical", since: NOW, count: 1 }] },
    } as unknown as Partial<HealthInput>;
    const base = demoGraph(NOW);
    const graph = buildGraph({
      ...base,
      cards: base.cards.map((card) => {
        const { workload } = card.capabilities;
        if (card.id !== "photos" || workload === undefined) return card;
        const config = { ...workload.config, configDrift: { since: NOW, stores: ["secrets"] } };
        return { ...card, capabilities: { ...card.capabilities, workload: { ...workload, config } } };
      }),
    });
    const kinds = (placements: HealthInput["placements"]) =>
      healthIssues(input({ ...old, graph, placements }))
        .filter((each) => each.cardId === "photos")
        .map((each) => each.kind);
    expect(kinds({}).toSorted()).toEqual(["app_drift", "app_health", "disk.full"]);
    expect(kinds({ photos: missing })).toEqual(["app_missing"]);
  });

  it("says which machine has a nearly full disk, how much is free, and that it can wait", () => {
    const detail = "Disk nearly full: 22 GB of 315 GB free.";
    const cardIssues = {
      studio: [{ kind: "machine_disk", severity: "warning" as const, since: NOW, detail }],
    };
    const found = healthIssues(input({ cardIssues })).find((each) => each.kind === "machine_disk");
    expect(found).toMatchObject({ when: "later", icon: "machine", text: detail, cardId: "studio" });
    expect(found?.name).toBe("studio");
    expect(kindLabel("machine_disk")).toBe("Disk nearly full");
  });

  it("names the env keys that stop the next deploy, among what can wait", () => {
    const check = { cardId: "jellyfin", blocksDeploy: ["TOKEN", "MAIL_PASS"] };
    const envChecks = new Map([[C("jellyfin"), check]]) as unknown as EnvRound["checks"];
    const find = (over: Partial<HealthInput>, online?: boolean) =>
      healthIssues(input({ envChecks, ...over }, online)).find((each) => each.kind === "env_blocked");
    expect(find({})).toMatchObject({
      when: "later",
      cardId: "jellyfin",
      text: "2 env keys stop the next deploy.",
      facts: [["Keys", "TOKEN, MAIL_PASS"]],
      fix: { kind: "card", cardId: "jellyfin" },
    });
    expect(find({ envChecks: new Map() })).toBeUndefined();
  });

  it("replays the storage notice of 21 December: a cost that can wait, also above the free 10 GB", () => {
    const stored = (bytes: number) => {
      const usage = demoUsage(NOW);
      const quotas = usage.quotas.map((quota) =>
        quota.key === "r2Bytes"
          ? {
              ...quota,
              used: bytes,
              percent: bytes / 1e8,
              tier: bytes >= 1e10 ? (100 as const) : (90 as const),
            }
          : { ...quota, tier: 0 as const },
      );
      return only("usage_quota", healthIssues(input({ usage: { ...usage, quotas } })));
    };
    const [near] = stored(9_790_000_000);
    expect(near).toMatchObject({
      when: "later",
      name: "Storage",
      text: "9.8 GB of the free 10 GB used. More costs $0.0185 per GB a month. Mostly sites.",
      fix: { kind: "card", cardId: "trek-site", label: "Open trek-site" },
    });
    expect(near!.facts.slice(0, 2)).toEqual([
      ["Sites", "5.9 GB"],
      ["Backups", "3.1 GB"],
    ]);
    const [above] = stored(14_000_000_000);
    expect(above).toMatchObject({ when: "later" });
    expect(above!.text).toContain("costs $0.07 a month");
  });

  it("says why new people cannot sign in, and that a full account locks everybody new out", () => {
    const seats = (used: number, tier: 0 | 90 | 100, signIn?: { open: boolean; reason: string | null }) => {
      const usage = demoUsage(NOW);
      const quotas = usage.quotas.map((quota) =>
        quota.key === "accessSeats" ? { ...quota, used, tier } : { ...quota, tier: 0 as const },
      );
      const full = { ...usage, quotas, ...(signIn && { signIn }) };
      return only("usage_quota", healthIssues(input({ usage: full })));
    };
    expect(seats(9, 0, { open: true, reason: null })).toEqual([]);
    expect(seats(40, 0, { open: false, reason: "40 sign-in seats are in use." })).toMatchObject([
      { when: "now", text: "New people cannot sign in now. 40 sign-in seats are in use." },
    ]);
    expect(seats(50, 100)).toMatchObject([
      { when: "now", name: "Sign-in seats", text: expect.stringContaining("nobody new can sign in") },
    ]);
  });

  it("lists a part that kitshn needs and lacks, and never backups or GitHub that somebody left off", () => {
    const off = (name: string) => ({
      name,
      scope: "edge" as const,
      enabled: false,
      reason: "Set its variable.",
      looks: [],
      ops: [],
    });
    const { runtime } = diagnostics([]).plugins;
    const names = (flags: Partial<typeof runtime>, plugins: readonly string[]) =>
      healthIssues(
        input({
          diagnostics: diagnostics([], { runtime: { ...runtime, ...flags }, edgePlugins: plugins.map(off) }),
        }),
      ).map((each) => each.name);
    const healthy = names({}, []);
    expect(names({ backupConfigured: false, githubAppConfigured: false }, ["backup", "github"])).toEqual(
      healthy,
    );
    expect(names({ storesConfigured: false }, ["cf-app"])).toEqual(
      expect.arrayContaining([...healthy, "Secrets", "cf-app"]),
    );
  });

  it.each([
    ["exposed", "now"],
    ["down", "now"],
    ["stale", "later"],
    ["unknown", "later"],
  ] as const)("puts a Cloudflare problem that is %s under %s", (effect, when) => {
    const [found] = only(
      "cloudflare_problem",
      healthIssues(input({ diagnostics: diagnostics([problem({ effect, holder: null })]) })),
    );
    expect(found?.when).toBe(when);
    if (effect === "unknown") expect(found?.text).toContain("Not checked");
  });

  it("makes one row per card, with its worst effect and every object in the details", () => {
    const found = only(
      "cloudflare_problem",
      healthIssues(
        input({
          diagnostics: diagnostics([
            problem(),
            problem({
              kind: "dns",
              key: "docs.example.com",
              effect: "down",
              holder: null,
              since: NOW - HOUR,
            }),
          ]),
        }),
      ),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ when: "now", text: expect.stringContaining("does not answer") });
    expect(found[0]!.facts.map(([label]) => label)).toEqual([
      "worker-route docs:docs.example.com",
      "dns docs.example.com",
    ]);
  });

  it("says not checked for a row of an older Worker, and never an alarm", () => {
    const { cardId: _c, effect: _e, since: _s, quietUntil: _q, holder: _h, ...old } = problem();
    const [found] = only("cloudflare_problem", healthIssues(input({ diagnostics: diagnostics([old]) })));
    expect(found).toMatchObject({ when: "later", since: null });
    expect(found?.text).toContain("Not checked");
  });

  it("counts a stored access failure without an effect as exposed", () => {
    const { cardId: _c, effect: _e, since: _s, quietUntil: _q, holder: _h, ...old } = problem();
    const policy = { ...old, kind: "access_policy", key: "site:people" };
    const [found] = only("cloudflare_problem", healthIssues(input({ diagnostics: diagnostics([policy]) })));
    expect(found).toMatchObject({ when: "now", text: expect.stringContaining("More people may get in") });
  });

  it("hides a stopped app only behind the row of its offline machine", () => {
    const issues = (lastSeen: number) =>
      healthIssues(
        input({
          connections: { pi: { agent: "disconnected", generation: null, lastSeen, tunnel: null } },
          cardHealth: {
            photos: { state: "stopped", since: NOW - HOUR, service: null, restarts: 0, exitCode: 1 },
          },
        }),
      ).filter((issue) => issue.when === "now");
    // The machine may only restart, so it has no row yet.
    expect(issues(NOW - MINUTE).map((issue) => issue.kind)).toContain("app_health");
    const later = issues(NOW - HOUR).map((issue) => issue.kind);
    expect(later).toContain("machine_offline");
    expect(later).not.toContain("app_health");
  });

  it("never prints the ID of a store that the viewer cannot see", () => {
    const base = demoGraph(NOW);
    const text = (cards: typeof base.cards) =>
      only("app_drift", healthIssues(input({ graph: buildGraph({ ...base, cards }) })))[0]?.text;
    expect(text(base.cards)).toBe("Still runs with old “secrets”.");
    expect(text(base.cards.filter((card) => card.id !== "secrets"))).toBe("Still runs with old settings.");
  });

  it("sorts a machine by what runs on it, and waits while it may still reconnect", () => {
    const offline = (id: string, lastSeen: number, over: Partial<HealthInput> = {}) =>
      only(
        "machine_offline",
        healthIssues(
          input({
            connections: {
              pi: { agent: "connected", generation: null, lastSeen: NOW, tunnel: null },
              [id]: { agent: "disconnected", generation: null, lastSeen, tunnel: null },
            },
            ...over,
          }),
        ),
      );
    expect(offline("pi", NOW - MINUTE)).toEqual([]);
    expect(offline("pi", NOW - HOUR)[0]).toMatchObject({
      when: "now",
      text: "Offline, so photos is down. Turn it on.",
      fix: { kind: "card", cardId: "pi" },
    });
    // A machine that runs nothing: asleep, with the version that it ran.
    const graph = buildGraph({
      ...demoGraph(NOW),
      cards: demoGraph(NOW).cards.map((card) => (card.placeId === "pi" ? { ...card, placeId: null } : card)),
    });
    const machine = {
      placeId: "pi",
      name: "pi",
      connected: false,
      protocol: "offline" as const,
      version: "2.9.4",
      plugins: [],
    };
    const [asleep] = offline("pi", NOW - HOUR, {
      graph,
      diagnostics: diagnostics([], { machines: [machine] }),
    });
    expect(asleep).toMatchObject({
      when: "later",
      text: "Asleep with an old version. It updates itself when it wakes.",
      facts: [["Version", "2.9.4"]],
      fix: { kind: "card", cardId: "pi" },
    });
  });

  it("offers Restart for an app that is down and Redeploy for old values, and folds the apps of a machine that is away", () => {
    const issues = healthIssues(
      input({
        cardHealth: {
          riffle: { state: "crash-loop", since: NOW - HOUR, service: "web", restarts: 4, exitCode: 1 },
        },
      }),
    ).filter((issue) => issue.cardId === "riffle");
    expect(issues).toMatchObject([
      { when: "now", text: "Keeps crashing.", fix: { kind: "restart" } },
      {
        when: "later",
        kind: "app_drift",
        text: "Still runs with old “secrets”.",
        fix: { kind: "redeploy" },
      },
    ]);
    const away = healthIssues(
      input(
        { cardHealth: { photos: { state: "stopped", since: NOW, service: null, restarts: 0, exitCode: 0 } } },
        false,
      ),
    );
    expect(away.filter((issue) => issue.when === "now").map((issue) => issue.name)).toEqual(["pi"]);
  });

  it("puts a lockdown under now, and a passed daily limit and a plain pause under later", () => {
    const usage = demoUsage(NOW);
    const spent = usage.quotas.map((quota) =>
      quota.key === "doRequests" ? { ...quota, used: 100_000, percent: 100, tier: 100 as const } : quota,
    );
    const found = healthIssues(input({ usage: { ...usage, quotas: spent }, pauseMode: "lockdown" }));
    expect(found.filter((issue) => issue.when === "now").map((issue) => [issue.name, issue.text])).toEqual([
      ["kitshn", "In lockdown: public sites are closed and nothing can change."],
    ]);
    expect(only("usage_quota", found).find(({ name }) => name === "Durable Object requests")).toMatchObject({
      when: "later",
      text: "Over the free plan's limit. On the free plan, Cloudflare refuses requests until 00:00 UTC. kitshn still answers now. If this account has the paid plan, say so below.",
    });
    const free = { ...usage, quotas: spent, plan: { plan: "free" } as const };
    expect(only("usage_quota", healthIssues(input({ usage: free })))[0]!.text).toMatch(
      /still answers now\.$/,
    );
    expect(only("pause_active", healthIssues(input({ pauseMode: "pause" })))[0]?.when).toBe("later");
  });

  it("says now that Cloudflare refused like the free plan although kitshn is set to paid", () => {
    const paid = (plan: PlanView) =>
      only("usage_quota", healthIssues(input({ usage: demoUsage(NOW, plan) })));
    expect(paid({ plan: "paid" }).map(({ name }) => name)).toEqual(["Storage"]);
    expect(paid({ plan: "paid", refusedAt: NOW })[0]).toMatchObject({
      name: "Cloudflare plan",
      when: "now",
      fix: { kind: "free-plan" },
    });
  });

  it("flags a public Wire above view now, and one failing Action once", () => {
    const base = demoGraph(NOW);
    const graph = buildGraph({
      ...base,
      wires: base.wires.map((wire) => (wire.who === "everyone" ? { ...wire, level: "use" as const } : wire)),
    });
    expect(only("wire_public", healthIssues(input({ graph })))[0]).toMatchObject({
      when: "now",
      text: "Anyone on the internet can use it.",
    });
    const issues = healthIssues(input({ failures: [failed("j1", NOW - HOUR), failed("j2", NOW - MINUTE)] }));
    expect(only("action_failing", issues).map((issue) => issue.id)).toEqual(["job:j2"]);
  });
  it("shows an Action that fails by itself apart from the keys, also one that starts no Job any more", () => {
    const issues = healthIssues(input({ cardAlerts: { riffle: { expiring: 0, expired: 1, failing: 2 } } }));
    expect(only("key_expired", issues)).toMatchObject([{ text: "1 key expired." }]);
    // Of the Jobs by themselves, only the one of an Action that is failing already says nothing new.
    const alerts = { riffle: { expiring: 0, expired: 0, failing: 1, actions: ["check_api"] } };
    const ran = (id: string, title: string) => {
      const item = failed(id, NOW) as Extract<HistoryItem, { kind: "job" }>;
      return {
        ...item,
        job: { ...item.job, summary: `scheduled: ${title}`, execution: { origin: "schedule" } },
      } as HistoryItem;
    };
    const ids = (failures: HistoryItem[]) =>
      only("action_failing", healthIssues(input({ cardAlerts: alerts, failures })))
        .map(({ id }) => id)
        .toSorted();
    expect(ids([ran("j1", "Check feed API: HTTP 502")])).toEqual(["actions:riffle"]);
    expect(ids([ran("j1", "Check feed API"), ran("j2", "Snapshot media")])).toEqual([
      "actions:riffle",
      "job:j2",
    ]);
    expect(only("action_failing", issues)).toMatchObject([
      { id: "actions:riffle", cardId: "riffle", text: "2 Actions that run by themselves are failing." },
    ]);
  });
  it.each([
    ["one approver", false],
    ["several approvers and a passkey, as the Worker shows it", true],
  ])("says of a share for everyone with %s that visitors have to sign in", (_, needsPasskey) => {
    const demo = demoGraph(NOW);
    const [first] = demo.wires;
    const more = { who: "everyone" as MemberId, level: "use" as const, needsPasskey, endsAt: null };
    const wire = { ...first!, ...more, id: "ask" as WireId, asks: first!.who };
    const found = healthIssues(input({ graph: buildGraph({ ...demo, wires: [...demo.wires, wire] }) }));
    expect(only("visitors_ask", found)).toMatchObject([
      { when: "later", text: "Everyone may ask to use it. Visitors have to sign in for that." },
    ]);
    expect(only("wire_public", found).filter(({ id }) => id.includes("ask"))).toEqual([]);
  });
});

describe("a Site whose new files start nothing", () => {
  it("is one entry with what to do, and opens its card", () => {
    const site = C("trek-site");
    const waits = (files?: CardId[]) => ({ waits: { runs: [], closed: {}, ...(files && { files }) } });
    const [found, ...more] = only("files_missed", healthIssues(input(waits([site]))));
    expect(found).toMatchObject({ when: "later", cardId: site, fix: { kind: "card", cardId: site } });
    expect(found!.text).toContain("New files start nothing");
    expect(found!.detail).toContain("keeps its new files on a machine");
    expect(found!.detail).toContain("where.subject names the Site, and runOn its machine");
    expect(more).toEqual([]);
    expect(only("files_missed", healthIssues(input(waits())))).toEqual([]);
  });
});

describe("the GitHub App", () => {
  const url = "https://github.com/settings/apps/my-kitshn/permissions";
  const gap = { text: "GitHub does not tell kitshn about pushes yet. Tick Push on", url };
  const found = (github: HealthInput["github"]) =>
    only("github_webhook", healthIssues(input({ github: github ?? null })));

  it("is one entry for each page of GitHub, with a link to it", () => {
    expect(found([gap, { ...gap, url: `${url}/2` }])).toMatchObject([
      {
        when: "later",
        text: "GitHub does not tell kitshn about pushes yet. Tick Push on GitHub.",
        fix: { kind: "link", label: "Open GitHub", href: url },
      },
      { fix: { href: `${url}/2` } },
    ]);
    // Without an App there is no page to open.
    expect(found([{ text: "kitshn has no GitHub App.", url: null }])).toMatchObject([
      { text: "kitshn has no GitHub App.", fix: { kind: "settings" } },
    ]);
    expect(found([])).toEqual([]);
    expect(found(null)).toEqual([]);
  });
});

it("says at once why no passkey counts, with the way to Cloudflare", () => {
  const found = (passkeyLogin: HealthInput["passkeyLogin"]) =>
    only("passkey_login", healthIssues(input({ passkeyLogin: passkeyLogin ?? null })));
  const [account] = found({ text: "Turn that off.", at: "account" });
  expect(account).toMatchObject({ when: "now", text: "Turn that off.", fix: { label: "Open Cloudflare" } });
  expect(account!.detail).toContain("there Cloudflare decides alone");
  const [token] = found({ text: "Give it that right.", at: "token" });
  expect(token).toMatchObject({ fix: { href: expect.stringContaining("api-tokens") } });
  expect(token!.detail).not.toContain("Cloudflare decides");
  const [setup] = found({ text: "This kitshn has no passkey login.", at: "setup" });
  expect(setup).toMatchObject({ fix: { href: "https://kitshn.com/install/" } });
  expect(setup!.advice.steps[0]).toContain("installer");
  expect(found(null)).toEqual([]);
});

it("says where nobody can register a passkey, and that kitshn keeps the App Launcher on", () => {
  const policy = "kitshn passkey enrollment";
  const found = (state: "foreign" | "again" | null) =>
    only("passkey_enrollment", healthIssues(input({ enrollment: state && { state, policy } })));
  const [foreign] = found("foreign");
  expect(foreign).toMatchObject({
    when: "now",
    text: expect.stringContaining("whom no policy of your App Launcher allows"),
  });
  expect(foreign!.advice.steps[0]).toContain(`add the policy "${policy}"`);
  const [again] = found("again");
  expect(again).toMatchObject({
    when: "later",
    text: expect.stringContaining("kitshn turned it on again, because"),
  });
  expect(again!.advice.steps[0]).toContain("If you want an App Launcher of your own");
  expect(found(null)).toEqual([]);
});

it("warns while every full control asks for a passkey, and not once somebody has it without one", () => {
  const found = (passkeyOnly: boolean) => only("passkey_only", healthIssues(input({ passkeyOnly })));
  expect(found(true)).toMatchObject([
    { when: "later", text: "Every full control of kitshn asks for a passkey.", fix: { kind: "room" } },
  ]);
  expect(found(true)[0]!.detail).toContain("installer");
  expect(found(false)).toEqual([]);
});

it("names each share that counts again since kitshn changed over, with a way to it", () => {
  const wire = demoGraph(NOW).wires.find((each) => each.targetKind === "card" && each.who !== "everyone")!;
  const found = only("share_counts", healthIssues(input({ sharesSinceMove: [wire.id, "deleted-since"] })));
  expect(found).toMatchObject([
    {
      id: `counts:${wire.id}`,
      when: "later",
      text: expect.stringMatching(/ can (view|use|control) it again\.$/),
      detail: expect.stringContaining("gave nothing until kitshn changed over"),
      fix: { kind: "card", cardId: wire.targetId },
    },
  ]);
  expect(only("share_counts", healthIssues(input()))).toEqual([]);
});

it("names each person who still calls with an old program, for an owner", () => {
  const [one, two] = [...input().graph.members.values()];
  const found = (oldPrograms: HealthInput["oldPrograms"], version = "0123456789ab") =>
    only("client_old", healthIssues(input({ oldPrograms: oldPrograms ?? null, version })));
  expect(
    found([
      { memberId: one!.id, program: "cli", at: NOW - HOUR },
      { memberId: "removed-since", program: "cli", at: NOW },
      { memberId: two!.id, program: "desktop", at: NOW },
    ]),
  ).toMatchObject([
    {
      when: "later",
      name: one!.name,
      text: "Uses an old command line. Update kitshn there.",
      facts: [["Last call", expect.any(String)]],
    },
    {
      when: "later",
      name: two!.name,
      text: "Uses an old Kitshn Desktop. Update kitshn there.",
      fix: {
        label: "Download",
        href: "https://github.com/Yarden-zamir/kitshn/releases/tag/edge-0123456789ab",
      },
    },
  ]);
  expect(found([{ memberId: one!.id, program: "cli", at: NOW }], "local")).toMatchObject([
    { fix: { href: "https://github.com/Yarden-zamir/kitshn/releases/latest" } },
  ]);
  expect(found(null)).toEqual([]);
});

describe("the copies of kitshn", () => {
  const DAYS = 24 * HOUR;
  const last = (at: number) => ({ at, bytes: 1, unknown: [] });
  const failing = (since: number) => ({
    at: NOW,
    since,
    beforeUpdate: false,
    message: "The storage refused the copy.",
  });
  const none = { missing: null, last: null, problem: null, keySeen: true, machine: null } as const;
  const found = (copies: NonNullable<HealthInput["copies"]> | null) =>
    only("copies_failing", healthIssues(input({ copies })));

  it.each([
    ["a copy that fails for more than two days", { ...none, problem: failing(NOW - 2 * DAYS - 1) }],
    ["no storage and no copy", { ...none, missing: "storage" }],
    ["no key and an old copy", { ...none, missing: "recovery-key", last: last(NOW - 3 * DAYS) }],
  ] as const)("are one entry that leads to them: %s", (_, copies) => {
    expect(found(copies)).toMatchObject([{ when: "later", fix: { kind: "copies" } }]);
  });

  it.each([
    [
      "one bad night, also when the last copy is old",
      { ...none, last: last(NOW - 30 * DAYS), problem: failing(NOW - DAYS) },
    ],
    ["a quiet kitshn that needs no new copy", { ...none, last: last(NOW - 30 * DAYS) }],
    ["a fresh installation", none],
    ["storage that went away today", { ...none, missing: "storage", last: last(NOW - DAYS) }],
    ["a viewer who does not own kitshn", null],
  ] as const)("are no entry: %s", (_, copies) => {
    expect(found(copies)).toEqual([]);
  });
});

describe("the machine that also keeps the copies", () => {
  const DAYS = 24 * HOUR;
  const machine = {
    cardId: "box",
    name: "box",
    online: true,
    looked: true,
    newest: NOW - 4 * DAYS,
    folder: "~/copies",
    lacksSince: NOW - DAYS - 1,
    problem: "disk-full",
  } as const;
  const found = (over: object | undefined) =>
    only(
      "copies_machine",
      healthIssues(
        input({
          copies: {
            missing: null,
            last: { at: NOW, bytes: 1, unknown: [] },
            problem: null,
            keySeen: true,
            machine: over === undefined ? undefined! : { ...machine, ...over },
          },
        }),
      ),
    );

  it("is one entry with the reason once it lacks a copy that is older than a day", () => {
    expect(found({})).toMatchObject([
      {
        when: "later",
        name: "Copies on box",
        text: "The disk of box is full. Make space there. kitshn tries again each hour.",
        since: NOW - DAYS - 1,
        fix: { kind: "copies" },
      },
    ]);
    expect(found({ problem: null })).toMatchObject([{ text: expect.stringContaining("did not take") }]);
  });

  it.each([
    ["removed", { name: null, online: false }, "Copies on a machine", "Choose another one."],
    ["cut-off", { online: false }, "Copies on box", "Connect it again or choose another machine."],
    ["other-computer", {}, "Copies on box", "Choose it again if it may have them."],
  ])("is one entry at once when the copies ended there: %s", (problem, over, name, text) => {
    expect(found({ ...over, problem, lacksSince: null })).toMatchObject([
      { name, text: expect.stringContaining(text), since: null },
    ]);
  });

  it.each([
    ["offline, which has its own line", { online: false }],
    ["a copy that is younger", { lacksSince: NOW - DAYS }],
    ["nothing missing", { lacksSince: null, problem: null }],
    ["it looks at this moment", { looked: false, problem: null }],
    ["an older server, which says nothing about a machine", undefined],
  ])("is no entry: %s", (_, over) => {
    expect(found(over)).toEqual([]);
  });
});

describe("useHealth", () => {
  it("reads once when it opens, with each event while it is open, and nothing when it closes", async () => {
    vi.useFakeTimers();
    try {
      const source = demoRoomsSource({ latencyMs: 0, live: false });
      const loading = source.load();
      await vi.advanceTimersByTimeAsync(10);
      const snapshot = await loading;
      const graph = buildGraph(snapshot.graph);
      const read = vi.spyOn(source.panels, "diagnostics");
      const usage = vi.spyOn(source.panels, "usage");
      const props = { panels: source.panels, graph, snapshot, now: NOW, liveTick: 0, env: NO_ENV };
      const { rerender } = renderHook(useHealth, { initialProps: { ...props, open: false, systemTick: 0 } });
      const step = async (open: boolean, systemTick: number, now = NOW) => {
        rerender({ ...props, now, open, systemTick });
        await act(() => vi.advanceTimersByTimeAsync(1000));
        expect(usage).toHaveBeenCalledTimes(read.mock.calls.length);
        return read.mock.calls.length;
      };
      expect(await step(false, 1)).toBe(1);
      expect(await step(true, 2)).toBe(2);
      expect(await step(true, 3)).toBe(3);
      expect(await step(false, 3)).toBe(3);
      expect(await step(false, 4)).toBe(3);
      expect(await step(false, 4, NOW + HOUR)).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the state of the copies", () => {
  it("is read for an owner, and never for an admin who does not own kitshn", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    const read = vi.spyOn(source.panels, "installation");
    const props = {
      panels: source.panels,
      graph: buildGraph(snapshot.graph),
      snapshot: { ...snapshot, viewer: M("sam"), admin: true },
      now: NOW,
      open: true,
      liveTick: 0,
      systemTick: 0,
      env: NO_ENV,
    };
    const { result, rerender } = renderHook(useHealth, { initialProps: props });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(read).not.toHaveBeenCalled();
    rerender({ ...props, snapshot });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  });
});

describe("another viewer in the same tab", () => {
  it("sees nothing that was read for the one before, also while its own reads run", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    const graph = buildGraph(snapshot.graph);
    const items = [failed("secret-job", NOW)];
    const answer = Promise.withResolvers<{ items: typeof items; next: null; counts: null }>();
    const history = vi
      .spyOn(source.panels, "history")
      .mockResolvedValueOnce({ items, next: null, counts: null } as never)
      .mockReturnValue(answer.promise as never);
    const props = {
      panels: source.panels,
      graph,
      snapshot,
      now: NOW,
      open: true,
      liveTick: 0,
      systemTick: 0,
      env: NO_ENV,
    };
    const { result, rerender } = renderHook(useHealth, { initialProps: props });
    const shown = () => result.current.later.some((issue) => issue.id === "job:secret-job");
    await waitFor(() => expect(shown()).toBe(true));
    rerender({ ...props, snapshot: { ...snapshot, viewer: M("sam") } });
    expect(shown()).toBe(false);
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    expect(shown()).toBe(false);
  });
});

describe("HealthView", () => {
  /** `admin`: the viewer reads the whole map and the state of Cloudflare, which alone changes nothing. */
  async function open(
    viewer?: string,
    wires: GraphInput["wires"] = [],
    admin = viewer === undefined,
    env = NO_ENV,
  ) {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const demo = await source.load();
    const loaded = { ...demo, graph: { ...demo.graph, wires: [...demo.graph.wires, ...wires] } };
    const snapshot = viewer === undefined ? loaded : { ...loaded, viewer: viewer as MemberId, admin };
    const graph = buildGraph(snapshot.graph);
    const nav = { onOpenCard: vi.fn() };
    const onConnectAgain = vi.fn();
    const calls = {
      onOpenActivity: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenCopies: vi.fn(),
      onOpenReturn: vi.fn(),
      onResume: vi.fn(),
      onOpenRoom: vi.fn(),
      onConnectAgain: vi.fn((placeId: string) => () => onConnectAgain(placeId)),
    };
    const Page = () => {
      const now = Date.now();
      const health = useHealth({
        panels: source.panels,
        graph,
        snapshot,
        now,
        open: true,
        liveTick: 0,
        systemTick: 0,
        env,
      });
      return (
        <HealthView
          {...calls}
          health={health}
          panels={source.panels}
          source={source}
          graph={graph}
          snapshot={snapshot}
          now={now}
          gateOptions={{ complete: snapshot.admin, pauseMode: snapshot.pauseMode }}
          nav={nav}
        />
      );
    };
    const view = render(<Page />);
    await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
    const more = screen.queryByRole("button", { name: /^Show \d+ more$/ });
    if (more) await userEvent.click(more);
    return { ...view, source, nav, calls, onConnectAgain };
  }
  const row = (text: RegExp) => screen.getByText(text).closest("li")!;

  it("shows no operation, release or variable name before somebody opens the details", async () => {
    const { container } = await open();
    const text = container.textContent ?? "";
    expect(screen.getAllByRole("listitem").length).toBeGreaterThan(20);
    for (const name of [...opNames, "deploy.start", "exec.run", "stores.check", "state.read"])
      expect(text).not.toContain(name);
    expect(text).not.toMatch(/\d{14,}-[0-9a-f]{6}|KITSHN_|GITHUB_|_TOKEN|_KEY\b|81062|worker-route|dns /);
    await userEvent.click(within(row(/the Worker docs-old holds it/)).getByRole("button", { name: /^docs/ }));
    expect(screen.getByText("dns docs.example.com")).toBeTruthy();
  });

  it("says since when it misses changes to the env of the apps, and reads them on Retry", async () => {
    const retry = vi.fn();
    await open(undefined, undefined, undefined, { ...NO_ENV, missesSince: NOW, retry });
    const line = screen.getByText(`Changes to the env of the apps since ${when(NOW)} are not read yet.`);
    // It is no failure, so no alert.
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.click(within(line.parentElement!).getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("says nothing about the env of the apps while it is current", async () => {
    await open();
    expect(screen.queryByText(/Changes to the env/)).toBeNull();
  });

  it("gives every row one button for the owner", async () => {
    await open();
    for (const region of [/^Fix now/, /^Can wait/])
      for (const item of within(screen.getByRole("region", { name: region })).getAllByRole("listitem"))
        expect(
          item.querySelectorAll(".row-action :is(button, a):not(.problem-mark)"),
          item.textContent ?? "",
        ).toHaveLength(1);
  });

  it("names who can fix it for somebody who cannot", async () => {
    await open("sam");
    expect(within(row(/Ran out of memory/)).getByText(/^Ask /)).toBeTruthy();
    expect(within(row(/Ran out of memory/)).queryByRole("button", { name: /Restart/ })).toBeNull();
  });

  it("offers the button to somebody whose share allows only that one operation", async () => {
    const demo = demoGraph(NOW);
    const wire = demo.wires.find((each) => each.targetKind === "card")!;
    await open("sam", [
      {
        ...wire,
        id: "restart-only" as typeof wire.id,
        who: M("sam"),
        targetId: C("riffle"),
        level: "control",
        ops: ["compose.restart"],
        asks: null,
        needsPasskey: false,
        endsAt: null,
      } as typeof wire,
    ]);
    expect(within(row(/fails its health check/)).getByRole("button", { name: /^Restart/ })).toBeTruthy();
    expect(within(row(/fails its health check/)).queryByText(/^Ask /)).toBeNull();
  });

  it("restarts with one click, and says what kitshn answered", async () => {
    const { source } = await open();
    const restart = vi.spyOn(source.apps, "restart");
    await userEvent.click(within(row(/fails its health check/)).getByRole("button", { name: "Restart" }));
    expect(restart).toHaveBeenCalledExactlyOnceWith(C("riffle"), expect.anything());
    expect(await screen.findByText("Restarted riffle.")).toBeTruthy();
  });

  it("leaves the address of another Worker to an owner, also for somebody who controls the card", async () => {
    const wire = demoGraph(NOW).wires.find((each) => each.targetKind === "card")!;
    const control = {
      ...wire,
      id: "docs-control" as typeof wire.id,
      who: M("sam"),
      targetId: C("docs"),
      level: "control",
      ops: null,
      asks: null,
      needsPasskey: false,
      endsAt: null,
    } as typeof wire;
    await open("sam", [control], true);
    const held = within(row(/the Worker docs-old holds it/));
    expect(held.queryByRole("button", { name: "Take over…" })).toBeNull();
    expect(held.getByText(/^Ask /)).toBeTruthy();
  });

  it("reviews which Worker loses the address before kitshn takes it over", async () => {
    const { source } = await open();
    const take = vi.spyOn(source.panels, "takeOver").mockRejectedValueOnce(new Error("Look again."));
    const held = within(row(/the Worker docs-old holds it/));
    await userEvent.click(held.getByRole("button", { name: "Take over…" }));
    const dialog = within(screen.getByRole("dialog", { name: "Take over docs.example.com?" }));
    expect(dialog.getByText("The Worker docs-old loses this address.")).toBeTruthy();
    expect(dialog.getByText("Visitors still get:")).toBeTruthy();
    expect(take).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Take over" }));
    expect((await dialog.findByRole("alert")).textContent).toBe("Could not take it over: Look again.");
    await userEvent.click(dialog.getByRole("button", { name: "Take over" }));
    expect(take).toHaveBeenLastCalledWith("docs.example.com", "docs-old");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("offers Update now only where the card of the machine does", async () => {
    window.history.replaceState(null, "", "/?waits=update-long");
    onTestFinished(() => window.history.replaceState(null, "", "/"));
    const buttons = () =>
      within(row(/^Its update waits for/))
        .getAllByRole("button")
        .map((button) => button.textContent);
    const first = await open();
    expect(buttons()).toContain("Update now…");
    first.unmount();
    // Dana controls the machine, but not with this phone, so its card has no button either.
    const wire = demoGraph(NOW).wires.find((each) => each.targetKind === "card")!;
    const control = { ops: null, asks: null, needsPasskey: false, endsAt: null, level: "control" } as const;
    const id = "studio-dana" as typeof wire.id;
    await open("dana-phone", [{ ...wire, ...control, id, who: M("dana"), targetId: C("studio") }], true);
    expect(buttons()).toContain("Open card");
    expect(buttons()).not.toContain("Update now…");
  });

  it("offers Connect again for an offline machine, in its details", async () => {
    const { onConnectAgain } = await open();
    const offline = within(row(/Offline, so photos/));
    expect(offline.queryByRole("button", { name: "Connect again…" })).toBeNull();
    expect(offline.getByRole("button", { name: "Open card" })).toBeTruthy();
    await userEvent.click(offline.getByRole("button", { name: /^pi/ }));
    await userEvent.click(offline.getByRole("button", { name: "Connect again…" }));
    expect(onConnectAgain).toHaveBeenCalledWith("pi");
    await act(async () => {});
  });
});
