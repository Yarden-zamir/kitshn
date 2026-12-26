// "Revoke" in Manage access: the question before it, what it ends and who may do it.
import { describe, expect } from "vitest";
import { accessToken } from "./access.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { digest } from "../src/v3/identity/session.ts";
import { noteOutside } from "../src/v3/kernel/openers.ts";
import { approval, disown, input, scenario, type Fixture, type Login } from "./identity-login.ts";

type Kind = "sessions" | "devices";
type Entry = { id: string; label: string };
type Question = { logins: string[]; shared: boolean; ports?: { card: string; ip?: string }[]; seen: string };
const box = async (who: Login) =>
  (await who.post("inbox")).json<{ sessions: Entry[]; devices: Entry[]; bound: string | null }>();
const ask = async (who: Login, target: string, kind: Kind = "sessions") =>
  (await who.post("revoking", { kind, target })).json<Question>();
const revoke = async (who: Login, target: string, kind: Kind = "sessions", seen?: string, again?: true) => {
  const reply = await who.post("revoke", { kind, target, seen, again });
  return [reply.status, await reply.json()] as const;
};
const said = (message: string) => [200, { accepted: true, message }];
/** Whether this browser reads the map, or can start a new login by itself. */
const reaches = async (who: Login) => [
  (await who.state(false)).status,
  (await who.post("capabilities", { version: 1 }, {}, false)).status,
];
/** The live logins of a person, the first one first. */
const logins = (f: Fixture, member = "sam") =>
  f.sql
    .exec<{ login: string; id: string }>(
      "SELECT handle_hash AS login,id FROM auth_sessions WHERE member=? AND active=1 ORDER BY rowid",
      member,
    )
    .toArray();
const call = (f: Fixture, ...names: string[]) =>
  logins(f).forEach(({ login }, n) =>
    f.sql.exec("UPDATE auth_sessions SET name=? WHERE handle_hash=?", names[n] ?? "This one", login),
  );
const trust = (f: Fixture, id: string, method: string, ...linked: string[]) => {
  f.sql.exec(
    `INSERT INTO verification_keys(id,member,authority,method,material,counter)
      SELECT ?,member,authority,?,'{}',0 FROM auth_sessions WHERE member='sam' LIMIT 1`,
    id,
    method,
  );
  for (const login of linked) f.sql.exec("UPDATE auth_sessions SET device=? WHERE handle_hash=?", id, login);
};
const port = (f: Fixture, login: string, ip: string) =>
  noteOutside(
    f.sql,
    { memberId: "sam" as never, login: { login, name: "", since: 0 } },
    { door: { cardId: "app" as never, ip } },
    Date.now() + 60_000,
    Date.now(),
  );
/** Two logins of sam at their own sign-ins: another one, and the one that asks. */
const two = async (f: Fixture, needs: unknown[] = [approval]) => {
  await f.grant(needs);
  const other = await f.login("sam", true, 9);
  const sam = await f.login("sam", true, 9, Date.now() - 60_000);
  call(f, "Phone");
  return { other, sam };
};
const history = (f: Fixture) =>
  f.sql
    .exec<{ summary: string; member: string }>(
      "SELECT summary,member FROM changes WHERE summary LIKE 'login.%'",
    )
    .toArray();

