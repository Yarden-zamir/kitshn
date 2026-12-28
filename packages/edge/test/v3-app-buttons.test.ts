// The buttons of a service run on its machine by the right of the service itself, and by nothing more.
import { describe, expect, vi } from "vitest";
import { addMemberEdge, getCard, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { actionsOf } from "../src/v3/kernel/exec.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { definerHolds } from "../src/v3/kernel/schedules.ts";
import { type Answer, type Fixture, machineOf, scenario } from "./two-approvals.ts";

const HELLO = { title: "Hello", level: "use", run: ["echo", "hi"] };
const start = (f: Fixture) => {
  f.unshare();
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  machineOf(f);
  addMemberEdge(f.sql, "label:deploy", "studio");
  f.awake.add("box");
  f.grant("garden", "bot", { id: "asks", asks: "owner" });
  vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
  f.sites.plugins = [
    {
      plugin: "service",
      version: "3.0.0",
      external: false,
      capability: { workload: ["service"] },
      ops: [{ name: "service.publish", mode: "session", level: "control" }],
    },
  ];
  f.restart();
  f.changed();
};
const make = (f: Fixture, commands: string[] = []) =>
  f.op("bot", "deploy.ensure_card", {
    cardId: "web",
    key: "web",
    driver: "service",
    hostnames: [],
    suggest: { room: "Garden" },
    buttons: true,
    commands,
  });
const publish = (f: Fixture, actions: object, digest = "a") =>
  f.op("bot", "service.publish", {
    cardId: "web",
    key: f.thumbprint,
    command: ["./run"],
    files: { count: 2, digest: digest.repeat(64) },
    envNames: [],
    actions,
  });
const goes = async (f: Fixture, actions: object, digest = "a") => {
  const done = await publish(f, actions, digest);
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true, data: { bringsActions: true } });
  expect(await f.opens(done.data)).toMatchObject({ ok: true });
  f.report(done.data.jobId, { kind: "start" });
  f.report(done.data.jobId, { kind: "exit", code: 0, signal: null });
  await f.done();
};
const press = async (f: Fixture, who = "bot", cardId = "web"): Promise<Answer> => {
  const answer = await f.op(who, "action.run", { cardId, action: "hello", key: f.thumbprint });
  // One run of a button goes at a time.
  if (answer.ok) f.report(answer.data.jobId, { kind: "exit", code: 0, signal: null });
  return answer;
};
const page = async (f: Fixture, askId: string | undefined) =>
  (await f.view("owner", askId!))!.effects.join("\n");
const holds = (f: Fixture) => {
  const web = getCard(f.sql, "web")!;
  return definerHolds(loadGraph(f.sql), web as never, Date.now())("hello", actionsOf(web as never)["hello"]!);
};
const again = (f: Fixture, client: string) => {
  machineOf(f, client);
  f.changed();
  f.restart();
};

describe("a button of a service that somebody approved for good", () => {
  scenario("the page names it, it runs, and it stops with the right of the service", async (f) => {
    start(f);
    const { askId } = await make(f, ["Hello"]);
    expect(await page(f, askId)).toContain(
      "Its buttons run there too: Hello. Also buttons that later versions bring.",
    );
    await f.approve("owner", askId);
    expect(await make(f, ["Hello"])).toMatchObject({ ok: true });
    await goes(f, { hello: HELLO });
    expect(actionsOf(getCard(f.sql, "web") as never)).toMatchObject({
      hello: { grantedBy: "bot", ofApp: true },
    });
    expect(holds(f)).toBe(true);
    for (const who of ["bot", "owner"]) {
      const pressed = await press(f, who);
      expect(pressed, JSON.stringify(pressed)).toMatchObject({ ok: true });
    }
    // Nobody else may press it than before.
    expect((await press(f, "kim")).ok).toBe(false);
    // Another computer.
    again(f, "second.access");
    expect((await press(f, "owner")).error?.message).toContain(
      "was connected again. The next deploy asks for it",
    );
    expect(holds(f)).toBe(false);
    const asked = await publish(f, { hello: HELLO }, "b");
    expect(await page(f, asked.askId)).toContain("Its buttons run there too: Hello.");
    await f.approve("owner", asked.askId);
    await goes(f, { hello: HELLO }, "b");
    expect(await press(f, "owner")).toMatchObject({ ok: true });
    // Its deployer loses the app.
    f.sql.exec("DELETE FROM wires WHERE id='w:web:deploy:bot'");
    f.changed();
    const refused = await press(f, "owner");
    expect(refused.error?.message).toContain("The button Hello does not run.");
    expect(refused.error?.message).toContain("may not run its code there any more");
    expect(holds(f)).toBe(false);
  });
  scenario("one that a later version brings asks nobody", async (f) => {
    start(f);
    const { askId } = await make(f);
    expect(await page(f, askId)).toContain("Buttons that later versions bring run there too.");
    await f.approve("owner", askId);
    await make(f);
    await goes(f, {});
    const before = f.requests().length;
    await goes(f, { hello: HELLO }, "b");
    expect(f.requests()).toHaveLength(before);
    expect(await press(f)).toMatchObject({ ok: true });
  });
  scenario("nothing on another card, on another machine, or by hand from the caller", async (f) => {
    start(f);
    await f.approve("owner", (await make(f)).askId);
    await make(f);
    const set = (cardId: string, action: object = HELLO) =>
      f.op("bot", "actions.configure", { cardId, actions: { hello: action } });
    const need = { ok: false, error: { message: expect.stringContaining("they need exec.run") } };
    putCard(f.sql, card("tool2", { roomId: "shed", placeId: "box" as never }));
    f.grant("tool2", "bot", { id: "tool2", targetKind: "card" });
    f.changed();
    expect(await set("tool2")).toMatchObject(need);
    // An app that is no service, also with the same right.
    const web = getCard(f.sql, "web")!;
    const workload = { driver: "compose", status: "online", hostnames: [] };
    putCard(f.sql, { ...web, capabilities: { workload: { version: 9, config: workload, grantedBy: null } } });
    f.changed();
    expect(await set("web")).toMatchObject(need);
    putCard(f.sql, web);
    f.changed();
    expect(await set("web")).toMatchObject({ ok: true });
    // Somebody who may run any command there sets one up, and what they send about it does not count.
    expect(
      await f.op("owner", "actions.configure", {
        cardId: "web",
        actions: { hello: { ...HELLO, title: "Hi", ofApp: true, approval: "mine", webhookNonce: "mine" } },
      }),
    ).toMatchObject({ ok: true });
    expect(actionsOf(getCard(f.sql, "web") as never)["hello"]).toEqual({
      ...HELLO,
      title: "Hi",
      grantedBy: "owner",
    });
  });
});
