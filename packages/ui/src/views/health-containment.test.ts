// @vitest-environment node
// The containment and proxy checks of the Health view, the issues that card managers report, and ignoring by kind,
// against the demo map: attic runs a 4.6 daemon with no OS user check beside an external plugin, studio an old one.
import {
  BUILT_IN_ISSUE_KINDS,
  EVERYONE_MEMBER_ID,
  ISSUE_KIND_PATTERN,
  buildGraph,
  type CardId,
  type GraphInput,
  type PlaceLive,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { decodeFeed } from "../panels/source.ts";
import { demoCardIssues, demoGraph, demoLiveMachines } from "../rooms/demo.ts";
import {
  activeRules,
  decodeMutes,
  healthIssues,
  isHealthKind,
  kindLabel,
  rulesHiding,
  splitIssues,
  type HealthInput,
  type Issue,
} from "./health.ts";

const NOW = Date.UTC(2026, 11, 16, 12);
const C = (id: string) => id as CardId;

const input = (
  over: Partial<HealthInput> = {},
  edit: (graph: GraphInput) => GraphInput = (g) => g,
): HealthInput => ({
  graph: buildGraph(edit(demoGraph(NOW))),
  now: NOW,
  pauseMode: "off",
  cardHealth: {},
  cardAlerts: {},
  liveMachines: {},
  diagnostics: null,
  failures: [],
  waitingRuns: [],
  ...over,
});

const kinds = (issues: readonly Issue[], cardId?: string) =>
  issues.filter((issue) => cardId === undefined || issue.cardId === cardId).map((issue) => issue.kind);

const live = (over: Partial<PlaceLive> = {}): PlaceLive => ({
  version: "4.6.0",
  os: "linux x64",
  plugins: ["compose"],
  sshReady: true,
  protocol: "4.6.0",
  mesh: "loopback",
  uidCheck: "enforced",
  composeGuard: true,
  ...over,
});

const addWire =
  (
    wire: Pick<Wire, "targetKind" | "targetId" | "who" | "level"> &
      Partial<Omit<Wire, "targetKind" | "targetId">>,
  ) =>
  (graph: GraphInput): GraphInput => ({
    ...graph,
    wires: [
      ...graph.wires,
      { id: "w-test" as WireId, ops: null, needsPasskey: false, asks: null, endsAt: null, ...wire } as Wire,
    ],
  });

describe("issue kinds", () => {
  it("gives every issue a kind that a mute key can name", () => {
    const issues = healthIssues(
      input({
        liveMachines: demoLiveMachines(),
        cardIssues: demoCardIssues(NOW),
        cardHealth: { riffle: { state: "crash-loop", since: NOW, service: "web", restarts: 2, exitCode: 1 } },
        cardAlerts: { secrets: { expiring: 1, expired: 1, failing: 0 } },
        pauseMode: "pause",
      }),
    );
    expect(issues.length).toBeGreaterThan(8);
    for (const issue of issues) {
      expect(ISSUE_KIND_PATTERN.test(issue.kind), issue.kind).toBe(true);
      expect(isHealthKind(issue.kind), issue.kind).toBe(true);
    }
    expect(kinds(issues)).toEqual(
      expect.arrayContaining([
        "machine_offline",
        "app_health",
        "key_expired",
        "wire_expiring",
        "pause_active",
        "mixed_host_loopback",
        "machine_unguarded",
        "model-sync.no_space",
        "camera.storage_low",
      ]),
    );
  });

  it("includes every built-in Health kind in the core registry and leaves out notification kinds", () => {
    for (const kind of [
      "wire_public",
      "cloudflare_problem",
      "runtime_unconfigured",
      "reconcile_off",
      "edge_plugin_off",
      "daemon_legacy",
    ])
      expect((BUILT_IN_ISSUE_KINDS as readonly string[]).includes(kind)).toBe(true);
    expect(isHealthKind("ask")).toBe(false);
    expect(isHealthKind("job")).toBe(false);
  });
});

it("lists every machine whose SSH waits for its command in one place, each with the command (K-638)", () => {
  const again = {
    command: "sudo /home/sam/.local/bin/kitshn ssh install --data /home/sam/.local/share/kitshn",
  };
  const ssh = (machines: Record<string, PlaceLive>) =>
    healthIssues(input({ liveMachines: machines })).filter(({ kind }) => kind === "machine_ssh");
  expect(ssh({ attic: live(), studio: live({ sshReady: false }) })).toEqual([]);
  expect(ssh({ attic: live({ sshAgain: again }) })).toMatchObject([
    { cardId: "attic", text: "SSH waits for one command." },
  ]);
  const steps = (machines: Record<string, PlaceLive>) => ssh(machines)[0]!.advice.steps.join(" ");
  const windows = live({ sshAgain: { windows: true } });
  // `sudo -n` never asks: it says that a password is required.
  expect(steps({ attic: live({ sshAgain: again }) })).toMatch(
    /^Run the first command on .* says that a password is required, (?!.*Windows)/,
  );
  expect(steps({ attic: windows })).toMatch(/^Run this in an administrator PowerShell on the machine\./);
  expect(steps({ attic: windows, studio: windows })).toMatch(/PowerShell on each machine\./);
  // The order of the machines changes nothing.
  for (const mixed of [
    { attic: windows, studio: live({ sshAgain: again }) },
    { attic: live({ sshAgain: again }), studio: windows },
  ])
    expect(steps(mixed)).toMatch(/^Run the first command of each machine on .*Windows has one command only/);
  const [both, ...more] = ssh({
    attic: live({ sshAgain: again }),
    studio: live({ sshAgain: { windows: true } }),
  });
  expect(more).toEqual([]);
  expect(both).toMatchObject({ cardId: null, text: "SSH waits for one command on each of them." });
  expect(both!.facts).toEqual([]);
  expect(both!.advice.commands?.map(([, command]) => command)).toEqual([
    "kitshn run attic -- sudo -n /home/sam/.local/bin/kitshn ssh install --data /home/sam/.local/share/kitshn",
    "sudo /home/sam/.local/bin/kitshn ssh install --data /home/sam/.local/share/kitshn",
    expect.stringContaining('kitshn.exe" ssh install'),
  ]);
});

describe("containment checks", () => {
  it("flags a 4.6 machine that shares its unchecked mesh between Compose apps and host tools", () => {
    const issues = healthIssues(input({ liveMachines: demoLiveMachines() }));
    const mixed = issues.find((issue) => issue.id === "mixed_host_loopback:attic");
    expect(mixed).toMatchObject({ kind: "mixed_host_loopback", when: "later" });
    expect(mixed?.detail).toContain("Model sync");
    // The stronger issue replaces the plain unchecked mesh on the same machine.
    expect(kinds(issues, "attic")).not.toContain("server_mesh_unchecked");
  });

  it("drops the mixed-host issue once the mesh blocks other OS users or is off", () => {
    for (const fixed of [live({ uidCheck: "enforced" }), live({ mesh: "off", uidCheck: "off" })]) {
      const issues = healthIssues(input({ liveMachines: { attic: fixed } }));
      expect(kinds(issues, "attic")).not.toContain("mixed_host_loopback");
    }
  });

  it("flags a loopback mesh that cannot check the OS user on a machine with no host tools", () => {
    // pi runs one Compose app (photos) and no host tool.
    const issues = healthIssues(input({ liveMachines: { pi: live({ uidCheck: "unsupported" }) } }));
    expect(kinds(issues, "pi")).toEqual(expect.arrayContaining(["server_mesh_unchecked"]));
    expect(kinds(issues, "pi")).not.toContain("mixed_host_loopback");
    const enforced = healthIssues(input({ liveMachines: { pi: live({ uidCheck: "enforced" }) } }));
    expect(kinds(enforced, "pi")).not.toContain("server_mesh_unchecked");
  });

  it("flags Compose apps on a daemon without the guard, and never a guarded one", () => {
    const issues = healthIssues(input({ liveMachines: demoLiveMachines() }));
    expect(issues.find((issue) => issue.id === "machine_unguarded:studio")?.facts).toEqual([
      ["Version", "4.4.2"],
    ]);
    expect(kinds(issues, "attic")).not.toContain("machine_unguarded");
    // A machine with no Compose app has nothing to guard.
    const none = healthIssues(
      input({ liveMachines: { attic: live({ composeGuard: false }) } }, (graph) => ({
        ...graph,
        cards: graph.cards.filter((card) => card.id !== "wiki"),
        wires: graph.wires.filter((wire) => wire.targetId !== "wiki"),
      })),
    );
    expect(kinds(none, "attic")).not.toContain("machine_unguarded");
  });

  it("reads no containment state before a daemon reports", () => {
    const issues = healthIssues(input());
    for (const kind of ["mixed_host_loopback", "server_mesh_unchecked", "machine_unguarded"])
      expect(kinds(issues)).not.toContain(kind);
  });
});

describe("proxy checks", () => {
  it("finds no proxy risk on the demo map", () => {
    const issues = healthIssues(input());
    expect(kinds(issues)).not.toContain("public_proxy_spend");
    expect(kinds(issues)).not.toContain("proxy_backend_bypass");
  });

  it("flags a public use Wire on a proxy as a spend risk to fix now, also through its Room", () => {
    const card = healthIssues(
      input(
        {},
        addWire({
          targetKind: "card",
          targetId: C("anthropic-7f3a1b"),
          who: EVERYONE_MEMBER_ID,
          level: "use",
        }),
      ),
    ).find((issue) => issue.kind === "public_proxy_spend");
    expect(card).toMatchObject({ when: "now", cardId: "anthropic-7f3a1b" });
    const room = healthIssues(
      input(
        {},
        addWire({
          targetKind: "room",
          targetId: "ai" as never,
          who: EVERYONE_MEMBER_ID,
          level: "use",
          ops: ["proxy.*"],
        }),
      ),
    ).find((issue) => issue.kind === "public_proxy_spend");
    expect(room?.cardId).toBe("openai-2c9d41");
    expect(room?.text).toContain("through its Room");
  });

  it("does not flag a public Wire that cannot call the proxy", () => {
    const cases: Partial<Pick<Wire, "level" | "ops" | "asks" | "endsAt">>[] = [
      { level: "view" },
      { level: "use", ops: ["compose.logs"] },
      { level: "use", asks: "you" as never },
      { level: "use", endsAt: NOW - 1 },
    ];
    for (const over of cases) {
      const issues = healthIssues(
        input(
          {},
          addWire({
            targetKind: "card",
            targetId: C("anthropic-7f3a1b"),
            who: EVERYONE_MEMBER_ID,
            level: "use",
            ...over,
          }),
        ),
      );
      expect(kinds(issues), JSON.stringify(over)).not.toContain("public_proxy_spend");
    }
  });

  it("flags a proxy whose key a machine reads directly", () => {
    const issues = healthIssues(
      input(
        {},
        addWire({ targetKind: "card", targetId: C("secrets"), who: "t3-studio" as never, level: "control" }),
      ),
    );
    const bypass = issues.filter((issue) => issue.kind === "proxy_backend_bypass");
    // Both demo proxies read their keys on the vault `secrets`.
    expect(bypass.map((issue) => issue.cardId!).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      "anthropic-7f3a1b",
      "openai-2c9d41",
    ]);
    expect(bypass[0]?.text).toContain("t3 on studio can read its key");
  });

  it("flags a proxy whose upstream is an app that callers reach directly", () => {
    const issues = healthIssues(
      input({}, (graph) => ({
        ...graph,
        cards: graph.cards.map((card) =>
          card.id === "anthropic-7f3a1b"
            ? {
                ...card,
                capabilities: {
                  ...card.capabilities,
                  proxy: {
                    version: 2,
                    config: { baseUrl: "https://riffle.example.com/api" },
                    grantedBy: null,
                  },
                },
              }
            : card,
        ),
      })),
    );
    const bypass = issues.find((issue) => issue.id === "proxy_backend_bypass:anthropic-7f3a1b");
    expect(bypass?.text).toContain("People also reach riffle directly");
  });
});