describe("the question", () => {
  scenario("says that a browser passkey signs nobody out, and it does not", async (f) => {
    const { other, sam } = await two(f);
    trust(f, "passkey", "browser");
    const question = await ask(sam, "passkey", "devices");
    expect(question).toEqual({ logins: [], shared: false, seen: question.seen });
    expect(await revoke(sam, "passkey", "devices", question.seen)).toEqual(
      said("This device is not trusted any more."),
    );
    for (const each of [other, sam]) expect(await reaches(each)).toEqual([200, 200]);
    expect(history(f)).toEqual([{ summary: "login.untrust_device", member: "sam" }]);
  });

  scenario("names the ports of the own login that stay open when its own device goes", async (f) => {
    const { sam } = await two(f);
    const own = logins(f)[1]!.login;
    trust(f, "mac", "native", own);
    port(f, own, "203.0.113.7");
    expect((await box(sam)).bound).toBe("mac");
    const question = await ask(sam, "mac", "devices");
    expect(question).toMatchObject({
      logins: [],
      shared: false,
      ports: [{ card: "app", ip: "203.0.113.7" }],
    });
    const [status, answer] = await revoke(sam, "mac", "devices", question.seen);
    expect(status).toBe(200);
    expect((answer as { message: string }).message).toMatch(
      /^This device is not trusted any more\. \S+ stays open for 203\.0\.113\.7 until .* You are signed out here too\.$/,
    );
    expect((await sam.post("inbox")).status).toBe(403);
  });

  scenario("names every login that ends along", async (f) => {
    await f.grant([approval]);
    const at = Date.now();
    await f.login("sam", true, 9, at);
    const twin = await f.login("sam", false, 9, at);
    const sam = await f.login("sam", true, 9, at - 60_000);
    call(f, "Browser", "Terminal");
    const browser = (await box(sam)).sessions.find(({ label }) => label === "Browser")!;
    expect(await ask(sam, browser.id)).toMatchObject({ logins: ["Browser", "Terminal"], shared: false });
    expect(await revoke(sam, browser.id)).toEqual(said("Browser and Terminal are signed out."));
    expect((await twin.post("inbox")).status).toBe(403);
    expect(history(f)).toEqual([{ summary: "login.sign_out", member: "sam" }]);
  });

  scenario("says that the own login ends with a shared sign-in, and so does the answer", async (f) => {
    await f.grant([approval]);
    const at = Date.now();
    await f.login("sam", false, 9, at);
    const sam = await f.login("sam", true, 9, at);
    call(f, "Terminal");
    const [entry] = (await box(sam)).sessions;
    expect(await ask(sam, entry!.id)).toMatchObject({ logins: ["Terminal"], shared: true });
    expect(await revoke(sam, entry!.id)).toEqual(
      said("Terminal is signed out. You are signed out here too."),
    );
    expect((await sam.post("inbox")).status).toBe(403);
  });

  scenario("comes again, and nothing ends, if it changed meanwhile", async (f) => {
    const { other, sam } = await two(f);
    const [{ id }] = (await box(sam)).sessions as [Entry];
    const before = await ask(sam, id);
    port(f, logins(f)[0]!.login, "203.0.113.7");
    const [status, answer] = await revoke(sam, id, "sessions", before.seen);
    const now = await ask(sam, id);
    expect([status, answer]).toEqual([200, { accepted: false, question: now }]);
    expect(now).toMatchObject({ ports: [{ ip: "203.0.113.7" }] });
    expect((await other.state(false)).status).toBe(200);
    expect(history(f)).toEqual([]);
    // Only once: whoever opens one thing after the other cannot hold it up.
    port(f, logins(f)[0]!.login, "203.0.113.8");
    expect((await revoke(sam, id, "sessions", now.seen, true))[1]).toMatchObject({ accepted: true });
    expect(await reaches(other)).toEqual([401, 403]);
  });

  scenario("that comes again closes no open map", async (f) => {
    const { sam } = await two(f);
    const map = await sam.listen("/ws");
    let closed = 0;
    map.addEventListener("close", () => void closed++);
    const answer = await revoke(sam, (await box(sam)).sessions[0]!.id, "sessions", "old");
    expect(answer).toEqual([200, expect.objectContaining({ accepted: false })]);
    await new Promise((done) => setTimeout(done, 50));
    expect(closed).toBe(0);
  });

  scenario("comes a second time before the own login ends without a warning", async (f) => {
    const { sam } = await two(f);
    const [{ id }] = (await box(sam)).sessions as [Entry];
    const { seen } = await ask(sam, id);
    // The other one gets the sign-in of this one, as Kitshn Desktop has that of the browser on its computer.
    const [other, own] = logins(f);
    f.sql.exec(
      "UPDATE auth_sessions SET digest=(SELECT digest FROM auth_sessions WHERE id=?) WHERE id=?",
      own!.id,
      other!.id,
    );
    const [, warned] = await revoke(sam, id, "sessions", seen, true);
    expect(warned).toMatchObject({ accepted: false, question: { shared: true } });
    const { question } = warned as { question: Question };
    port(f, other!.login, "203.0.113.7");
    expect((await revoke(sam, id, "sessions", question.seen, true))[1]).toMatchObject({ accepted: true });
  });

  scenario("writes nothing, and the Inbox does not read more with more logins", async (f) => {
    const measured = async (run: () => Promise<unknown>) => {
      const plain = Object.getOwnPropertyDescriptor(f.storage, "sql");
      const { sql: value, cost } = trackSql(f.storage.sql);
      Object.defineProperty(f.storage, "sql", { value, configurable: true, enumerable: true });
      await run();
      if (plain) Object.defineProperty(f.storage, "sql", plain);
      else Reflect.deleteProperty(f.storage, "sql");
      return cost();
    };
    const sam = await f.login("sam", true, 9);
    for (let n = 1; n < 50; n++) await f.login("sam", true, 9, Date.now() - n * 1000);
    const inbox = await measured(() => sam.post("inbox"));
    expect(inbox.rowsRead).toBeLessThan(400);
    expect(inbox.statements).toBeLessThan(200);
    const [{ id }] = (await box(sam)).sessions as [Entry];
    const question = await measured(() => ask(sam, id));
    expect(question.rowsRead).toBeLessThan(1500);
    expect(question.rowsWritten).toBe(0);
  });
});

