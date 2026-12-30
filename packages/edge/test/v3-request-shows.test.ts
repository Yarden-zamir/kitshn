import { runInDurableObject } from "cloudflare:test";
import { KERNEL_SETS, PRIVATE_ROOM_ID, type AskDecision, type AskId, type CardId } from "@kitshn/core";
import { beforeEach, expect, it } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { getCard, putCard, putRoom, putWire, type Wire } from "../src/v3/db/store.ts";
import { withCapability } from "../src/v3/db/testkit.ts";
import { writeDevices } from "../src/v3/kernel/parity.ts";
import { requestMessage } from "../src/v3/requests/notifications.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { site } from "./site-files.ts";
import { dev, kernel, made, op, person, signed, wire as share } from "./worker.ts";

/**
 * What a request says about the inputs of its call, through the production Worker and a machine: where a secret of the
 * call may stand, what an approver may not see, and that an approval covers what its page said.
 */

const SECRET = "s3cret-value-that-nobody-may-read";
const RELEASES = ["20261220090000-aaaaaaa", "20261218091500-bbbbbbb", "20261210080000-ccccccc"] as const;
const inDb = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));
const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "card",
  targetId: "shop",
  who: "partner",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});
type Asked = { askId: AskId; text: string; decision: AskDecision; effects: string[] };

const deployed = (active: string) => (sql: SqlStorage) =>
  putCard(
    sql,
    withCapability(getCard(sql, "shop")!, "workload", {
      driver: "compose",
      hostname: "shop.example.com",
      deploy: {
        activeRelease: active,
        retainedReleases: [...RELEASES],
        strategy: "recreate",
        commit: null,
        at: 1,
      },
    }),
  );

/** The partner asks the owner for the app Shop, which runs on a machine that takes `compose.rollback`. */
async function seed() {
  const box = await machine("box");
  await inDb((sql) => {
    // The tests share one installation, and a caller has at most 10 open requests.
    sql.exec("DELETE FROM asks");
    sql.exec("DELETE FROM wires WHERE id='reads'");
    const groceries = getCard(sql, "groceries")!;
    putRoom(sql, { id: "vaults", parentRoomId: null, name: "Vaults" });
    putCard(sql, {
      ...groceries,
      id: "shop" as CardId,
      name: "Shop",
      placeId: "box",
      roomId: PRIVATE_ROOM_ID,
    });
    putCard(sql, {
      ...getCard(sql, "my-secrets")!,
      id: "vault-7" as CardId,
      name: "Payroll keys",
      roomId: "vaults",
    });
    deployed(RELEASES[0])(sql);
    const tuned = {
      ...getCard(sql, "photos")!,
      id: "tuned" as CardId,
      name: "Tuned",
      placeId: "box",
      capabilities: {},
    };
    putCard(sql, withCapability(tuned, "external:acme", {}));
    putWire(sql, wire("asks-tuned", { targetId: "tuned", asks: "owner" }));
    putWire(sql, wire("asks", { asks: "owner" }));
    writeDevices(sql, "owner", [
      {
        id: "phone",
        endpoint: "https://push.example.com/phone",
        keys: { p256dh: "p", auth: "a" },
        label: null,
        createdAt: 1,
      },
    ]);
  });
  const daemon = await box.daemon(V3_PROTOCOL);
  daemon.socket.send(
    JSON.stringify({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [{ name: "compose.rollback", mode: "call", level: "control" }],
        },
        {
          plugin: "site",
          version: "3.0.0",
          external: false,
          capability: { workload: ["site"] },
          ops: [{ name: "site.rollback", mode: "call", level: "control" }],
        },
        {
          plugin: "localhost",
          version: "3.0.0",
          external: false,
          capability: { workload: ["local-port"] },
          ops: [{ name: "localhost.share", mode: "call", level: "control" }],
        },
        {
          plugin: "acme",
          version: "1.0.0",
          external: true,
          ops: [{ name: "acme.tune", mode: "call", level: "control" }],
        },
      ],
    }),
  );
  daemon.socket.addEventListener("message", (event) => {
    const message = typeof event.data === "string" ? JSON.parse(event.data) : {};
    if (message.type === "op")
      daemon.socket.send(JSON.stringify({ type: "result", id: message.id, ok: true, data: null }));
  });
  await expect
    .poll(async () => JSON.stringify(await (await dev("/api/plugins")).json()))
    .toContain("compose.rollback");
  return { ...box, daemon };
}

