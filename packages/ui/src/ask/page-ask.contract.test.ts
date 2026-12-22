// The request for a page, from the real kernel to the real screen and back. A fixture once left out a field that the
// kernel sends, and nobody could choose "New versions for a day".
import { Database } from "bun:sqlite";
import { KITSHN_ROOM_ID, type MemberId } from "@kitshn/core";
import { fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { migrateV3 } from "../../../edge/src/v3/db/schema.ts";
import { getAsk, putMember, putRoom, putWire, type Wire } from "../../../edge/src/v3/db/store.ts";
import { askView } from "../../../edge/src/v3/kernel/asks.ts";
import { loadGraph } from "../../../edge/src/v3/kernel/graph.ts";
import { runOp, type Caller } from "../../../edge/src/v3/kernel/op.ts";
import { syncZoneCards } from "../../../edge/src/v3/kernel/zones.ts";
import { createRegistry } from "../../../edge/src/v3/plugins/registry.ts";
import { decodeAsk } from "../lib/kernel.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { toAskView } from "./source.ts";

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

it("lets the approver allow new versions for a day", async () => {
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
    const plugins = { askKey: new Uint8Array(32), registry: createRegistry([]), body: null, publish() {} };
    return (await runOp(storage, caller, name, input, Date.now(), plugins)).result;
  };
  const files = [{ path: "index.html", contentType: "text/html", sha256: "0".repeat(64) }];
  const siteDrop = {
    requestId: crypto.randomUUID(),
    source: "folder",
    hostname: "report.example.com",
    files,
  };
  const workload = { driver: "site", hostname: null, name: "report" };
  const asked = await op("agent", "card.create", {
    name: "report",
    roomId: "team",
    placeId: null,
    capabilities: { workload },
    siteDrop,
  });
  if (!("askId" in asked)) throw new Error("Expected an Ask: " + JSON.stringify(asked));

  const read = () => {
    const viewer = "ana" as MemberId;
    const view = askView(getAsk(sql, asked.askId)!, loadGraph(sql), Date.now(), { viewer });
    return toAskView(decodeAsk(JSON.parse(JSON.stringify({ ...view, byYou: true }))));
  };
  const onAnswer = vi.fn();
  const show = () =>
    createElement(ApprovalCard, {
      ask: read(),
      position: 0,
      total: 1,
      now: Date.now(),
      busy: false,
      onAnswer,
      onRevoke: () => {},
      onGo: () => {},
    });
  const { unmount } = render(show());
  fireEvent.click(screen.getByRole("button", { name: "New versions for a day" }));
  fireEvent.click(screen.getByRole("button", { name: /^Approve/ }));
  const [input] = onAnswer.mock.calls[0]!;
  expect(input).toMatchObject({ askId: asked.askId, answer: "approve", duration: "24h" });
  expect(await op("ana", "ask.answer", input)).toMatchObject({ ok: true });
  unmount();
  render(show());
  expect(screen.getByText(/^New versions allowed/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revoke now" })).toBeTruthy();
});