scenario("the open requests of that login close, without the words that nobody sent them", async (f) => {
  const { other, sam } = await two(f);
  const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
  const [{ id }] = (await box(sam)).sessions as [Entry];
  expect(await revoke(sam, id)).toEqual(said("Phone is signed out. Its open request is closed too."));
  expect((await f.admin.inbox()).map((each) => each.id)).toEqual([]);
  const [view] = await sam.inbox(askId);
  expect(view).toMatchObject({ state: "cancelled" });
  expect(view).not.toHaveProperty("disowned");
});

scenario("a device ends all of its logins with their sign-ins, and no other one", async (f) => {
  await f.grant([approval]);
  const at = Date.now();
  const one = await f.login("sam", true, 9, at);
  const second = await f.login("sam", true, 9, at - 20_000);
  const twin = await f.login("sam", false, 9, at - 20_000);
  const stays = await f.login("sam", true, 9, at - 40_000);
  const sam = await f.login("sam", true, 9, at - 60_000);
  call(f, "One", "Two", "Twin", "Stays");
  const all = logins(f).map(({ login }) => login);
  trust(f, "mac", "native", all[0]!, all[1]!);
  all.forEach((login, n) => port(f, login, "203.0.113." + n));
  const question = await ask(sam, "mac", "devices");
  expect(question.logins).toEqual(["One", "Two", "Twin"]);
  expect(new Set(question.ports!.map(({ ip }) => ip))).toEqual(
    new Set(["203.0.113.0", "203.0.113.1", "203.0.113.2"]),
  );
  await revoke(sam, "mac", "devices", question.seen);
  for (const each of [one, second, twin]) expect(await reaches(each)).toEqual([401, 403]);
  for (const each of [stays, sam]) expect(await reaches(each)).toEqual([200, 200]);
});

describe("who may end what", () => {
  scenario("foreign, unknown, own and repeated IDs end nothing more", async (f) => {
    const { other, sam } = await two(f);
    const jo = await f.login("jo", true, 9);
    trust(f, "mac", "native");
    const [{ id }] = (await box(sam)).sessions as [Entry];
    const own = digest("revoke:" + logins(f)[1]!.id);
    const gone = [409, expect.objectContaining({ error: expect.anything() })];
    // The answer does not say whether it exists, and neither does the question.
    for (const [kind, theirs] of [
      ["sessions", id],
      ["devices", "mac"],
    ] as const) {
      const foreign = await revoke(jo, theirs, kind);
      expect(foreign).toEqual(gone);
      expect(await revoke(jo, "x".repeat(43), kind)).toEqual(foreign);
      expect(await ask(jo, theirs, kind)).toEqual(foreign[1]);
    }
    expect(await revoke(sam, own)).toEqual(gone);
    for (const body of [{ kind: "sessions" }, { kind: "logins", target: id }, { target: id }])
      for (const path of ["revoke", "revoking"]) expect((await sam.post(path, body)).status).toBe(409);
    for (const path of ["revoke", "revoking"]) {
      expect((await sam.post(path, { kind: "sessions", target: id }, {}, false)).status).toBe(403);
      expect((await sam.post("/op/passkey/identity/" + path, { kind: "sessions", target: id })).ok).toBe(
        false,
      );
    }
    for (const who of [other, sam, jo]) expect(await reaches(who)).toEqual([200, 200]);
    const both = await Promise.all([revoke(sam, id), revoke(sam, id)]);
    expect(new Set(both.map(([status]) => status))).toEqual(new Set([200, 409]));
    expect(await reaches(other)).toEqual([401, 403]);
    expect(await reaches(jo)).toEqual([200, 200]);
  });

  scenario("an agent with a token cannot do it", async (f) => {
    const agent = await accessToken("admin", { common_name: "bot-client" });
    const headers = { "cf-access-jwt-assertion": agent };
    const reply = await f.admin.post("revoke", { kind: "sessions", target: "x" }, headers);
    expect([401, 403]).toContain(reply.status);
  });

  scenario("two that revoke each other at once: one of them stays", async (f) => {
    const { other, sam } = await two(f);
    const [ofSam, ofOther] = [(await box(other)).sessions[0]!.id, (await box(sam)).sessions[0]!.id];
    const done = await Promise.all([revoke(other, ofSam), revoke(sam, ofOther)]);
    expect(done.filter(([status]) => status === 200)).toHaveLength(1);
  });

  scenario("a login of another Member that names this device stays", async (f) => {
    const { sam } = await two(f);
    const jo = await f.login("jo", true, 9);
    trust(f, "mac", "native", logins(f, "jo")[0]!.login);
    expect(await ask(sam, "mac", "devices")).toMatchObject({ logins: [] });
    await revoke(sam, "mac", "devices");
    expect((await jo.state(false)).status).toBe(200);
  });
});

