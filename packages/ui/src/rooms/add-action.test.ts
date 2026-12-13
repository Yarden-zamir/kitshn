import { describe, expect, it } from "vitest";
import { addAction, newAction } from "./add-action.ts";
import { capabilityCard } from "./capability-card.ts";
import { RIFFLE_ACTIONS } from "./demo-exec.ts";

const machine = capabilityCard({ id: "studio", roomId: "home", capabilities: { place: {} } });
const command = { ...newAction(machine, false), title: "Disk space", command: "df -h" };
const api = { ...command, kind: "http" as const, url: "https://api.example.com" };

describe("Action definitions", () => {
  it("preserves hidden, scheduled and parameterized actions and removes only server stamps", () => {
    const card = capabilityCard({
      id: "app",
      roomId: "home",
      placeId: machine.id,
      capabilities: { workload: { driver: "compose" }, actions: RIFFLE_ACTIONS },
    });
    const current = Object.fromEntries(
      Object.entries(RIFFLE_ACTIONS).map(([name, action]) => {
        const { grantedBy: _by, ...definition } = { grantedBy: null, ...action };
        return [name, definition];
      }),
    );
    expect(addAction(card, { ...command, scheduled: true, frequency: "hourly" })).toEqual({
      actions: {
        ...current,
        disk_space: { title: "Disk space", level: "control", run: ["df", "-h"], schedule: "0 * * * *" },
      },
    });
  });

  it("keeps the button title and normalizes whitespace in a custom schedule", () => {
    expect(
      addAction(machine, {
        ...api,
        title: " בדיקה ",
        scheduled: true,
        frequency: "custom",
        cron: "*/15   9-17 * * 1-5",
      }),
    ).toEqual({
      actions: {
        action_1489_1491_1497_1511_1492: {
          title: "בדיקה",
          level: "control",
          kind: "http",
          method: "GET",
          url: api.url,
          schedule: "*/15 9-17 * * 1-5",
        },
      },
    });
  });

  it("refuses a name collision, hidden key, unreadable definition or full card", () => {
    const ping = { kind: "http", title: "Check", level: "control", url: api.url };
    for (const actions of [
      { disk_space: ping },
      { other: { ...ping, headers: { Authorization: "Bearer {secret:[hidden]}" } } },
      { other: null },
      Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`ping_${i}`, ping])),
    ]) {
      const card = capabilityCard({ id: "app", roomId: "home", capabilities: { actions } });
      expect(addAction(card, api)).toHaveProperty("error");
    }
  });

  it("rejects commands on the edge, invalid schedules and arguments without a value", () => {
    const edge = capabilityCard({ id: "place-edge", roomId: "home", capabilities: { place: {} } });
    expect(addAction(edge, command)).toHaveProperty("error");
    for (const change of [
      { command: "echo 'missing" },
      { command: 'echo ""' },
      { command: "echo {param}" },
      { service: "web" },
      { scheduled: true, time: "24:00" },
      { scheduled: true, frequency: "custom" as const, cron: "0 * *" },
    ])
      expect(addAction(machine, { ...command, ...change })).toHaveProperty("error");
  });

  it.each([
    "http://example.com",
    "https://127.0.0.1",
    "https://api.example.com/{secret:KEY}",
    "https://example.com/#section",
    "https://user@example.com",
  ])("rejects %s", (url) => {
    expect(addAction(machine, { ...api, url })).toHaveProperty("error");
  });
});