const PARTNER = "partner@example.com";
async function ask(name: string, input: object): Promise<Asked> {
  const asked = (await op(name, input, PARTNER)) as { askId?: AskId };
  if (!asked.askId) throw new Error(`${name} did not ask: ${JSON.stringify(asked)}`);
  const view = await (await dev(`/api/asks/${asked.askId}`)).json<Omit<Asked, "askId">>();
  return { ...view, askId: asked.askId };
}
const approve = (askId: AskId) =>
  op("ask.answer", { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" });
const texts = ({ decision }: Asked, kind: string) =>
  decision.lines.filter((line) => line.kind === kind).map(({ text }) => text);

/** Each place that a request reaches: the row, the page, History, and the push. */
async function places(askId: AskId) {
  const page = await (await dev(`/api/asks/${askId}`)).text();
  const history = await (await dev("/api/history?category=all")).text();
  const rows = await inDb((sql) =>
    ["request_parents", "request_rows", "request_prompts"].flatMap((table) => [
      ...sql.exec(`SELECT * FROM ${table}`),
    ]),
  );
  expect(history).toContain(askId);
  expect(JSON.stringify(rows)).toContain(askId);
  // What a lock screen gets.
  return { rows: JSON.stringify(rows), page, history, push: JSON.stringify(requestMessage(askId)) };
}

beforeEach(() => stubAccessCerts());

it("keeps each hidden value of a call out of the request, History and the push", async () => {
  const { daemon } = await seed();
  try {
    const calls: [string, object, RegExp][] = [
      [
        "compose.rollback",
        { cardId: "shop", env: { DB_PASSWORD: SECRET } },
        /^Variables \(values hidden\): DB_PASSWORD$/,
      ],
      [
        "actions.configure",
        {
          cardId: "shop",
          actions: {
            ping: {
              title: "Ping",
              level: "use",
              kind: "http",
              url: "https://api.upstream.dev/ping",
              method: "POST",
              headers: { "X-Api-Key": SECRET },
              body: JSON.stringify({ deep: { token: SECRET } }),
            },
          },
        },
        /^Action ping · Headers \(values hidden\): "?X-Api-Key"?$/,
      ],
      // An outside plugin: nobody here knows what its inputs hold.
      [
        "acme.tune",
        { cardId: "tuned", config: { deep: [{ token: SECRET }] } },
        /\(its value is hidden\): config$/,
      ],
    ];
    for (const [name, input, says] of calls) {
      const asked = await ask(name, input);
      expect(
        asked.effects.filter((text) => says.test(text)),
        `${name}: ${asked.effects.join("\n")}`,
      ).toHaveLength(1);
      for (const [place, text] of Object.entries(await places(asked.askId)))
        expect(text.includes(SECRET), `${name} in ${place}`).toBe(false);
    }
  } finally {
    daemon.socket.close();
  }
});

it("names the release of a rollback that names none, starts that one, and asks again once it would be another", async () => {
  const { daemon } = await seed();
  try {
    await inDb(deployed(RELEASES[0]));
    const rollback = { cardId: "shop", env: { MODE: "quiet" } };
    const first = await ask("compose.rollback", rollback);
    const line = "Starts the release of: 18 Dec 2026, 09:15:00 UTC (20261218091500-bbbbbbb)";
    expect(texts(first, "decides")).toEqual([line, "Variables (values hidden): MODE"]);
    expect(await approve(first.askId)).toMatchObject({ ok: true });
    // Another deploy between the approval and the call: the release before that one is not what the page said.
    await inDb(deployed(RELEASES[1]));
    const second = await ask("compose.rollback", rollback);
    expect(second.askId).not.toBe(first.askId);
    expect(texts(second, "decides")[0]).toContain("10 Dec 2026, 08:00:00 UTC");
    expect(await approve(second.askId)).toMatchObject({ ok: true });
    expect(await op("compose.rollback", rollback, PARTNER)).toMatchObject({ ok: true });
    expect((await daemon.until("op"))?.["input"]).toMatchObject({ releaseTag: RELEASES[2] });
  } finally {
    daemon.socket.close();
  }
});

it("sends a Site on a machine the release that its page named", async () => {
  const { daemon } = await seed();
  try {
    await inDb((sql) => {
      putCard(sql, withCapability(getCard(sql, "shop")!, "workload", { driver: "site", hostnames: [] }));
      RELEASES.forEach((revision, at) =>
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan,activated,routed_at) VALUES (?,'shop','owner',?,'{}','confirmed',?,?,'{}',?)",
          revision,
          revision,
          at === 0 ? 1 : 0,
          JSON.stringify({ placeId: "box" }),
          Date.now(),
        ),
      );
    });
    const asked = await ask("site.rollback", { cardId: "shop" });
    expect(texts(asked, "decides")).toEqual([
      "Starts the release of: 18 Dec 2026, 09:15:00 UTC (20261218091500-bbbbbbb)",
    ]);
    expect(await approve(asked.askId)).toMatchObject({ ok: true });
    await op("site.rollback", { cardId: "shop" }, PARTNER);
    expect((await daemon.until("op"))?.["input"]).toMatchObject({ release: RELEASES[1] });
  } finally {
    daemon.socket.close();
  }
});

