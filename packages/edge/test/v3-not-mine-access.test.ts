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
import { revokedJobs } from "../src/v3/kernel/passes.ts";
import { asks, both, FILES, origin, scenario, TWO, type Answer, type Fixture } from "./two-approvals.ts";

afterEach(() => void vi.restoreAllMocks());

const box = (f: Fixture) => putCard(f.sql, card("box", { roomId: "garden", capabilities: { place: {} } }));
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
    passkey: (name: string, input: unknown) => call("/op/passkey/" + name, input, {}, proof),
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
      const opened = await f.own("kim", "ports.open_door", { cardId: "game", ip: "203.0.113.7" });
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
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

  scenario("a passkey call has to name it, once the person has a login", async (f) => {
    inShed(f);
    const proof = await accessToken("step", { email: "kim@example.com" });
    const plain = async (who = "kim", name = "exec.run", input: object = sh(f), jwt = proof) => {
      const headers = { "cf-access-jwt-assertion": jwt };
      return (await f.post(who, "/op/passkey/" + name, JSON.stringify(input), headers)).json<Answer>();
    };
    // Without one it works as before.
    expect(await plain()).toMatchObject({ ok: true });
    const other = await device(f);
    expect(await other.passkey("exec.run", sh(f))).toMatchObject({
      status: 403,
      error: {
        code: "refused",
        message: "This call names no login of kitshn. Update kitshn on this computer, then run kitshn login.",
      },
    });
    // Whoever owns kitshn can always stop it.
    await f.identity("owner", "inbox", {});
    const owner = await accessToken("step", { email: "owner@example.com" });
    expect(await plain("owner", "pause.set", { paused: true }, owner)).toMatchObject({ ok: true });
  });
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