describe("reported card issues", () => {
  it("says a plugin kind in its own words when the plugin sent no text", () => {
    const found = healthIssues(input({ cardIssues: demoCardIssues(NOW) })).find(
      (issue) => issue.kind === "model-sync.no_space",
    );
    expect(found).toMatchObject({
      name: "Model sync",
      text: "Its plugin model-sync reports: no space. Open the card and look there.",
      when: "later",
      fix: { kind: "card", cardId: "model-sync" },
    });
  });

  it("shows a plugin kind on its card with the reported detail as text", () => {
    const plugin = healthIssues(input({ cardIssues: demoCardIssues(NOW) })).find(
      (issue) => issue.kind === "camera.storage_low",
    );
    expect(plugin).toMatchObject({ cardId: "trek-site", fix: { kind: "card", cardId: "trek-site" } });
    expect(plugin?.text).toBe("The camera card has 8% of its storage left.");
  });

  it("drops an issue of a card the viewer cannot see, or of a kind no mute could name", () => {
    const issues = healthIssues(
      input({
        cardIssues: {
          "gone-card": [{ kind: "camera.storage_low", severity: "warning", since: NOW }],
          riffle: [{ kind: "Bad Kind!", severity: "critical", since: NOW }],
        },
      }),
    );
    expect(issues.some((issue) => issue.id.startsWith("card-issue:"))).toBe(false);
  });
});

