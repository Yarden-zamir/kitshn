import { expect, test } from "bun:test";
import { Alerts, visible, type Snapshot } from "../src/inbox.ts";
function fixture(id = "r", caller = "sam"): Snapshot {
  return {
    account: {
      id: "a",
      version: "1",
      installation: "home",
      member: "k",
      email: "k@example.org",
      origin: "https://home.example.org",
      fingerprint: null,
      expiresAt: 120000,
    },
    requests: [
      {
        id,
        installation: "home",
        caller,
        originDevice: "Laptop",
        op: "run",
        target: "Docs",
        text: "Deploy",
        effects: [],
        expiresAt: 90000,
        state: "pending",
        rows: [
          {
            id: "row",
            kind: "approval",
            label: "Review",
            answered: false,
            validUntil: null,
            actions: ["approve"],
            nonce: "n",
          },
        ],
      },
    ],
    sessions: [],
    devices: [],
    temporary: [],
    bound: null,
  };
}
test("expiry and non-actionable rows dismiss without a socket", () => {
  const s = fixture();
  expect(visible(s, 89999)).toHaveLength(1);
  expect(visible(s, 90000)).toHaveLength(0);
  expect(visible({ ...s, account: { ...s.account, expiresAt: 3 } }, 3)).toHaveLength(0);
  for (const state of ["cancelled", "expired", "stale", "consumed", "ready", "denied"] as const)
    expect(visible({ ...s, requests: s.requests.map((r) => ({ ...r, state })) }, 0)).toHaveLength(0);
  expect(
    visible(
      {
        ...s,
        requests: s.requests.map((r) => ({ ...r, rows: r.rows.map((row) => ({ ...row, answered: true })) })),
      },
      0,
    ),
  ).toHaveLength(0);
  expect(visible({ ...s, account: { ...s.account, installation: "wrong" } }, 0)).toHaveLength(0);
});
test("coalesces launch, focus and reconnect per recipient and caller", () => {
  const a = new Alerts(),
    b = new Alerts();
  expect(a.update(fixture(), 0)).toBe(true);
  expect(a.update(fixture("r2", "jay"), 1)).toBe(false);
  expect(a.update({ ...fixture(), requests: [] }, 2)).toBe(false);
  expect(a.update(fixture("r3"), 15000)).toBe(false);
  expect(a.update(fixture("r4", "jay"), 16000)).toBe(true);
  expect(b.update(fixture(), 16000)).toBe(true);
  expect(a.update(fixture(), 60000)).toBe(false);
  expect(a.update(fixture("r5"), 61000)).toBe(true);
});
