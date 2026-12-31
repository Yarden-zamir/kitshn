// A deleted card comes back with its Actions, set up by whoever presses Undo (`recovery/works-again`).
import { type JsonObject } from "@kitshn/core";
import { expect, vi } from "vitest";
import { getCard, putCard, putWire, type Wire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import {
  type Answer,
  approval,
  asks,
  type Fixture,
  HOUR,
  kimVerifies,
  machineOf,
  scenario,
} from "./two-approvals.ts";

const backup = { title: "Backup", level: "control", run: ["restic", "backup"], schedule: "0 3 * * *" };
const ping = { title: "Ping", level: "control", kind: "http", url: "https://ping.example.org/x" };
const actions = { backup, ping };
const full = {
  targetKind: "room",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
};
const gives = (f: Fixture, who: string, more: object) =>
  putWire(f.sql, { ...full, id: `${who}-${JSON.stringify(more).length}`, who, ...more } as Wire);

/** The app "nas" of the garden runs on "box", which is in the shed. The owner set its Actions up. */
const ready = async (f: Fixture) => {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE who IN ('jo','kim')");
  vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
  machineOf(f);
  putCard(f.sql, card("box", { roomId: "shed", capabilities: { place: {} } }));
  const workload = { driver: "compose" };
  putCard(f.sql, card("nas", { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
  f.restart();
  f.changed();
  expect(await f.op("owner", "actions.configure", { cardId: "nas", actions })).toMatchObject({ ok: true });
  return vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue({ pid: 1 } as never);
};
const night = async (f: Fixture) => {
  f.advance(24 * HOUR);
  await f.ticks();
};
const ofCard = (f: Fixture) =>
  getCard(f.sql, "nas")?.capabilities.actions?.config as Record<string, JsonObject> | undefined;
/** Deletes the card, and gives back the call that undoes it. */
const deleted = async (f: Fixture, who: string, approvers: readonly string[] = []) => {
  const remove = () => f.op(who, "card.delete", { cardId: "nas" });
  let gone = await remove();
  if (approvers.length > 0) {
    for (const each of approvers) await f.approve(each, gone.askId!);
    gone = await remove();
  }
  expect(gone, JSON.stringify(gone)).toMatchObject({ ok: true });
  expect(getCard(f.sql, "nas")).toBeNull();
  return { changeId: gone.data.changeId as string };
};
/** Whether the page offers the Undo to somebody. */
const offered = async (f: Fixture, who: string, changeId: string) => {
  const answer = await (await f.browser(who))(`/api/changes/${changeId}`);
  return (await answer.json<{ undoable: boolean }>()).undoable;
};
const fine = (answer: Answer) => expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });

scenario("an owner brings it back, and it runs in the name of the owner", async (f) => {
  const start = await ready(f);
  gives(f, "kim", { targetId: "kitshn" });
  fine(await f.op("kim", "change.undo", await deleted(f, "owner")));
  expect(ofCard(f)).toMatchObject({ backup: { ...backup, grantedBy: "kim" }, ping: { grantedBy: "kim" } });
  await night(f);
  expect(start).toHaveBeenCalledTimes(1);
});

scenario("whoever may not run commands on the machine brings nothing back", async (f) => {
  await ready(f);
  gives(f, "kim", { targetId: "garden" });
  const undone = await f.op("kim", "change.undo", await deleted(f, "kim"));
  expect(undone, JSON.stringify(undone)).toMatchObject({ ok: false });
  expect(undone.askId).toBeUndefined();
  expect(getCard(f.sql, "nas")).toBeNull();
});

for (const approvers of [["owner"], ["owner", "jo"]])
  scenario(`runs on the approvals of ${approvers.join(" and ")}, who read what it runs`, async (f) => {
    const start = await ready(f);
    gives(f, "jo", { targetId: "kitshn" });
    f.share(approvers.map(approval), { targetId: "kitshn" });
    f.changed();
    const change = await deleted(f, "bot", approvers);
    const undo = () => f.op("bot", "change.undo", change);
    const asked = await undo();
    expect(asked, JSON.stringify(asked)).toMatchObject(asks);
    expect(getCard(f.sql, "nas")).toBeNull();
    const page = JSON.stringify(await f.view("owner", asked.askId!));
    expect(page).toContain("restic");
    expect(page).toMatch(/Runs by itself, .*as bot/);
    for (const each of approvers) await f.approve(each, asked.askId!);
    fine(await undo());
    expect(ofCard(f)).toMatchObject({ backup: { grantedBy: "bot", approval: asked.askId } });
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
    // It rests on that share, so it stops without it.
    f.unshare();
    f.changed();
    await night(f);
    expect(start).toHaveBeenCalledTimes(1);
  });

scenario("runs on one passkey of whoever has to verify", async (f) => {
  const start = await ready(f);
  gives(f, "kim", { targetId: "kitshn", needsPasskey: true });
  f.changed();
  const change = await deleted(f, "owner");
  expect(await offered(f, "kim", change.changeId)).toBe(true);
  const undo = () => f.own("kim", "change.undo", change);
  const asked = await undo();
  expect(asked, JSON.stringify(asked)).toMatchObject(asks);
  await kimVerifies(f, asked.askId!);
  fine(await undo());
  await night(f);
  expect(start).toHaveBeenCalledTimes(1);
});

scenario("says that a card that an Action needs is gone, and brings nothing back", async (f) => {
  await ready(f);
  putCard(f.sql, card("vault", { roomId: "garden" }));
  const set = { cardId: "nas", actions: { backup: { ...backup, secrets: ["vault"] } } };
  fine(await f.op("owner", "actions.configure", set));
  const change = await deleted(f, "owner");
  f.sql.exec("DELETE FROM cards WHERE id='vault'");
  f.changed();
  const undone = await f.op("owner", "change.undo", change);
  expect(undone.error?.message).toContain("uses a card that is gone");
  expect(getCard(f.sql, "nas")).toBeNull();
});

scenario("offers no Undo for an app with more access to its machine, and says so before", async (f) => {
  await ready(f);
  const workload = { driver: "compose", hostAccess: ["privileged"] };
  putCard(f.sql, card("deep", { roomId: "garden", placeId: "box", capabilities: { workload } as never }));
  f.share([approval("owner")]);
  f.changed();
  const remove = () => f.op("bot", "card.delete", { cardId: "deep" });
  const asked = await remove();
  const { decision } = (await f.view("owner", asked.askId!))!;
  expect(JSON.stringify(decision)).toContain("Undo cannot bring this card back");
  await f.approve("owner", asked.askId!);
  const gone = await remove();
  fine(gone);
  expect(await offered(f, "owner", gone.data.changeId)).toBe(false);
  const undone = await f.op("owner", "change.undo", { changeId: gone.data.changeId });
  expect(undone.error?.message).toContain("Undo cannot bring this card back");
});

scenario("whoever approves reads the command of an Action that somebody starts by hand too", async (f) => {
  await ready(f);
  const wipe = { title: "Wipe", level: "control", run: ["rm", "-rf", "/srv/all"] };
  fine(await f.op("owner", "actions.configure", { cardId: "nas", actions: { wipe, backup } }));
  f.share([approval("owner")], { targetId: "kitshn" });
  f.changed();
  const asked = await f.op("bot", "change.undo", await deleted(f, "bot", ["owner"]));
  const page = JSON.stringify(await f.view("owner", asked.askId!));
  expect(page).toContain("rm -rf /srv/all");
  expect(page).toContain("Starts by itself with the access of: bot");
  expect(page).not.toContain("with the access of: owner");
  expect(page).toContain("restic backup");
});

scenario("a button that starts an Action of its own card works again on approvals", async (f) => {
  await ready(f);
  const cardId = "site";
  const lamp = { ...ping, title: "Lamp" };
  fine(await f.op("owner", "actions.configure", { cardId, actions: { lamp } }));
  const active = { ops: { lamp: { cardId, op: "action.lamp" } } };
  fine(await f.op("owner", "site.configure", { cardId, active }));
  f.share([approval("owner")], { targetId: "kitshn" });
  f.changed();
  const remove = () => f.op("bot", "card.delete", { cardId });
  await f.approve("owner", (await remove()).askId!);
  const { changeId } = (await remove()).data;
  const undo = () => f.op("bot", "change.undo", { changeId });
  await f.approve("owner", (await undo()).askId!);
  fine(await undo());
  const { data } = await f.op("owner", "site.approvals", { cardId });
  expect(data.approvals).toMatchObject([{ name: "button:lamp", approval: { ended: null } }]);
});

scenario("settings of a Site that this version cannot read come back as they were", async (f) => {
  await ready(f);
  const config = { kv: "from another version", collections: { notes: {} } };
  f.sql.exec(
    "INSERT OR REPLACE INTO card_capabilities(card_id,capability,version,config) VALUES('site','data',1,?)",
    JSON.stringify(config),
  );
  f.changed();
  const { data } = await f.op("owner", "card.delete", { cardId: "site" });
  fine(await f.op("owner", "change.undo", { changeId: data.changeId }));
  expect(getCard(f.sql, "site")?.capabilities.data?.config).toEqual(config);
});
