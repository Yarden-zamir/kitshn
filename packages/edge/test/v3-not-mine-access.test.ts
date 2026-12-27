// "This wasn't me" signs a login out. These tests say what that login had started or opened, and what becomes of it.
import { deployOperations } from "@kitshn/core";
import { afterEach, describe, expect, vi } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { accessToken } from "./access.ts";
import { manifestOf } from "./site.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { currentProjection } from "../src/v3/kernel/external-projection.ts";
import { openLooks } from "../src/v3/kernel/looks.ts";
import { noteOutside } from "../src/v3/kernel/openers.ts";
import { revokedJobs } from "../src/v3/kernel/passes.ts";
import { asks, both, FILES, origin, scenario, TWO, type Answer, type Fixture } from "./two-approvals.ts";

afterEach(() => void vi.restoreAllMocks());

const box = (f: Fixture) => putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
const loginOf = (f: Fixture, id: string) =>
  f.sql
    .exec<{ login: string }>(
      "SELECT json_extract(frozen,'$.startedBy.login') AS login FROM request_parents WHERE id=?",
      id,
    )
    .one().login;
/** kim signs in on another device, later than the first login. */
const elsewhere = (f: Fixture) => {
  f.newLogin("kim");
  f.advance(2000);
};
const disown = async (f: Fixture, requestId: string | undefined) =>
  (await f.identity<{ message: string }>("kim", "disown", { requestId })).message;
/** The Jobs whose Session the machine closes now, or when it connects again. */
const closes = (f: Fixture) =>
  currentProjection(f.sql)!.compileOffline(
    (graph) => revokedJobs(f.sql, graph, Date.now(), f.sessionHolds).get("box" as never) ?? [],
  );
/** A terminal of kim on a share that asks nobody. */
async function terminal(f: Fixture) {
  const opened = await f.own("kim", "exec.run", { cardId: "box", argv: ["sh"], key: f.thumbprint });
  expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true, data: { kind: "session" } });
  return opened.data as { pass: string; jobId: string };
}
/** A share that needs approvals on the Garden, and one of kim alone on the Shed with its machine. */
function inShed(f: Fixture) {
  f.share(TWO, { who: "kim" });
  putCard(f.sql, card("box", { roomId: "shed", capabilities: { place: {} } }));
  f.grant("shed", "kim");
}
/** A device of kim that decides itself whether it names its login. */
async function device(f: Fixture) {
  const at = Math.floor(Date.now() / 1000);
  const time = { issuedAt: at, expiresAt: at + 300 };
  const email = "kim@example.com";
  const [token, proof] = [
    await accessToken("admin", { email }, time),
    await accessToken("step", { email }, time),
  ];
  const call = async (path: string, body: unknown, more: Record<string, string> = {}, jwt = token) => {
    const headers = { "cf-access-jwt-assertion": jwt, ...more };
    const response = await f.post("kim", path, JSON.stringify(body), headers);
    return { status: response.status, ...(await response.json<Answer & { handle?: string }>()) };
  };
  const { handle } = await call("/api/identity/capabilities", { version: 1 });
  const browser = { origin, "sec-fetch-site": "same-origin", cookie: `__Host-kitshn-login=${handle}` };
  const login = { "Kitshn-Login": handle!, "Kitshn-Identity": "1" };
  return {
    own: (name: string, input: unknown) => call("/op/" + name, input, login),
    /** Every way to call without the marker of the Inbox. */
    ways: {
      "no login": (name: string, input: unknown) => call("/op/" + name, input),
      "a browser": (name: string, input: unknown) => call("/op/" + name, input, browser),
      "a browser with a passkey": (name: string, input: unknown) =>
        call("/op/passkey/" + name, input, browser, proof),
    },
    again: () => call("/api/identity/capabilities", { version: 1 }),
    disown: async (requestId: string) =>
      (await call("/api/identity/disown", { requestId }, { "Kitshn-Login": handle! })).status,
  };
}

