// `access/through-view`: a view may call any operation, and only its shares decide. So every operation has to look at
// them before it does anything. This walks through the whole registry: a new one is checked here by itself, and fails until
// it looks at the view, or says that it has nothing to compare.
import { KITSHN_ROOM_ID, type MemberId, PAGE_HEADER, REQUEST_HEADER, YES_HEADER } from "@kitshn/core";
import { activeConfigOf } from "@kitshn/core/active-site";
import { describe, expect } from "vitest";
import { contracts } from "../scripts/operations.ts";
import { call, inside, looseRegistry, reason, setup } from "./every-operation.ts";
import { inputs, key } from "./op-inputs.ts";
import { approval, asks, both, type Fixture, kimVerifies, scenario } from "./two-approvals.ts";
import { getCard, putCard, putJob } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";

const MAP = "view:map" as MemberId;
const SSH_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
/** The second one says where a view finds the same. */
const COMPARES_NOTHING =
  /kitshn has nothing to compare with the shares of a view|A view does not call state\.(read|access)\..* in its `state` already/;
const OF_THE_VIEW = /"View: Map" (may not|does not have)/;

/** The operations that no view calls, by the cause. One that names a share by now fails here. */
const NOT_COMPARED = {
  "finds what the caller made, connects or answers": [
    ...["propose", "status", "disconnect", "review", "preview", "grant", "revoke"].map(
      (op) => "client." + op,
    ),
    ...["list", "review", "grant", "deny", "disconnect"].map((op) => "oauth." + op),
    ...["read", "cancel"].map((op) => "ask." + op),
    "command.status",
  ],
  "shows whatever its caller sees": [
    "state.read",
    "state.access",
    "secrets.list",
    "secrets.names",
    "deploy.context",
    "deploy.recipe_list",
    "deploy.recipe_read",
    "state.readiness",
  ],
  "depends on who set it up, or runs later as its caller": [
    ...["create", "update", "replace", "delete", "end"].map((op) => "subscriptions." + op),
    ...["cancel", "replay"].map((op) => "deliveries." + op),
  ],
  "takes only a machine": [
    "events.publish",
    ...["claim", "heartbeat", "credentials", "report", "stopped", "complete"].map((op) => "deliveries." + op),
  ],
  "takes only an owner in person": [
    "machines",
    "keep_on",
    "returned",
    "list",
    "make",
    "read",
    "recovery_key",
  ].map((op) => "copies." + op),
  "works out what it needs from the files of the deploy": [
    "deploy.ensure_card",
    ...["deploy", "revise", "upload", "bundle", "activate", "cancel", "inspect", "missing"].map(
      (op) => "release." + op,
    ),
  ],
};

/** Every operation once, through the Map. */
async function everyAnswer(storage: DurableObjectStorage) {
  const rename = await call(storage, "room.rename", { roomId: "r2", name: "Shed" }, "owner");
  if (!rename.result.ok) throw new Error(JSON.stringify(rename.result));
  // What some of them look at before they come to any share.
  const restart = { title: "Restart", level: "use", run: ["true"] };
  const app = { workload: { driver: "port", port: 8080, protocol: "http" }, actions: { restart } };
  putCard(storage.sql, card("c1", { roomId: "r1", placeId: "m1", capabilities: app } as never));
  const job = { kind: "exec.run", caller: "sam", progress: null, summary: null, createdAt: 1 } as const;
  putJob(storage.sql, { ...job, id: "j1", cardId: "c1", placeId: "m1", state: "running" });
  const checked = { op: "wire.delete", input: { wireId: "admin" } };
  const all: Record<string, unknown> = {
    ...inputs,
    "action.run": { cardId: "c1", action: "restart", key },
    "change.undo": rename.result.data,
    "exec.ssh": { cardId: "m1", sshPublicKey: SSH_KEY, key },
    "state.readiness": { _passive: true, call: checked },
  };
  const ran: string[] = [];
  const registry = looseRegistry(storage);
  const spied = {
    ...registry,
    run: (prepared: Parameters<typeof registry.run>[0], context: Parameters<typeof registry.run>[1]) => {
      ran.push(prepared.name);
      return registry.run(prepared, context);
    },
  };
  const kept = () =>
    JSON.stringify(
      ["cards", "rooms", "members", "wires", "changes", "jobs", "asks"].map((table) =>
        storage.sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray(),
      ),
    );
  const answers = new Map<string, string>();
  const changed: string[] = [];
  for (const name of Object.keys(contracts(storage).all)) {
    const before = kept();
    const outcome = await call(storage, name, all[name] ?? { cardId: "c1" }, "owner", undefined, {
      registry: spied,
      view: MAP,
    });
    answers.set(name, outcome.result.ok ? "ran" : reason(outcome));
    if (kept() !== before) changed.push(name);
  }
  return { answers, ran, changed };
}