it("asks again when everybody can open the app since the approval", async () => {
  const { daemon } = await seed();
  const share = { cardId: "shop", port: 5173, hostname: "shop.example.com" };
  try {
    await inDb((sql) =>
      putCard(sql, withCapability(getCard(sql, "shop")!, "workload", { driver: "local-port" })),
    );
    const first = await ask("localhost.share", share);
    expect(texts(first, "public")).toEqual([]);
    expect(await approve(first.askId)).toMatchObject({ ok: true });
    await inDb((sql) => putWire(sql, wire("open", { who: "everyone", level: "view" })));
    const second = await ask("localhost.share", share);
    expect(second.askId).not.toBe(first.askId);
    expect(texts(second, "public")).toHaveLength(1);
  } finally {
    daemon.socket.close();
  }
});

it("does not run a call on an approval whose page said something else", async () => {
  const { daemon } = await seed();
  const run = { title: "Sync", level: "control", run: ["true"], service: "web", secrets: ["vault-7"] };
  const call = { cardId: "shop", actions: { sync: run } };
  const rename = (name: string) =>
    inDb((sql) => putCard(sql, { ...getCard(sql, "vault-7" as CardId)!, name }));
  try {
    await inDb((sql) => putWire(sql, wire("reads", { targetId: "vault-7" })));
    const first = await ask("actions.configure", call);
    expect(texts(first, "decides").join()).toContain("Payroll keys");
    expect(await approve(first.askId)).toMatchObject({ ok: true });
    // The input is the same, but the approver read another name.
    await rename("Shop keys");
    const second = await ask("actions.configure", call);
    expect(second.askId).not.toBe(first.askId);
    expect(texts(second, "decides").join()).toContain("Shop keys");
    // The call runs on the approval whose page says the same as now.
    expect(await approve(second.askId)).toMatchObject({ ok: true });
    expect(await op("actions.configure", call, PARTNER)).toMatchObject({ ok: true });
  } finally {
    daemon.socket.close();
  }
});

