import { expect, it, vi } from "vitest";
import { SiteData, type LiveSocket } from "./site-data.ts";

it("bounds picks per socket across attachment reloads without touching SQL", () => {
  const player = { table: "a".repeat(32), id: crypto.randomUUID(), choice: 0, windowStart: 0, changes: 0 };
  const socket: LiveSocket = {
    viewer: { principalId: null, name: null, level: "view", player },
    send: vi.fn(),
    close: vi.fn(),
    saveViewer: vi.fn(),
  };
  let current = socket;
  const sql = vi.fn(() => []);
  const data = new SiteData({ all: sql, iterate: sql, transaction: sql }, () => [current]);
  sql.mockClear();
  const pick = (choice: number) => {
    data.message(current, JSON.stringify({ type: "pick", choice }));
    current = { ...socket, viewer: structuredClone(current.viewer) };
  };
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    for (let n = 1; n <= 9; n++) pick(n);
    expect(current.viewer.player?.choice).toBe(8);
    now.mockReturnValue(2000);
    pick(0);
    expect(current.viewer.player?.choice).toBe(0);
    expect(socket.send).toHaveBeenCalledTimes(9);
    expect(socket.saveViewer).toHaveBeenCalledTimes(9);
    expect(sql).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it("limits a table independently of other visitors", () => {
  const sql = vi.fn(() => []);
  const viewer = (table: string) => ({
    principalId: null,
    name: null,
    level: "view" as const,
    player: { table, id: crypto.randomUUID(), choice: 0, windowStart: 0, changes: 0 },
  });
  const table = "a".repeat(32);
  const sockets: LiveSocket[] = [];
  const data = new SiteData({ all: sql, iterate: sql, transaction: sql }, () => sockets);
  for (let n = 0; n < 24; n++) {
    const guest = viewer(table);
    expect(data.admitProblem(guest)).toBeNull();
    sockets.push({ viewer: guest, send: vi.fn(), close: vi.fn() });
  }
  expect(data.admitProblem(viewer(table))).toContain("full");
  expect(data.admitProblem(viewer("b".repeat(32)))).toBeNull();
});