describe("ignoring", () => {
  const issues = healthIssues(input({ liveMachines: demoLiveMachines(), cardIssues: demoCardIssues(NOW) }));

  it("hides a kind everywhere, or on one card only, and never counts it as resolved", () => {
    const everywhere = splitIssues(issues, { machine_unguarded: "forever" }, NOW);
    expect(kinds(everywhere.visible)).not.toContain("machine_unguarded");
    expect(kinds(everywhere.ignored)).toEqual(["machine_unguarded"]);
    expect(everywhere.visible.length + everywhere.ignored.length).toBe(issues.length);

    const onCard = splitIssues(issues, { "model-sync.no_space@model-sync": "forever" }, NOW);
    expect(onCard.ignored.map((issue) => issue.id)).toEqual(["card-issue:model-sync:model-sync.no_space:"]);
    expect(kinds(onCard.visible)).toContain("camera.storage_low");
  });

  it("shows an issue again once a snooze ends", () => {
    expect(splitIssues(issues, { machine_unguarded: NOW + 1000 }, NOW).ignored).toHaveLength(1);
    expect(splitIssues(issues, { machine_unguarded: NOW - 1 }, NOW).ignored).toHaveLength(0);
  });

  it("lists the rules that hold, without the notification mutes of the same map", () => {
    const mutes = decodeMutes({
      events: [],
      mutes: {
        ask: "forever",
        machine_unguarded: "forever",
        "camera.storage_low@trek-site": NOW + 5,
        job: NOW - 5,
      },
    });
    expect(activeRules(mutes, NOW)).toEqual([
      {
        key: "camera.storage_low@trek-site",
        kind: "camera.storage_low",
        cardId: "trek-site",
        until: NOW + 5,
      },
      { key: "machine_unguarded", kind: "machine_unguarded", cardId: null, until: "forever" },
    ]);
  });

  it("names every rule that hides an issue, so Un-ignore ends them all", () => {
    const issue = issues.find((each) => each.kind === "machine_unguarded")!;
    expect(
      rulesHiding(issue, { machine_unguarded: "forever", "machine_unguarded@studio": "forever" }, NOW),
    ).toEqual(["machine_unguarded", "machine_unguarded@studio"]);
  });

  it("lets the notification bell decode /api/notifications when Health issue mutes are present (R2-B1)", () => {
    const decoded = decodeFeed({
      events: [],
      mutes: {
        ask: "forever",
        machine_unguarded: "forever",
        "camera.storage_low@trek-site": NOW + 5_000,
      },
      quietHours: 24,
    });
    expect(decoded).toEqual({ events: [], mutes: { ask: "forever" }, quietHours: 24 });
    expect(() => decodeFeed({ events: [], mutes: {}, quietHours: 5 })).toThrow(/bad quietHours/);
    expect(() => decodeFeed({ events: [], mutes: { machine_unguarded: "invalid-until" } })).toThrow(
      /bad mutes/,
    );
  });
});

describe("plugin kinds", () => {
  it("read as words with their plugin", () => {
    expect(kindLabel("camera.storage_low")).toBe("Camera: storage low");
    const issues = healthIssues(
      input({
        cardIssues: { "trek-site": [{ kind: "camera.storage_low", severity: "critical", since: NOW }] },
      }),
    );
    expect(issues.find((issue) => issue.kind === "camera.storage_low")).toMatchObject({
      text: "Its plugin camera reports: storage low. Open the card and look there.",
      when: "now",
    });
  });
});