it("shows an approver the id of a card that they may not see, and its name to who may", async () => {
  const { daemon } = await seed();
  const actions = {
    sync: { title: "Sync", level: "control", service: "web", run: ["true"], secrets: ["vault-7"] },
  };
  const of = async () => {
    const asked = await op("actions.configure", { cardId: "shop", actions }, PARTNER);
    return (asked as { askId?: AskId }).askId!;
  };
  try {
    // An Action reads the store as the partner, so nobody is asked before they may read it.
    const early = await op("actions.configure", { cardId: "shop", actions }, PARTNER);
    expect(early).not.toHaveProperty("askId");
    expect(early.error?.message).toContain("injects the values of vault-7");
    const reads = wire("reads", { targetId: "vault-7", ops: ["secrets.read.*"] });
    await inDb((sql) => putWire(sql, reads));
    const forOwner = await of();
    expect(await (await dev(`/api/asks/${forOwner}`)).text()).toContain("Payroll keys");
    // Then the partner sees no card outside of Shop again, and so learns no name from its own request.
    await inDb((sql) => sql.exec("DELETE FROM wires WHERE id='reads'"));
    const page = async (askId: string, email: string) => {
      const headers = { "cf-access-jwt-assertion": await accessToken("admin-aud", { email }) };
      return signed(new Request(`https://kit.example.com/api/asks/${askId}`, { headers }), email);
    };
    const own = await page(forOwner, PARTNER);
    expect(own.status).toBe(200);
    expect(await own.text()).not.toContain("Payroll keys");
    // Now somebody who controls Shop and nothing else answers. They could not give the read of the store.
    const kim = await person("kim-shop@example.com");
    await inDb((sql) => {
      putWire(sql, reads);
      putWire(sql, wire("kims", { who: kim }));
      putWire(sql, wire("asks", { asks: kim }));
    });
    const shown = await (await page(await of(), "kim-shop@example.com")).text();
    expect(shown).toContain("every key of vault-7");
    expect(shown).not.toContain("Payroll keys");
  } finally {
    daemon.socket.close();
  }
});

it("names the card in its text, and leaves the same word of the caller as it is", async () => {
  const { daemon } = await seed();
  try {
    const asked = await ask("card.set_data", { cardId: "shop", name: "shop" });
    expect(asked).toMatchObject({
      text: "change the card Shop: name shop",
    });
  } finally {
    daemon.socket.close();
  }
});

it("names what a deploy keeps when the call does not name it", async () => {
  const { daemon } = await seed();
  const lines = async (name: string, input: object) => {
    const asked = await ask(name, { cardId: "shop", ...input });
    return asked.decision.lines.map(({ text }) => text);
  };
  try {
    await inDb((sql) => {
      const vault = getCard(sql, "vault-7" as CardId)!;
      const proxy = { ...vault, id: "prices-api" as CardId, name: "Prices API" };
      putCard(sql, withCapability(proxy, "proxy", { baseUrl: "https://api.example.org" }));
      const shop = getCard(sql, "shop")!;
      const workload = { ...shop.capabilities.workload!.config, hostAccess: ["devices", "bind:/data/media"] };
      const linked = { ...shop, links: [{ relation: "uses" as const, toCardId: "prices-api", config: {} }] };
      putCard(
        sql,
        withCapability(withCapability(linked, "workload", workload), "actions", {
          sync: { title: "Sync", level: "use", run: ["true"], service: "web" },
        }),
      );
    });
    const files = { count: 1, digest: "a".repeat(64) };
    const bundle = {
      file: "compose.yaml",
      port: null,
      environment: "prod",
      recipeKey: "shop",
      dump: null,
      files,
      envNames: ["TOKEN"],
    };
    const deploy = { key: "k".repeat(43), hostnames: ["shop.example.com"], bundle };
    const kept = await lines("deploy.start", deploy);
    expect(kept).toContain(
      "Its containers keep what they may use of the machine: Direct access to a device of the machine (devices), Mounts a folder of the machine (bind:/data/media)",
    );
    expect(kept).toContain('Keeps calling outside APIs through: "Prices API"');
    expect(kept).toContain("Stays as it is: the Actions sync");
    expect(kept).toContain("Variables: TOKEN");
    const gone = await lines("deploy.start", { ...deploy, hostAccess: [], proxies: [], actions: {} });
    expect(gone.join("\n")).toContain(
      "Its containers may use of the machine: nothing more than usual (before: Direct access to a device",
    );
    expect(gone).toContain('Calls outside APIs through: (none) (before: "Prices API")');
    expect(gone).toContain("Removes the Actions: sync");
    expect(gone.join("\n")).not.toMatch(/keep/i);
  } finally {
    daemon.socket.close();
  }
});