describe("a passkey sign-in from before", () => {
  const rename = (who: Login, name: string) =>
    who.legacy("/op/passkey/room.rename", { roomId: "garden", name });
  for (const way of ["Revoke", "This wasn't me"] as const)
    scenario(`does not count for the other browser after ${way}, and for this one it does`, async (f) => {
      const { other, sam } = await two(f, way === "Revoke" ? [] : [approval]);
      const ordinary = way === "Revoke";
      if (ordinary) await revoke(sam, (await box(sam)).sessions[0]!.id);
      else {
        const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
        expect((await disown(sam, askId))[0]).toBe(200);
      }
      const reply = await rename(other, "After");
      expect([reply.status, await reply.json()]).toMatchObject([403, { error: { code: "passkey" } }]);
      expect(f.room()).toBe("Garden");
      // Without its login it says no more about whose it is.
      const nameless = await other.post(
        "/op/passkey/room.rename",
        { roomId: "garden", name: "After" },
        {},
        false,
      );
      expect(nameless.status).toBe(403);
      expect(f.room()).toBe("Garden");
      const mine = await rename(sam, "Mine");
      expect((await mine.clone().text()).includes("signed a login out")).toBe(false);
      if (ordinary) expect(f.room()).toBe("Mine");
    });

  scenario("goes on after a second This wasn't me, if it is from after the first one", async (f) => {
    const { other, sam } = await two(f);
    const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
    const mark = () =>
      f.sql.exec("SELECT expires FROM auth_signouts WHERE digest=?", digest("passkeys:sam")).toArray();
    await disown(sam, askId);
    const first = mark();
    expect(first).toHaveLength(1);
    await new Promise((done) => setTimeout(done, 5));
    await disown(sam, askId);
    expect(mark()).toEqual(first);
  });

  scenario("still pauses kitshn, and turns nothing else off", async (f) => {
    const owner = await f.login("owner", true, 9, Date.now() - 60_000);
    await revoke(owner, (await box(owner)).sessions[0]!.id);
    const send = async (op: string, body: object) =>
      (await owner.post("/op/passkey/" + op, body, {}, false)).status;
    expect(await send("identity.set", { enabled: false })).toBe(403);
    expect(await send("pause.set", { paused: false })).toBe(403);
    expect(await send("pause.set", { paused: true })).toBe(200);
  });

  scenario("counts again while combined approvals are off, which have no logins", async (f) => {
    const owner = await f.login("owner", true, 9, Date.now() - 60_000);
    await revoke(owner, (await box(owner)).sessions[0]!.id);
    const name = async (name: string) =>
      (await owner.post("/op/passkey/room.rename", { roomId: "garden", name }, {}, false)).status;
    expect(await name("On")).toBe(403);
    f.flags.enabled = false;
    expect(await name("Off")).toBe(200);
  });

  scenario("counts for everybody else, and again once it is a new one", async (f) => {
    const { sam } = await two(f, []);
    await revoke(sam, (await box(sam)).sessions[0]!.id);
    const owner = await f.admin.post(
      "/op/passkey/room.rename",
      { roomId: "garden", name: "Theirs" },
      {},
      false,
    );
    expect(owner.status).toBe(200);
    f.sql.exec("UPDATE auth_signouts SET expires=expires-2000 WHERE digest=?", digest("passkeys:sam"));
    const later = await sam.post("/op/passkey/room.rename", { roomId: "garden", name: "Later" }, {}, false);
    expect([later.status, f.room()]).toEqual([200, "Later"]);
  });
});
