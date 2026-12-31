// Requests from the real kernel to the real screen and back. A fixture once left out a field that the kernel sends, and
// nobody could choose "New versions for a day".
import { Database } from "bun:sqlite";
import { KITSHN_ROOM_ID, type AskId, type MemberId } from "@kitshn/core";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrateV3, olderKitshn } from "../../../edge/src/v3/db/schema.ts";
import { getAsk, putMember, putRoom, putWire, type Wire } from "../../../edge/src/v3/db/store.ts";
import { askView } from "../../../edge/src/v3/kernel/asks.ts";
import { loadGraph } from "../../../edge/src/v3/kernel/graph.ts";
import { runOp, type Caller } from "../../../edge/src/v3/kernel/op.ts";
import { syncZoneCards } from "../../../edge/src/v3/kernel/zones.ts";
import { createRegistry } from "../../../edge/src/v3/plugins/registry.ts";
import { decodeAsk } from "../lib/kernel.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { toAskView } from "./source.ts";

// The page of a request from before the update. It goes with the old code.
beforeAll(() => void (olderKitshn.starts = true));
afterAll(() => void (olderKitshn.starts = false));

/** The storage of a Durable Object on `bun:sqlite`. */
function memoryStorage() {
  const db = new Database(":memory:");
  const exec = (text: string, ...args: (string | number | null)[]) => {
    const statement = db.prepare(text);
    const rows = statement.all(...args);
    return {
      toArray: () => rows,
      one: () => rows[0],
      rowsWritten: db.query<{ n: number }, []>("SELECT changes() AS n").get()!.n,
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  };
  const transactionSync = <T>(body: () => T): T => db.transaction(body)();
  return { sql: { exec }, transactionSync } as unknown as Parameters<typeof runOp>[0];
}

/** A kernel where `agent` asks `ana` for everything in the Room Team, and Ana's screen. */
function world() {
  const storage = memoryStorage();
  migrateV3(storage);
  const { sql } = storage;
  const wire = {
    targetKind: "room",
    ops: null,
    needsPasskey: false,
    endsAt: null,
    level: "control",
  } as const;
  const wires: Wire[] = [
    { ...wire, id: "owner", targetId: KITSHN_ROOM_ID, who: "ana", asks: null },
    { ...wire, id: "asks", targetId: "team", who: "agent", asks: "ana" },
  ];
  putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
  putMember(sql, { id: "ana", kind: "leaf", verifier: "person", externalId: "ana@example.com", body: {} });
  putMember(sql, { id: "agent", kind: "leaf", verifier: "token", externalId: "thread", body: {} });
  for (const each of wires) putWire(sql, each);
  syncZoneCards(sql, ["example.com"]);

  const op = async (memberId: string, name: string, input: unknown) => {
    const caller: Caller = {
      memberId: memberId as MemberId,
      passkey: false,
      preview: false,
      plugin: null,
      ask: { intent: null, labels: null, requestedDuration: "once" },
    };
    const plugins = {
      askKey: new Uint8Array(32),
      registry: createRegistry([]),
      body: null,
      publish() {},
      host: "kit.example.com",
    };
    return (await runOp(storage, caller, name, input, Date.now(), plugins)).result;
  };
  const ask = async (name: string, input: unknown) => {
    const asked = await op("agent", name, input);
    if (!("askId" in asked)) throw new Error("Expected an Ask: " + JSON.stringify(asked));
    return asked.askId;
  };
  const onAnswer = vi.fn();
  const show = (askId: AskId) => {
    const view = askView(getAsk(sql, askId)!, loadGraph(sql), Date.now(), { viewer: "ana" as MemberId });
    const ask = toAskView(decodeAsk(JSON.parse(JSON.stringify({ ...view, byYou: true }))));
    const props = { position: 0, total: 1, now: Date.now(), busy: false, onRevoke: () => {}, onGo: () => {} };
    return render(createElement(ApprovalCard, { ask, onAnswer, ...props }));
  };
  return { sql, wire, op, ask, show, onAnswer };
}

function pageInput() {
  const files = [{ path: "index.html", contentType: "text/html", sha256: "0".repeat(64) }];
  const siteDrop = {
    requestId: crypto.randomUUID(),
    source: "folder",
    hostname: "report.example.com",
    files,
  };
  const workload = { driver: "site", hostname: null, name: "report" };
  return {
    name: "report",
    roomId: "team",
    placeId: null,
    capabilities: { workload },
    siteDrop,
  };
}

it("lets the approver allow new versions for a day", async () => {
  const { op, ask, show, onAnswer } = world();
  const askId = await ask("card.create", pageInput());
  const { unmount } = show(askId);
  fireEvent.click(screen.getByRole("button", { name: "New versions for a day" }));
  const approve = screen.getByRole<HTMLButtonElement>("button", { name: /^Approve/ });
  // It turns on once the number of files was on screen.
  await waitFor(() => expect(approve.disabled).toBe(false));
  fireEvent.click(approve);
  const [input] = onAnswer.mock.calls[0]!;
  expect(input).toMatchObject({ askId, answer: "approve", duration: "24h" });
  expect(await op("ana", "ask.answer", input)).toMatchObject({ ok: true });
  unmount();
  show(askId);
  expect(screen.getByText(/^New versions allowed/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revoke now" })).toBeTruthy();
});

const open = () => screen.queryByRole("region", { name: "Open to the internet" })?.textContent ?? "";
const pill = (text: string) => screen.queryByText(text, { selector: ".pill span" }) !== null;

it("says that a page in an open Room opens to the internet", async () => {
  const { sql, wire, ask, show } = world();
  putWire(sql, { ...wire, id: "open", targetId: "team", who: "everyone", level: "view", asks: null });
  show(await ask("card.create", pageInput()));
  expect(open()).toContain("Anyone on the internet can open it.");
  expect(pill("Access forever")).toBe(true);
});

it("says what the edit of a Wire gives, also when the approval does not end with it", async () => {
  const { sql, wire, ask, show } = world();
  putMember(sql, { id: "bob", kind: "leaf", verifier: "person", externalId: "bob@example.com", body: {} });
  putWire(sql, { ...wire, id: "kept", targetId: "team", who: "bob", level: "view", asks: null });
  // The agent holds this access already, so the approval counts for the call and names no new Wire.
  putWire(sql, { ...wire, id: "own", targetId: "team", who: "agent", level: "use", asks: null });
  const { id: wireId, ...grant } = { ...wire, id: "kept", targetId: "team", who: "everyone", level: "use" };
  show(await ask("wire.set", { ...grant, wireId, asks: null }));
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
    "Anyone on the internet gets use on the Room Team and all in it, without an end.",
  );
  expect(open()).toContain("Anyone on the internet gains use on the Room Team and all in it.");
  expect(pill("Access forever") && pill("Can be undone")).toBe(true);
});

it("says that a group opens its Wires to the internet when Everyone joins it", async () => {
  const { sql, wire, ask, show } = world();
  putMember(sql, { id: "crew", kind: "set", body: { name: "crew" } });
  putWire(sql, { ...wire, id: "crew-access", targetId: "team", who: "crew", level: "view", asks: null });
  putWire(sql, {
    ...wire,
    id: "edit",
    targetId: KITSHN_ROOM_ID,
    who: "agent",
    ops: ["member.set"],
    asks: "ana",
  });
  show(await ask("member.set", { memberId: "crew", kind: "set", name: "crew", add: ["everyone"] }));
  expect(open()).toMatch(/gets: Team \(view\)/);
  expect(pill("Access forever")).toBe(true);
});

it("names no access for a change that gives none", async () => {
  const { sql, ask, show } = world();
  putRoom(sql, { id: "box", parentRoomId: "team", name: "Box" });
  show(await ask("room.rename", { roomId: "box", name: "Chest" }));
  expect(screen.queryByText(/^Access/, { selector: ".pill span" })).toBeNull();
  expect(pill("Can be undone")).toBe(true);
});