it("says where the command of an Action runs, with the folder that the machine gets", async () => {
  const { daemon } = await seed();
  const run = { title: "Sync", level: "use", run: ["bin/sync"] };
  const where = async (driver: string, action: object, cwd?: string) => {
    await inDb((sql) => {
      const shop = withCapability(getCard(sql, "shop")!, "workload", { driver });
      putCard(sql, withCapability(shop, "actions", { sync: { ...run, ...action } }));
    });
    const input = { cardId: "shop", detach: true, ...(cwd === undefined ? {} : { cwd }) };
    return texts(await ask("action.sync", input), "decides").filter((text) => text.startsWith("Runs"));
  };
  try {
    expect(await where("compose", { service: "web" })).toEqual([
      "Runs in the service web, in its own folder",
    ]);
    expect(await where("compose", { service: "web" }, "/data")).toEqual([
      "Runs in the service web, in the folder /data",
    ]);
    expect(await where("compose", {})).toEqual(["Runs on the machine itself, in the home folder"]);
    expect(await where("compose", { cwd: "/srv" }, "/tmp")).toEqual([
      "Runs on the machine itself, in the folder /srv",
    ]);
    expect(await where("service", {})).toEqual(["Runs on the machine itself, in the folder of the app"]);
  } finally {
    daemon.socket.close();
  }
});