describe("every operation of kitshn", () => {
  inside("looks at the shares of a view before it does anything", async (storage) => {
    setup(storage);
    storage.sql.exec("DELETE FROM wires WHERE who=?", MAP);
    const { answers, ran, changed } = await everyAnswer(storage);
    expect(answers.size).toBeGreaterThan(180);
    const unseen = [...answers].filter(([, said]) => !OF_THE_VIEW.test(said) && !COMPARES_NOTHING.test(said));
    expect(unseen).toEqual([]);
    expect(ran).toEqual([]);
    expect(changed).toEqual([]);
  });

  inside("goes on through a view that may do everything, or has nothing to compare", async (storage) => {
    setup(storage);
    const { answers } = await everyAnswer(storage);
    expect([...answers].filter(([, said]) => OF_THE_VIEW.test(said))).toEqual([]);
    const none = [...answers].filter(([, said]) => COMPARES_NOTHING.test(said)).map(([name]) => name);
    expect(none.toSorted()).toEqual(Object.values(NOT_COMPARED).flat().toSorted());
    for (const op of ["state.read", "state.access"])
      expect(answers.get(op)).toContain("in its `state` already");
  });
});

describe("what a handler checks inside", () => {
  /** The share of the Map, with these names. */
  const only = (f: Fixture, ...ops: readonly string[]) =>
    f.sql.exec("UPDATE wires SET ops=? WHERE id=?", JSON.stringify(ops), MAP);
  const op = (f: Fixture, name: string, input: object, view: string | null = MAP, who = "owner") =>
    f.onPage(who, view, "/op/" + name, input);
  const data = (answer: object) => (answer as { readonly data?: unknown }).data;

  scenario("gives a view no secret by an operation that reads more than its share names", async (f) => {
    const secret = { cardId: "api", key: "TOKEN", value: "hush", preview: false };
    expect(await op(f, "secrets.set", secret, null)).toMatchObject({ ok: true });
    expect(
      await op(f, "stores.set_bindings", { cardId: "app", bindings: { stores: ["api"] } }, null),
    ).toMatchObject({ ok: true });
    const env = { cardId: "app", env: { TOKEN: { kind: "secret", required: true } } };
    const read = async (view: string | null) => data(await op(f, "stores.env", env, view));
    expect(await read(null)).toMatchObject({ values: { TOKEN: "hush" } });
    expect(await read(MAP)).toMatchObject({ values: { TOKEN: "hush" } });
    only(f, "stores.env");
    expect(await read(MAP)).toMatchObject({ values: {} });
    only(f, "stores.env", "secrets.read.*");
    expect(await read(MAP)).toMatchObject({ values: { TOKEN: "hush" } });
    // The person at the page needs the right too.
    expect(JSON.stringify(await op(f, "stores.env", env, MAP, "kim"))).not.toContain("hush");
    expect(await op(f, "secrets.read", { cardId: "api", key: "TOKEN" })).toMatchObject({ ok: true });
    only(f, "secrets.read.OTHER");
    expect(await op(f, "secrets.read", { cardId: "api", key: "TOKEN" })).toMatchObject({
      error: { code: "refused", message: expect.stringMatching(OF_THE_VIEW) },
    });
  });

  scenario("lets a view set up nothing that later uses more than the view holds", async (f) => {
    const nightly = { title: "Nightly", level: "use", run: ["true"], schedule: "0 3 * * *" };
    const set = (view: string | null) =>
      op(f, "actions.configure", { cardId: "app", actions: { nightly } }, view);
    only(f, "actions.configure");
    expect(await set(MAP)).toMatchObject({
      error: { message: expect.stringContaining('This also needs a share that "View: Map" does not have') },
    });
    expect(getCard(f.sql, "app" as never)!.capabilities).not.toHaveProperty("actions");
    only(f, "actions.configure", "exec.run");
    expect(await set(MAP)).toMatchObject({ ok: true });
  });

  scenario("lets a view set up only a button whose press it may do itself", async (f) => {
    const wipe = { cardId: "api", op: "cf-app.teardown" };
    const set = (view: string | null, active: object) =>
      op(f, "site.configure", { cardId: "site", active }, view);
    const buttons = () => activeConfigOf(getCard(f.sql, "site" as never))?.ops;
    only(f, "site.configure");
    const refused = await set(MAP, { state: true, ops: { wipe } });
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.error!.message).toMatch(/^The button wipe does more than this view may do/);
    expect(buttons()).toBeUndefined();
    // Another change keeps a button that is there, and whose it is.
    expect(await set(null, { state: true, ops: { wipe } })).toMatchObject({ ok: true });
    const before = buttons();
    expect(before).toMatchObject({ wipe: { grantedBy: "owner" } });
    expect(await set(MAP, { state: true, kv: true, ops: { wipe } })).toMatchObject({ ok: true });
    expect(buttons()).toEqual(before);
    const two = { state: true, ops: { wipe, again: wipe } };
    expect(await set(MAP, two)).toMatchObject({ ok: false, error: { code: "refused" } });
    only(f, "site.configure", "cf-app.teardown");
    expect(await set(MAP, two)).toMatchObject({ ok: true });
  });

  scenario("gives a view no button that changes more rows than the view", async (f) => {
    const wipe = {
      cardId: "site",
      op: "site.rows_mutate",
      fixedInput: { collection: "own", action: "delete", id: "a" },
    };
    const set = () => op(f, "site.configure", { cardId: "site", active: { state: true, ops: { wipe } } });
    f.shareAll([
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, level: "use", requirements: [] },
      { id: "sets", targetId: KITSHN_ROOM_ID, who: MAP, ops: ["site.configure"], requirements: [] },
    ]);
    expect(await set()).toMatchObject({ ok: false, error: { code: "refused" } });
    f.shareAll([{ id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [] }]);
    expect(await set()).toMatchObject({ ok: true });
  });

  scenario("asks at the page for a hook only where the view may use its target too", async (f) => {
    const active = { kv: true, hooks: { mail: { target: { kind: "card", cardId: "app", path: "/in" } } } };
    const set = async () => {
      const more = { [PAGE_HEADER]: crypto.randomUUID(), [REQUEST_HEADER]: crypto.randomUUID() };
      return f.onPage("jo", MAP, "/op/site.configure", { cardId: "site", active }, { more });
    };
    const map = {
      targetId: KITSHN_ROOM_ID,
      who: MAP,
      ops: ["site.configure"],
      requirements: [{ kind: "page" }],
    };
    const shares = [
      { id: MAP, ...map },
      { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
    ] as const;
    f.shareAll(shares);
    const refused = await set();
    expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(refused.error!.message).toMatch(/^Hook mail needs use for site\.hook on app/);
    expect(refused.error!.message).toMatch(OF_THE_VIEW);
    f.shareAll([...shares, { id: "app", targetId: "app", targetKind: "card", who: MAP, requirements: [] }]);
    expect(await set()).toMatchObject({ error: { code: "confirm", question: { op: "site.configure" } } });
  });

  scenario("starts no button again through a view that may not press it", async (f) => {
    const lamp = { cardId: "api", op: "cf-app.teardown" };
    const set = () => f.op("bot", "site.configure", { cardId: "site", active: { ops: { lamp } } });
    const { askId } = await set();
    await both(f, askId);
    expect(await set()).toMatchObject({ ok: true });
    const end = { cardId: "site", request: askId, action: "button:lamp" };
    expect(await f.op("owner", "card.look_end", end)).toMatchObject({ ok: true });
    only(f, "site.configure");
    const again = { cardId: "site", again: "button:lamp" };
    expect(await op(f, "site.configure", again)).toMatchObject({ ok: false, error: { code: "refused" } });
    const { ops } = activeConfigOf(getCard(f.sql, "site" as never))!;
    expect(ops).toMatchObject({ lamp: { grantedBy: "bot", approval: askId } });
  });

  scenario("sets up and starts a button through a view that asks at the page", async (f) => {
    const lamp = { cardId: "api", op: "cf-app.teardown" };
    const input = { cardId: "site", active: { ops: { lamp } } };
    const { askId } = await f.op("bot", "site.configure", input);
    await both(f, askId);
    expect(await f.op("bot", "site.configure", input)).toMatchObject({ ok: true });
    const end = { cardId: "site", request: askId, action: "button:lamp" };
    expect(await f.op("owner", "card.look_end", end)).toMatchObject({ ok: true });
    f.shareAll([
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [{ kind: "page" }] },
      { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
    ]);
    const buttons = () => activeConfigOf(getCard(f.sql, "site" as never))!.ops;
    const withYes = async (change: object) => {
      const more = { [PAGE_HEADER]: crypto.randomUUID(), [REQUEST_HEADER]: crypto.randomUUID() };
      const send = (yes?: string) =>
        f.onPage("jo", MAP, "/op/site.configure", change, {
          more: { ...more, ...(yes && { [YES_HEADER]: yes }) },
        });
      const before = buttons();
      const { error } = await send();
      expect(error).toHaveProperty("question");
      expect(buttons()).toEqual(before);
      return send((error as unknown as { question: { change: string } }).question.change);
    };
    expect(await withYes({ cardId: "site", again: "button:lamp" })).toMatchObject({ ok: true });
    expect(buttons()).toMatchObject({ lamp: { grantedBy: "jo" } });
    expect(buttons()!.lamp).not.toHaveProperty("approval");
    const two = { ops: { lamp, second: lamp } };
    expect(await withYes({ cardId: "site", active: two })).toMatchObject({ ok: true });
    expect(buttons()).toMatchObject({ second: { grantedBy: "jo" } });
  });

  scenario(
    "asks no question for an Action that never runs, because the person needs a yes each time",
    async (f) => {
      const nightly = { title: "Nightly", level: "use", run: ["true"], schedule: "0 3 * * *" };
      const set = (view: string | null) =>
        f.onPage(
          "jo",
          view,
          "/op/actions.configure",
          { cardId: "app", actions: { nightly } },
          { more: { [PAGE_HEADER]: crypto.randomUUID(), [REQUEST_HEADER]: crypto.randomUUID() } },
        );
      const asking = [{ kind: "page" }] as const;
      f.shareAll([{ id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: asking }]);
      expect((await set(null)).error?.message).toContain("need exec.run on the machine");
      f.shareAll([
        { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: asking },
        { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
      ]);
      expect((await set(MAP)).error).toHaveProperty("question");
    },
  );

  scenario("asks nobody for a button that the view does not get by it", async (f) => {
    f.shareAll([
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [approval("jo")] },
      { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
    ]);
    const lamp = { cardId: "api", op: "cf-app.teardown" };
    const set = (active: object) => op(f, "site.configure", { cardId: "site", active });
    expect(await set({ ops: { lamp } })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
    expect(await set({ state: true })).toMatchObject(asks);
  });

  scenario("asks whom the share of the view names, for any operation", async (f) => {
    await op(f, "secrets.set", { cardId: "api", key: "TOKEN", value: "hush", preview: false }, null);
    f.shareAll([
      { id: MAP, targetId: KITSHN_ROOM_ID, who: MAP, requirements: [approval("jo")] },
      { id: "jo", targetId: KITSHN_ROOM_ID, who: "jo", requirements: [] },
    ]);
    const read = () => op(f, "secrets.read", { cardId: "api", key: "TOKEN" });
    const { askId } = await read();
    expect(f.told).toEqual(["jo"]);
    expect(JSON.stringify(await read())).not.toContain("hush");
    await f.approve("jo", askId);
    expect(data(await read())).toEqual({ value: "hush" });
  });

  scenario("lets a view follow the Job of its person only with a share", async (f) => {
    const job = { kind: "exec.run", caller: "owner", progress: null, summary: null, createdAt: 1 } as const;
    putJob(f.sql, { ...job, id: "j1", cardId: "box", placeId: "box", state: "running" });
    const read = (view: string | null) => op(f, "jobs.get", { cardId: "box", jobId: "j1" }, view);
    only(f, "card.move");
    expect(await read(null)).toMatchObject({ ok: true });
    expect(await read(MAP)).toMatchObject({ error: { message: expect.stringMatching(OF_THE_VIEW) } });
    only(f, "jobs.get");
    expect(await read(MAP)).toMatchObject({ ok: true });
  });

  /** The page sends these on the way of combined approvals, so that somebody can verify in place. */
  const IN_PLACE = {
    "room.rename": { roomId: "garden", name: "Yard" },
    "card.set_tags": { cardId: "site", tags: ["archived"] },
    "card.set_data": { cardId: "site", name: "New" },
  } as const;
  for (const [name, input] of Object.entries(IN_PLACE))
    scenario(`keeps to the shares of the view where somebody verifies in place: ${name}`, async (f) => {
      expect(await f.own("owner", name, input, { view: MAP })).toMatchObject({ ok: true });
      only(f, "card.move");
      expect(await f.own("owner", name, input, { view: MAP })).toMatchObject({
        error: { code: "refused", message: expect.stringMatching(OF_THE_VIEW) },
      });
      only(f, name);
      f.unshare();
      f.grant("garden", "kim", { id: "passkey", needsPasskey: true });
      f.changed();
      const { askId } = await f.own("kim", name, input, { view: MAP });
      expect(askId, name).toBeTruthy();
      await kimVerifies(f, askId!);
      // The share of the view counts when it runs, and not only when they asked.
      only(f, "card.move");
      expect(await f.own("kim", name, input, { view: MAP, parent: askId! })).toMatchObject({ ok: false });
      only(f, name);
      const again = await f.own("kim", name, input, { view: MAP });
      if (again.askId) await kimVerifies(f, again.askId);
      expect(
        again.ok ? again : await f.own("kim", name, input, { view: MAP, parent: again.askId! }),
      ).toMatchObject({ ok: true });
    });

  scenario("answers no view on an address that does not look at its shares", async (f) => {
    for (const name of ["state.read", "state.access"])
      expect(await f.own("owner", name, {}, { view: MAP }), name).toMatchObject({ status: 403 });
    const get = { method: "GET" };
    for (const path of ["state", "history", "plugins", "sessions", "machines"])
      expect(await f.onPage("owner", MAP, "/api/" + path, undefined, get), path).toMatchObject({
        status: 403,
        error: { message: expect.stringContaining("takes no call of a view") },
      });
    expect(await f.onPage("owner", MAP, "/mcp", { method: "tools/list" })).toMatchObject({ status: 403 });
    expect(await f.onPage("owner", null, "/api/plugins", undefined, get)).toMatchObject({ status: 200 });
  });
});

describe("what runs later, with nobody at the page", () => {
  const ENTRIES = {
    "a hook": [
      { hooks: { mail: { target: { kind: "card", cardId: "app", path: "/in" } } } },
      /^Hook mail needs use for site\.hook on app/,
    ],
    "a hook with a key": [
      {
        hooks: {
          mail: { target: { kind: "external", urlStore: { storeId: "app", key: "K" } }, delivery: "queue" },
        },
      },
      /^Hook mail needs permission to read K of app/,
    ],
    "a webhook": [
      {
        kv: true,
        inbound: {
          ci: { auth: { secretStore: { storeId: "app", key: "K" } }, target: { kind: "kv", key: "x" } },
        },
      },
      /^Webhook ci needs permission to read K of app/,
    ],
    "a button": [
      { ops: { lamp: { cardId: "app", op: "cf-app.teardown" } } },
      /^Button lamp needs cf-app\.teardown on app/,
    ],
  } as const;
  for (const [what, [active, says]] of Object.entries(ENTRIES))
    scenario(`${what} does not rest on a share of its person that asks at the page`, async (f) => {
      f.sql.exec("DELETE FROM wires WHERE who='kim'");
      const share = (id: string, requirements: readonly object[]) =>
        ({ id, targetId: id, targetKind: "card", who: "kim", requirements }) as never;
      const set = () => {
        const more = { [PAGE_HEADER]: crypto.randomUUID(), [REQUEST_HEADER]: crypto.randomUUID() };
        return f.onPage("kim", null, "/op/site.configure", { cardId: "site", active }, { more });
      };
      f.shareAll([share("site", []), share("app", [{ kind: "page" }])]);
      f.changed();
      // A yes would save something that never works.
      expect(await set()).toMatchObject({
        ok: false,
        error: { code: "refused", message: expect.stringMatching(says) },
      });
      f.shareAll([share("site", []), share("app", [])]);
      f.changed();
      expect(await set()).toMatchObject({ ok: true });
    });

  scenario("a button that is there and stopped keeps nobody from another change of the Site", async (f) => {
    f.sql.exec("DELETE FROM wires WHERE who='kim'");
    const share = (id: string, requirements: readonly object[]) =>
      ({ id, targetId: id, targetKind: "card", who: "kim", requirements }) as never;
    const [active] = ENTRIES["a button"];
    let page = { [PAGE_HEADER]: crypto.randomUUID(), [REQUEST_HEADER]: crypto.randomUUID() };
    const set = (more: object = {}, yes?: string) => {
      const headers = { ...page, ...(yes && { [YES_HEADER]: yes }) };
      const input = { cardId: "site", active: { ...active, ...more } };
      return f.onPage("kim", null, "/op/site.configure", input, { more: headers });
    };
    f.shareAll([share("site", []), share("app", [])]);
    f.changed();
    expect(await set()).toMatchObject({ ok: true });
    f.shareAll([share("site", []), share("app", [{ kind: "page" }])]);
    f.changed();
    page = { [PAGE_HEADER]: crypto.randomUUID(), [REQUEST_HEADER]: crypto.randomUUID() };
    // The change names the card of the button, so it needs the yes of its person, and that is all.
    const { error } = await set({ kv: true });
    expect(error).toMatchObject({ code: "confirm" });
    const { change } = (error as unknown as { question: { change: string } }).question;
    expect(await set({ kv: true }, change)).toMatchObject({ ok: true });
  });
});