const start = (f: Fixture) =>
  f.own("kim", "deploy.start", {
    cardId: "app",
    key: f.thumbprint,
    hostnames: ["app.example.com"],
    bundle: {
      file: "compose.yaml",
      port: null,
      environment: "production",
      recipeKey: "app",
      dump: null,
      files: { count: 1, digest: "a".repeat(64) },
      envNames: ["TOKEN"],
    },
  });
const deploys: Record<(typeof deployOperations)[number], (f: Fixture) => Promise<Answer>> = {
  "release.deploy": async (f) =>
    f.own("kim", "release.deploy", { cardId: "site", manifest: await manifestOf(FILES, { hostnames: [] }) }),
  "cf-app.deploy": async (f) => f.own("kim", "cf-app.deploy", await f.workerPlan()),
  "deploy.start": start,
  "deploy.ensure_card": (f) =>
    f.own("kim", "deploy.ensure_card", {
      cardId: "web",
      key: "app",
      driver: "site",
      hostnames: [],
      suggest: { room: "Garden" },
    }),
};
for (const [op, deploy] of Object.entries(deploys))
  scenario(`the request of ${op} names the login that sent it, and ends with it`, async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await deploy(f);
    elsewhere(f);
    expect(await f.view("kim", askId!)).toMatchObject({ op, login: { current: false } });
    expect(await disown(f, askId)).toContain("the request is closed");
    expect(f.requests()).toEqual(["cancelled"]);
  });