it("writes the same rows for a request, however many lines it has", async () => {
  const { daemon } = await seed();
  const rows = () =>
    inDb((sql) =>
      Object.fromEntries(
        sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\'",
          )
          .toArray()
          .map(({ name }) => [name, sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`).one().n]),
      ),
    );
  try {
    const added = async (work: () => Promise<unknown>) => {
      const before = await rows();
      await work();
      const after = await rows();
      return Object.keys(after).flatMap((name) => {
        const more = after[name]! - (before[name] ?? 0);
        // Whoever reads the page has a login of their own, and the clean-up of the first start can end meanwhile.
        return more === 0 || name.startsWith("auth_") || name === "meta" ? [] : [[name, more]];
      });
    };
    // The first request of an installation writes more.
    await ask("compose.rollback", { cardId: "shop", env: {} });
    const one = await added(() => ask("compose.rollback", { cardId: "shop", env: { MODE: "x" } }));
    const run = (at: number) => ({
      title: `Part ${at}`,
      level: "control",
      service: "web",
      run: ["true", String(at)],
    });
    const actions = Object.fromEntries(Array.from({ length: 10 }, (_, at) => [`part_${at}`, run(at)]));
    const many = await added(async () => {
      const asked = await ask("actions.configure", { cardId: "shop", actions });
      expect(texts(asked, "decides")).toHaveLength(10);
    });
    expect(many).toContainEqual(["request_parents", 1]);
    expect(many).toEqual(one);
  } finally {
    daemon.socket.close();
  }
});

it("says that strangers can fill a Site, once a setting or a Wire opens it without a limit", async () => {
  const { daemon } = await seed();
  try {
    const { cardId } = await site("fills-settings");
    await inDb((sql) => putWire(sql, wire("asks-site", { targetId: cardId, asks: "owner" })));
    const configure = (uploads: object) => op("site.configure", { cardId, active: { uploads } });
    const fills = async (uploads: object) =>
      texts(await ask("site.configure", { cardId, active: { uploads } }), "public").filter((text) =>
        text.includes("can upload"),
      );
    const SAYS =
      "Anyone who signs in can upload files, with no limit on all of them together. Cloudflare charges for storage above 10 GB.";
    const limited = { enabled: true, maxTotalBytes: 5_000_000_000 };
    await configure({ enabled: false });
    expect(await fills({ enabled: true })).toEqual([]);
    await share(cardId, KERNEL_SETS.signedIn.id, "use");
    expect(await fills({ enabled: true })).toEqual([SAYS]);
    expect(await fills({ enabled: true, create: "control" })).toEqual([]);
    expect(await fills(limited)).toEqual([]);
    // The limit goes while the Site is open.
    expect((await configure(limited)).ok).toBe(true);
    expect(await fills({ enabled: true })).toEqual([SAYS]);
    expect((await configure({ enabled: true })).ok).toBe(true);
    expect(await fills({ enabled: true, read: "control" })).toEqual([]);
  } finally {
    daemon.socket.close(1000);
  }
});

it("says what strangers can start and fill once a Site moves to a public Room", async () => {
  const { daemon } = await seed();
  try {
    const { cardId } = await site("starts-move");
    await inDb((sql) => {
      putRoom(sql, { id: "yard", parentRoomId: null, name: "Yard" });
      putWire(sql, wire("yard-all", { targetKind: "room", targetId: "yard", who: "everyone", level: "use" }));
      putWire(sql, wire("yard-asks", { targetKind: "room", targetId: "yard", asks: "owner" }));
      putWire(sql, wire("site-asks", { targetId: cardId, asks: "owner" }));
    });
    await op("site.configure", { cardId, active: { uploads: { enabled: true } } });
    await made(
      "subscriptions.create",
      {
        on: "site.uploaded",
        where: { subject: cardId },
        runOn: "box",
        handler: { kind: "command", run: "sort-files" },
      },
      "subscriptionId",
    );
    const asked = await ask("card.move", { cardId, toRoomId: "yard" });
    expect(texts(asked, "public").map((text) => text.replace(cardId, "id"))).toEqual([
      'Everyone can now use "site (id)"',
      "Anyone on the internet can start sort-files on box, with a file that they upload to site (id).",
      "Anyone on the internet can upload files to site (id), with no limit on all of them together. Cloudflare charges for storage above 10 GB.",
      "Anyone on the internet can write to site (id). One visitor: 30 writes a minute and 200 a day. All visitors together: 2,000 a day.",
    ]);
  } finally {
    daemon.socket.close();
  }
});

it("says which command strangers can start once new settings of a Site let them upload", async () => {
  const { daemon } = await seed();
  try {
    const { cardId } = await site("starts-settings");
    await inDb((sql) => putWire(sql, wire("asks-site", { targetId: cardId, asks: "owner" })));
    const handle = (run: string) =>
      made(
        "subscriptions.create",
        {
          on: "site.uploaded",
          where: { subject: cardId },
          runOn: "box",
          handler: { kind: "command", run },
        },
        "subscriptionId",
      );
    const configure = (active: object) => op("site.configure", { cardId, active });
    const starts = async (active: object) => {
      const asked = await ask("site.configure", { cardId, active });
      return { ...asked, starts: texts(asked, "public").filter((text) => text.includes("can start")) };
    };
    const SAYS = "Anyone who signs in can start sort-files on box, with a file that they upload.";
    const on = { uploads: { enabled: true } };
    const onlyControl = { uploads: { enabled: true, create: "control" } };
    await handle("sort-files");
    await configure(onlyControl);
    const before = await starts(on);
    expect(before.starts).toEqual([]);
    await share(cardId, KERNEL_SETS.signedIn.id, "use");
    // The Wire came in between, so the page says less than an approval would do.
    expect((await approve(before.askId)).error?.message).toMatch(/./);

    for (const active of [{}, { uploads: { enabled: false } }, onlyControl]) {
      expect((await configure(active)).ok).toBe(true);
      expect((await starts(on)).starts, JSON.stringify(active)).toEqual([SAYS]);
      expect((await starts({ ...onlyControl, state: true })).starts).toEqual([]);
    }
    // An approval counts for the handlers that its page named.
    const asked = await starts(on);
    expect((await approve(asked.askId)).ok).toBe(true);
    await handle("another");
    const again = await starts(on);
    expect(again.starts).toEqual([SAYS, SAYS.replace("sort-files", "another")]);
    expect((await approve(again.askId)).ok).toBe(true);
    expect((await op("site.configure", { cardId, active: on }, PARTNER)).ok).toBe(true);
    // They can start both already.
    expect((await starts({ ...on, state: true })).starts).toEqual([]);
  } finally {
    daemon.socket.close(1000);
  }
});