describe("what a login that somebody signs out had started", () => {
  scenario("a command that waits for its client never starts, also of another request", async (f) => {
    f.share(TWO, { who: "kim" });
    box(f);
    const grants: Answer[] = [];
    const ids: string[] = [];
    for (const argv of [["ls"], ["pwd"]]) {
      const input = { cardId: "box", argv, key: f.thumbprint };
      const { askId } = await f.own("kim", "exec.run", input);
      await both(f, askId);
      grants.push(await f.own("kim", "exec.run", input, { parent: askId! }));
      ids.push(askId!);
    }
    elsewhere(f);
    expect(await f.view("kim", ids[0]!)).toMatchObject({ state: "consumed", ran: "waits" });
    const said = await disown(f, ids[0]);
    expect(said).toContain("What it asked for did not start, and cannot start any more.");
    expect(said).not.toContain("What the request did stays");
    for (const grant of grants) expect(await f.opens(grant.data)).toMatchObject({ ok: false });
    for (const id of ids) expect(await f.view("kim", id)).toMatchObject({ ran: "unused" });
  });

  scenario(
    "a command that runs without a client goes on, and the person reads where to stop it",
    async (f) => {
      const running = new Promise<never>(() => {});
      vi.spyOn(ConnectBridge.prototype, "startJob").mockReturnValue(running);
      f.share(TWO, { who: "kim" });
      box(f);
      const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
      await both(f, askId);
      await expect.poll(async () => (await f.view("kim", askId!))?.ran).toMatch(/^(runs|starts)$/);
      elsewhere(f);
      expect(await disown(f, askId)).toContain(
        "The command still goes on. You can stop it in the Jobs of its card.",
      );
      expect(f.sql.exec("SELECT state FROM jobs WHERE state IN ('queued','running')").toArray()).toHaveLength(
        1,
      );
    },
  );

  scenario("the request that kitshn made anew for the same command ends too", async (f) => {
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    box(f);
    f.share(TWO, { who: "kim" });
    const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
    f.sites.offline = true;
    await both(f, askId);
    await expect.poll(() => f.view("owner", askId!)).toMatchObject({ state: "ready" });
    // Something changed before the start, so kitshn asks again.
    putCard(f.sql, { ...card("box", { roomId: "garden", capabilities: { place: {} } }), name: "Other name" });
    f.sites.offline = false;
    f.advance(60_000);
    await f.settle();
    await expect.poll(() => f.requests().length).toBe(2);
    elsewhere(f);
    await disown(f, askId);
    f.advance(60_000);
    await f.settle();
    expect(f.requests()).toEqual(["cancelled", "cancelled"]);
    expect(sent).not.toHaveBeenCalled();
  });

  for (const order of ["start first", "press first"])
    for (const wait of [0, 5, 20, 60])
      scenario(`a press while kitshn starts the command (${order}, ${wait} ms)`, async (f) => {
        const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
        const sent = vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
        box(f);
        f.share(TWO, { who: "kim" });
        const { askId } = await f.own("kim", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
        f.sites.offline = true;
        await both(f, askId);
        await expect.poll(() => f.view("owner", askId!)).toMatchObject({ state: "ready" });
        elsewhere(f);
        f.advance(60_000);
        await f.view("kim", askId!);
        f.sites.offline = false;
        const press = async () => {
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
          return disown(f, askId);
        };
        const work: (() => Promise<unknown>)[] = [() => f.settle(), press];
        if (order === "press first") work.reverse();
        await Promise.all(work.map((each) => each()));
        f.advance(60_000);
        await f.settle();
        expect(f.requests()).toEqual([sent.mock.calls.length ? "consumed" : "cancelled"]);
      });
});

describe("what a login that somebody signs out had open", () => {
  scenario("a terminal closes, one that waits never opens, and the others stay", async (f) => {
    inShed(f);
    const { askId } = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
    const [open, waits] = [await terminal(f), await terminal(f)];
    expect(await f.opens(open)).toMatchObject({ ok: true });
    f.report(open.jobId, { kind: "start" });
    elsewhere(f);
    const mine = await terminal(f);
    expect(await f.opens(mine)).toMatchObject({ ok: true });
    f.report(mine.jobId, { kind: "start" });
    const minePending = await terminal(f);
    expect(closes(f)).toEqual([]);
    expect(await disown(f, askId)).toContain("kitshn closed what it had open, such as a terminal or a port.");
    expect(closes(f)).toEqual([open.jobId]);
    expect(await f.opens(waits)).toMatchObject({ ok: false });
    expect(f.sql.exec("SELECT state FROM jobs WHERE id=?", waits.jobId).one()).toEqual({ state: "canceled" });
    // A daemon that lost the answer asks once more.
    expect(await f.opens(open)).toMatchObject({ ok: false });
    f.restart();
    expect(closes(f)).toEqual([open.jobId]);
    expect(await f.opens(minePending)).toMatchObject({ ok: true });
  });

  scenario("the hour of a look is over, and one of the person's own stays", async (f) => {
    f.share(TWO, { who: "kim" });
    const look = (cardId = "app") => f.own("kim", "card.look", { cardId, ops: ["jobs.list"] });
    const { askId } = await look();
    await both(f, askId);
    expect(await look()).toMatchObject({ ok: true });
    elsewhere(f);
    const own = await look("site");
    await both(f, own.askId);
    expect(await look("site")).toMatchObject({ ok: true });
    expect(openLooks(f.sql, Date.now())).toHaveLength(2);
    await disown(f, askId);
    expect(openLooks(f.sql, Date.now())).toMatchObject([{ cardId: "site" }]);
    expect(await look()).toMatchObject(asks);
  });

  scenario("the live logs of a Worker end at Cloudflare", async (f) => {
    f.share(TWO, { who: "kim" });
    f.grant("shed", "kim");
    const workload = { driver: "cf-worker", script: "logs", hostnames: [] };
    putCard(f.sql, card("logs", { roomId: "shed", placeId: "place-edge", capabilities: { workload } }));
    const { askId } = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
    const real = f.workers.call;
    const called: string[] = [];
    Object.assign(f.workers, {
      call: async (method: string, path: string, body: unknown) => {
        if (!path.includes("/tails")) return real(method as never, path, body as never);
        called.push(`${method} ${path}`);
        return { id: "tail-1", url: "wss://tail.example.com/1" };
      },
    });
    const logs = await f.own("kim", "cf-app.logs_live", { cardId: "logs" });
    expect(logs, JSON.stringify(logs)).toMatchObject({ ok: true });
    elsewhere(f);
    await disown(f, askId);
    await expect
      .poll(() => called)
      .toEqual([
        "POST /accounts/acct/workers/scripts/logs/tails",
        "DELETE /accounts/acct/workers/scripts/logs/tails/tail-1",
      ]);
  });

  scenario(
    "a port on the person's own share stays open, and the page names it before and after",
    async (f) => {
      f.sites.plugins = [
        {
          plugin: "ports",
          version: "3.0.0",
          external: false,
          capability: { workload: ["port"] },
          ops: [{ name: "ports.open_door", mode: "call", level: "use" }],
        },
      ];
      f.sites.real = true;
      f.restart();
      inShed(f);
      const workload = { driver: "port", hostname: "game.example.com", port: 25565, protocol: "tcp" };
      putCard(f.sql, card("game", { roomId: "shed", placeId: "box", capabilities: { workload } as never }));
      f.restart();
      const { askId } = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
      f.grant("shed", "jo");
      // jo is at home with kim, behind the same address.
      for (const who of ["kim", "jo"]) {
        const opened = await f.own(who, "ports.open_door", { cardId: "game", ip: "203.0.113.7" });
        expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
      }
      elsewhere(f);
      const ports = (await f.view("kim", askId!))!.login!.ports!;
      expect(ports).toMatchObject([{ name: "game", card: "game", ip: "203.0.113.7" }]);
      expect(ports[0]!.until).toBeGreaterThan(Date.now() + 50 * 60_000);
      // Nobody else reads of it.
      expect((await f.view("owner", askId!))!.login).toBeUndefined();
      expect(await disown(f, askId)).toMatch(/game stays open for 203\.0\.113\.7 until .* UTC/);
    },
  );

  scenario(
    "a local port on the person's own share stays, and the page names it until somebody stops it",
    async (f) => {
      const localhost = (name: string) => ({ name, mode: "call", level: "control" });
      f.sites.plugins = [
        {
          plugin: "localhost",
          version: "3.0.0",
          external: false,
          capability: { workload: ["local-port"] },
          ops: [localhost("localhost.stop"), localhost("localhost.share")],
        },
      ];
      f.restart();
      inShed(f);
      const workload = { driver: "local-port", hostname: "dev.example.com" };
      putCard(f.sql, card("dev", { roomId: "shed", placeId: "box", capabilities: { workload } as never }));
      f.restart();
      const { askId } = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
      const at = { cardId: "dev", port: 5173, hostname: "dev.example.com" };
      const shared = await f.own("kim", "localhost.share", at);
      expect(shared, JSON.stringify(shared)).toMatchObject({ ok: true });
      f.reports("localhost", [
        { kind: "tunnel", cardId: "dev", hostname: at.hostname, service: { kind: "port", port: 5173 } },
      ]);
      elsewhere(f);
      const ports = async () => (await f.view("kim", askId!))!.login!.ports;
      expect(await ports()).toEqual([{ name: "dev", card: "dev", until: null }]);
      expect(await f.own("kim", "localhost.stop", { cardId: "dev" })).toMatchObject({ ok: true });
      expect(await ports()).toBeUndefined();
      // The person's own port is not one of that login.
      expect(await f.own("kim", "localhost.share", at)).toMatchObject({ ok: true });
      expect(await ports()).toBeUndefined();
      expect(await disown(f, askId)).not.toContain("stays open");
    },
  );

  scenario(
    "the page says that a login on a Site stays, only where a Site asks the person to sign in",
    async (f) => {
      f.share(TWO, { who: "kim" });
      const { askId } = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
      elsewhere(f);
      const sites = async () => (await f.view("kim", askId!))!.login!.sites;
      expect(await sites()).toBeUndefined();
      const workload = { driver: "site", hostnames: ["wiki.example.com"] };
      putCard(
        f.sql,
        card("wiki", {
          roomId: "shed",
          placeId: "place-edge",
          capabilities: { workload, data: { uploads: { enabled: true } } } as never,
        }),
      );
      f.changed();
      expect(await sites()).toBeUndefined();
      f.grant("shed", "kim");
      f.changed();
      expect(await sites()).toBe(true);
    },
  );

  scenario("a terminal of the person's own closes when that login had joined it", async (f) => {
    inShed(f);
    const other = await device(f);
    const { askId } = await other.own("room.rename", { roomId: "garden", name: "Orchard" });
    elsewhere(f);
    const mine = await terminal(f);
    expect(await f.opens(mine)).toMatchObject({ ok: true });
    f.report(mine.jobId, { kind: "start" });
    const joined = await other.own("jobs.attach", { cardId: "box", jobId: mine.jobId, key: f.thumbprint });
    expect(await f.opens(joined.data)).toMatchObject({ ok: true });
    await disown(f, askId);
    expect(closes(f)).toEqual([mine.jobId]);
  });

  scenario("a terminal of the person's own closes when it runs on a request of that login", async (f) => {
    f.share(TWO, { who: "kim" });
    box(f);
    const input = { cardId: "box", argv: ["sh"], key: f.thumbprint };
    const { askId } = await f.own("kim", "exec.run", input);
    await both(f, askId);
    elsewhere(f);
    const mine = await f.own("kim", "exec.run", input);
    expect(await f.opens(mine.data)).toMatchObject({ ok: true });
    f.report(mine.data.jobId, { kind: "start" });
    await disown(f, askId);
    expect(closes(f)).toEqual([mine.data.jobId]);
  });

  scenario("a deploy that started goes on, because a stop could leave the app half replaced", async (f) => {
    f.share(TWO, { who: "kim" });
    const { askId } = await start(f);
    await both(f, askId);
    const started = await start(f);
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    expect(await f.opens(started.data)).toMatchObject({ ok: true });
    f.report(started.data.jobId, { kind: "start" });
    elsewhere(f);
    expect(await disown(f, askId)).toContain("The deploy that it started still goes on.");
    expect(closes(f)).toEqual([]);
  });
});

scenario("Revoke in Manage access closes the same, and says before what stays open", async (f) => {
  inShed(f);
  const other = await device(f);
  const { askId } = await other.own("card.look", { cardId: "app", ops: ["jobs.list"] });
  await both(f, askId);
  expect(await other.own("card.look", { cardId: "app", ops: ["jobs.list"] })).toMatchObject({ ok: true });
  const input = { cardId: "box", argv: ["sh"], key: f.thumbprint };
  const open = await other.own("exec.run", input);
  expect(await f.opens(open.data)).toMatchObject({ ok: true });
  f.report(open.data.jobId, { kind: "start" });
  const waits = await other.own("exec.run", input);
  const now = Date.now();
  noteOutside(
    f.sql,
    { memberId: "kim" as never, login: { login: loginOf(f, askId!), name: "", since: 0 } },
    { door: { cardId: "app" as never, ip: "203.0.113.7" } },
    now + 60_000,
    now,
  );
  elsewhere(f);
  const mine = await terminal(f);
  expect(await f.opens(mine)).toMatchObject({ ok: true });
  f.report(mine.jobId, { kind: "start" });
  const { sessions } = await f.identity<{ sessions: { id: string }[] }>("kim", "inbox", {});
  const body = { kind: "sessions", target: sessions[0]!.id };
  const question = await f.identity<{ seen: string }>("kim", "revoking", body);
  expect(question).toMatchObject({ shared: false, ports: [{ card: "app", ip: "203.0.113.7" }] });
  const done = { accepted: true, message: expect.stringContaining("kitshn closed what it had open") };
  expect(await f.identity("kim", "revoke", { ...body, seen: question.seen })).toEqual(done);
  expect(closes(f)).toEqual([open.data.jobId]);
  expect(await f.opens(waits.data)).toMatchObject({ ok: false });
  expect(openLooks(f.sql, Date.now())).toEqual([]);
  expect([401, 403]).toContain((await other.ways["a browser"]("exec.run", input)).status);
});

describe("a call that does not name its login as the Inbox does", () => {
  const sh = (f: Fixture) => ({ cardId: "box", argv: ["sh"], key: f.thumbprint });
  for (const way of ["no login", "a browser", "a browser with a passkey"] as const) {
    scenario(`its terminal closes, and its Pass never opens (${way})`, async (f) => {
      inShed(f);
      const other = await device(f);
      const { askId } = await other.own("room.rename", { roomId: "garden", name: "Orchard" });
      const [open, waits] = [
        await other.ways[way]("exec.run", sh(f)),
        await other.ways[way]("exec.run", sh(f)),
      ];
      expect(open, JSON.stringify(open)).toMatchObject({ ok: true });
      expect(await f.opens(open.data)).toMatchObject({ ok: true });
      f.report(open.data.jobId, { kind: "start" });
      elsewhere(f);
      await disown(f, askId);
      expect(closes(f)).toEqual([open.data.jobId]);
      expect(await f.opens(waits.data)).toMatchObject({ ok: false });
      expect([401, 403]).toContain((await other.ways[way]("exec.run", sh(f))).status);
    });
  }
  for (const way of ["no login", "a browser"] as const)
    scenario(`its request names the login (${way})`, async (f) => {
      f.share(TWO, { who: "kim" });
      box(f);
      const other = await device(f);
      const { askId } = await other.ways[way]("exec.run", sh(f));
      elsewhere(f);
      expect(await f.view("kim", askId!)).toMatchObject({ login: { current: false } });
      await disown(f, askId);
      expect(f.requests()).toEqual(["cancelled"]);
    });

  /** The passkey path, which has a sign-in of its own, without a cookie and without a handle. */
  const passkey = async (f: Fixture, who: string, name: string, input: object, more = {}) => {
    const jwt = await accessToken("step", { email: who + "@example.com" });
    const headers = { "cf-access-jwt-assertion": jwt, ...more };
    return (await f.post(who, "/op/passkey/" + name, JSON.stringify(input), headers)).json<Answer>();
  };
  const page = { origin, "sec-fetch-site": "same-origin" };

  scenario("on the passkey path it opens something only as long as the person has no login", async (f) => {
    inShed(f);
    expect(await passkey(f, "kim", "exec.run", sh(f))).toMatchObject({ ok: true });
    await device(f);
    const before = f.sql.exec("SELECT id FROM jobs").toArray().length;
    const opens: Record<string, object> = {
      "exec.run": sh(f),
      "exec.forward": { cardId: "box", port: 80, key: f.thumbprint },
      "card.look": { cardId: "app", ops: ["jobs.list"] },
      "deploy.start": { cardId: "app", key: f.thumbprint, hostnames: [], bundle: {} },
    };
    for (const [name, input] of Object.entries(opens))
      expect(await passkey(f, "kim", name, input), name).toMatchObject({
        error: { code: "refused", message: expect.stringContaining("Update kitshn on this computer") },
      });
    expect(await passkey(f, "kim", "exec.run", sh(f), page)).toMatchObject({
      error: { message: expect.stringContaining("Open the Inbox on the map, then try again.") },
    });
    expect(f.sql.exec("SELECT id FROM jobs").toArray()).toHaveLength(before);
    expect(f.requests()).toEqual([]);
    // Everything else works: a change, a command without a client, and Pause.
    vi.spyOn(ConnectBridge.prototype, "startJob").mockReturnValue(new Promise<never>(() => {}));
    expect(await passkey(f, "kim", "room.rename", { roomId: "shed", name: "Hut" })).toMatchObject({
      ok: true,
    });
    await f.identity("owner", "inbox", {});
    for (const paused of [true, false])
      expect(await passkey(f, "owner", "pause.set", { paused })).toMatchObject({ ok: true });
  });

  scenario(
    "a phone without a login approves a request from before combined approvals with a passkey",
    async (f) => {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
      f.flags.enabled = false;
      const { askId } = await f.op("bot", "room.rename", { roomId: "garden", name: "Orchard" });
      f.flags.enabled = true;
      // The owner has one on another device, such as their command line.
      await f.identity("owner", "inbox", {});
      const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await passkey(f, "owner", "ask.answer", answer, page)).toMatchObject({ ok: true });
    },
  );

  for (const how of ["before its login", "with an unknown cookie", "with two logins"] as const)
    for (const over of [false, true])
      scenario(`its terminal closes (${how}, its sign-in ran out: ${over})`, async (f) => {
        inShed(f);
        const issuedAt = Math.floor(Date.now() / 1000);
        const token = await accessToken(
          "admin",
          { email: "kim@example.com" },
          { issuedAt, expiresAt: issuedAt + 300 },
        );
        const call = async (path: string, body: unknown, more = {}) => {
          const headers = { "cf-access-jwt-assertion": token, ...more };
          return (await f.post("kim", path, JSON.stringify(body), headers)).json<
            Answer & { handle: string }
          >();
        };
        const signIn = async () => (await call("/api/identity/capabilities", { version: 1 })).handle;
        let handle = how === "before its login" ? "" : await signIn();
        if (how === "with two logins") await signIn();
        const cookie = { ...page, cookie: `__Host-kitshn-login=${"x".repeat(43)}` };
        const open = await call("/op/exec.run", sh(f), how === "with an unknown cookie" ? cookie : {});
        expect(await f.opens(open.data)).toMatchObject({ ok: true });
        f.report(open.data.jobId, { kind: "start" });
        handle ||= await signIn();
        const login = { "Kitshn-Login": handle, "Kitshn-Identity": "1" };
        const { askId } = await call("/op/room.rename", { roomId: "garden", name: "Orchard" }, login);
        elsewhere(f);
        if (over) f.advance(6 * 60_000);
        // One of the person's own that names no login, on a sign-in that goes on.
        await f.identity("kim", "inbox", {});
        await disown(f, askId);
        expect(closes(f)).toEqual([open.data.jobId]);
      });

  scenario(
    "a terminal of the person's own that names no login stays while its sign-in goes on",
    async (f) => {
      inShed(f);
      const other = await device(f);
      const { askId } = await other.own("room.rename", { roomId: "garden", name: "Orchard" });
      f.advance(2000);
      const mine = await device(f);
      // A second login on the same sign-in, so the call does not say which one it is.
      await mine.again();
      const open = await mine.ways["no login"]("exec.run", sh(f));
      expect(await f.opens(open.data)).toMatchObject({ ok: true });
      f.report(open.data.jobId, { kind: "start" });
      const bot = await (f.grant("shed", "bot"), f.op("bot", "exec.run", sh(f)));
      expect(await f.opens(bot.data)).toMatchObject({ ok: true });
      expect(await mine.disown(askId!)).toBe(200);
      expect(closes(f)).toEqual([]);
    },
  );
});

describe("a Pass that its machine redeems while somebody signs the login out", () => {
  for (const first of [true, false])
    scenario(first ? "for the first time" : "once more, because the answer got lost", async (f) => {
      inShed(f);
      const { askId } = await f.own("kim", "room.rename", { roomId: "garden", name: "Orchard" });
      const grant = await terminal(f);
      const opens = () => {
        vi.spyOn(crypto, "randomUUID").mockReturnValueOnce("11111111-1111-4111-8111-111111111111");
        return f.opens(grant);
      };
      if (!first) expect(await opens()).toMatchObject({ ok: true });
      elsewhere(f);
      await f.view("kim", askId!);
      const verify = crypto.subtle.verify.bind(crypto.subtle);
      let pressed = false;
      vi.spyOn(crypto.subtle, "verify").mockImplementation(async (...given) => {
        if (!pressed) {
          pressed = true;
          await disown(f, askId);
        }
        return verify(...given);
      });
      expect(await opens()).toMatchObject({ ok: false });
      expect(pressed).toBe(true);
    });
});
