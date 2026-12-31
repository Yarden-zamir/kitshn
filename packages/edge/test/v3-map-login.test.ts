// Every change on the map brings the login of its browser, from the cookie (`personOp` in kernel/do.ts). It lets a request
// ask for an approval and a passkey together. It names nobody else, and it gives no right.
import { describe, expect, vi } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { accessToken } from "./access.ts";
import { type Answer, type Fixture, kimVerifies, origin, scenario } from "./two-approvals.ts";

const RENAME = { roomId: "garden", name: "Yard" };
const both = (f: Fixture) => {
  f.unshare();
  f.grant("garden", "kim", { id: "both", asks: "owner", needsPasskey: true });
  f.changed();
};
/** A browser of `who`. Its cookie comes with each call, and with the passkey page too. */
const browser = async (f: Fixture, who = "kim") => {
  const at = Math.floor(Date.now() / 1000);
  const time = { issuedAt: at, expiresAt: at + 300 };
  const [token, proof] = [
    await accessToken("admin", { email: who + "@example.com" }, time),
    await accessToken("step", { email: who + "@example.com" }, time),
  ];
  const answer = await f.post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }), {
    origin,
    "cf-access-jwt-assertion": token,
  });
  const cookie = answer.headers.get("set-cookie")!.split(";")[0]!;
  const send = (name: string, input: unknown, passkey = false, more: Record<string, string> = {}) =>
    f
      .post(who, (passkey ? "/op/passkey/" : "/op/") + name, JSON.stringify(input), {
        origin,
        "sec-fetch-site": "same-origin",
        cookie,
        "cf-access-jwt-assertion": passkey ? proof : token,
        ...more,
      })
      .then(async (response) => ({ status: response.status, ...(await response.json<Answer>()) }));
  return { send, cookie, token };
};
const logins = (f: Fixture) =>
  f.sql.exec<{ handle: string }>("SELECT handle_hash handle FROM auth_sessions").toArray();

describe("a change on the map, which confirms the passkey on its own page", () => {
  const CHANGES: Record<string, object> = {
    "room.rename": { roomId: "garden", name: "Yard" },
    "card.move": { cardId: "app", toRoomId: "shed" },
    "wire.share": {
      who: [{ memberId: "shop" }],
      targetKind: "card",
      targetId: "app",
      level: "view",
      ops: null,
      asks: null,
      needsPasskey: false,
      endsAt: null,
    },
    "secrets.set": { cardId: "api", key: "TOKEN", value: "x", preview: false },
    "deploy.ensure_card": {
      cardId: "web",
      key: "app",
      driver: "site",
      hostnames: [],
      suggest: { room: "Garden" },
    },
  };
  for (const [name, input] of Object.entries(CHANGES))
    for (const passkey of [false, true])
      scenario(
        `${name}${passkey ? ", straight from the passkey page" : ""}: one request for both`,
        async (f) => {
          both(f);
          if (name === "card.move") f.grant("shed", "kim", { id: "shed", asks: "owner", needsPasskey: true });
          f.changed();
          const { send } = await browser(f);
          const asked = await send(name, input, passkey);
          expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
          await f.approve("owner", asked.askId);
          await kimVerifies(f, asked.askId!);
          await f.settle();
          // A share starts by itself. The page sends each other call again.
          const done = await send(name, input);
          expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
          expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
          expect(f.requests()).toEqual(["consumed"]);
        },
      );
  scenario(
    "where the passkey alone is missing, the page asks for it as before, and nothing opens",
    async (f) => {
      f.unshare();
      f.grant("garden", "kim", { id: "passkey", needsPasskey: true });
      f.changed();
      const { send } = await browser(f);
      const rename = { roomId: "garden", name: "Yard" };
      expect(await send("room.rename", rename)).toMatchObject({ error: { code: "passkey" } });
      expect(f.requests()).toEqual([]);
      expect(await send("room.rename", rename, true)).toMatchObject({ ok: true });
    },
  );
});

describe("a cookie that does not count, so the call has no login", () => {
  /** As a call with no cookie at all: kitshn says what is missing, and no request opens. */
  const plain = async (f: Fixture, answer: Answer & { status: number }) => {
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(answer.error!.message).toMatch(/^Th(is browser|is program) has no login of kitshn/);
    expect(f.requests()).toEqual([]);
  };
  scenario("of another person", async (f) => {
    both(f);
    const { cookie } = await browser(f, "jo");
    const { send } = await browser(f);
    const answer = await send("room.rename", RENAME, false, { cookie });
    await plain(f, answer);
    expect(JSON.stringify(answer)).not.toContain("jo");
  });
  const ENDS: Record<string, (f: Fixture) => unknown> = {
    "that is signed out": (f) => f.sql.exec("UPDATE auth_sessions SET active=0"),
    "that is over": (f) => f.sql.exec("UPDATE auth_sessions SET expires=1"),
    "that kitshn does not know any more": (f) => f.sql.exec("DELETE FROM auth_sessions"),
  };
  for (const [what, end] of Object.entries(ENDS))
    scenario(what, async (f) => {
      both(f);
      const { send } = await browser(f);
      end(f);
      await plain(f, await send("room.rename", RENAME));
    });
  scenario("twice in one call", async (f) => {
    both(f);
    const { send, cookie } = await browser(f);
    await plain(f, await send("room.rename", RENAME, false, { cookie: `${cookie}; ${cookie}` }));
  });
  scenario("without the origin that each browser sends with a change", async (f) => {
    both(f);
    const { cookie } = await browser(f);
    const answer = await f.post("kim", "/op/room.rename", JSON.stringify(RENAME), { cookie });
    await plain(f, { status: answer.status, ...(await answer.json<Answer>()) });
  });
});

describe("it adds a name and no right", () => {
  scenario("a verification for one call opens no other one, within its ten minutes", async (f) => {
    both(f);
    const { send } = await browser(f);
    const { askId } = await send("room.rename", RENAME);
    await f.approve("owner", askId);
    await kimVerifies(f, askId!);
    expect(await send("room.rename", RENAME)).toMatchObject({ ok: true });
    // Another call needs both again.
    const other = { roomId: "garden", name: "Orchard" };
    const next = await send("room.rename", other);
    expect(next).toMatchObject({ ok: false, identityRequest: true });
    await f.approve("owner", next.askId);
    expect(await send("room.rename", other)).toMatchObject({ ok: false, askId: next.askId });
    // And one that needs the passkey alone still asks for it.
    f.grant("shed", "kim", { id: "alone", needsPasskey: true });
    f.changed();
    expect(await send("room.rename", { roomId: "shed", name: "Barn" })).toMatchObject({
      error: { code: "passkey" },
    });
  });
  scenario("a verification of a command line opens nothing for the map", async (f) => {
    f.unshare();
    f.grant("garden", "kim", { id: "alone", needsPasskey: true });
    f.changed();
    const asked = await f.own("kim", "room.rename", RENAME);
    await kimVerifies(f, asked.askId!);
    expect(await f.own("kim", "room.rename", RENAME)).toMatchObject({ ok: true });
    const { send } = await browser(f);
    const other = { roomId: "garden", name: "Orchard" };
    expect(await send("room.rename", other)).toMatchObject({ error: { code: "passkey" } });
  });
  scenario("somebody without a share gets the same answer with and without it", async (f) => {
    f.unshare();
    f.changed();
    const { send } = await browser(f);
    const [with_, without] = [
      await send("room.rename", RENAME),
      await send("room.rename", RENAME, false, { cookie: "" }),
    ];
    expect(with_).toEqual(without);
    expect(with_.ok).toBe(false);
  });
});

scenario("the same request ID stays the same call, with the login too", async (f) => {
  f.unshare();
  f.grant("garden", "kim");
  f.changed();
  const { send } = await browser(f);
  const id = { "x-kitshn-request-id": crypto.randomUUID() };
  const room = { name: "Pond", parentRoomId: "garden" };
  const first = await send("room.create", room, false, id);
  expect(first).toMatchObject({ ok: true });
  expect(await send("room.create", room, false, id)).toEqual(first);
  expect(f.sql.exec("SELECT 1 FROM rooms WHERE name='Pond'").toArray()).toHaveLength(1);
});

describe("only the map itself", () => {
  const FROM: Record<string, Record<string, string>> = {
    "another website": { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    "an app of kitshn on its own address": {
      origin: "https://notes.example.com",
      "sec-fetch-site": "same-site",
    },
    "a page that hides where it is": { origin: "null", "sec-fetch-site": "cross-site" },
    "an address of kitshn with another port": { origin: origin + ":8443", "sec-fetch-site": "same-site" },
  };
  for (const [what, headers] of Object.entries(FROM))
    for (const passkey of [false, true])
      scenario(`${what} changes nothing${passkey ? " with the passkey page" : ""}`, async (f) => {
        // kim could do it alone, so only the place that it comes from stops it.
        f.unshare();
        f.grant("garden", "kim", { id: "alone" });
        f.changed();
        const { send } = await browser(f);
        const answer = await send("room.rename", RENAME, passkey, headers);
        expect(answer).toMatchObject({
          status: 403,
          error: { message: "kitshn takes no write from another site." },
        });
        expect(await send("room.rename", RENAME, passkey)).toMatchObject({ ok: true });
      });
});

scenario("a token and a machine ignore a cookie that comes with them", async (f) => {
  f.unshare();
  putMember(f.sql, { kind: "leaf", id: "studio", verifier: "place", externalId: "box", body: {} } as never);
  for (const who of ["bot", "studio"])
    f.grant("garden", who, { id: "for-" + who, asks: "owner", needsPasskey: true });
  f.changed();
  const { cookie } = await browser(f);
  const sent = (more: Record<string, string>) =>
    f
      .post("bot", "/op/room.rename", JSON.stringify(RENAME), more)
      .then(async (response) => ({ status: response.status, ...(await response.json<Answer>()) }));
  const bare = await sent({});
  expect(bare.ok).toBe(false);
  for (const more of [{ cookie }, { cookie, origin, "sec-fetch-site": "same-origin" }])
    expect((await sent(more)).askId).toBeUndefined();
  expect(f.requests()).toEqual([]);
});

scenario("History and the log say nothing of the login", async (f) => {
  const said: string[] = [];
  for (const level of ["log", "info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...all) => void said.push(all.map(String).join(" ")));
  both(f);
  const { send, cookie } = await browser(f);
  const { askId } = await send("room.rename", RENAME);
  await f.approve("owner", askId);
  await kimVerifies(f, askId!);
  expect(await send("room.rename", RENAME)).toMatchObject({ ok: true });
  const secret = cookie.split("=")[1]!;
  const all = [secret, ...logins(f).map(({ handle }) => handle)];
  const pages = [
    await (await f.page("owner", "../history")).text(),
    await (await f.page("kim", "../history")).text(),
    JSON.stringify(await f.op("owner", "state.read", {})),
    JSON.stringify(f.sql.exec("SELECT * FROM changes").toArray()),
    said.join("\n"),
  ];
  for (const [n, text] of pages.entries())
    for (const part of all) expect(text.includes(part), String(n)).toBe(false);
});

/** The rows and the alarms of a call, with what kitshn does after its answer. */
const costOf = async (f: Fixture, run: () => Promise<Answer>) => {
  const { storage } = (f.site() as unknown as { ctx: { storage: DurableObjectStorage } }).ctx;
  const plain = Object.getOwnPropertyDescriptor(storage, "sql");
  const { sql: value, cost, writes } = trackSql(storage.sql);
  const alarm = vi.spyOn(storage, "setAlarm");
  Object.defineProperty(storage, "sql", { value, configurable: true, enumerable: true });
  try {
    expect(await run()).toMatchObject({ ok: true });
    await f.settle();
    const { rowsRead: read, rowsWritten: written } = cost();
    return { read, written, alarms: alarm.mock.calls.length, writes: writes().join("\n") };
  } finally {
    if (plain) Object.defineProperty(storage, "sql", plain);
    else Reflect.deleteProperty(storage, "sql");
    alarm.mockRestore();
  }
};
scenario("an ordinary change costs a few reads more with the login, however big the map is", async (f) => {
  const { send } = await browser(f, "owner");
  let n = 0;
  const rename = (more: Record<string, string> = {}) =>
    send("room.rename", { roomId: "garden", name: "Yard " + n++ }, false, more);
  const both = async () =>
    [await costOf(f, () => rename({ cookie: "" })), await costOf(f, () => rename())] as const;
  const more = async () => {
    // The first call of an operation in a day writes, and the first one after a change of the map reads all of it.
    // Other work comes once and a little later, so it is over when both write the same.
    let [without, with_] = await both();
    for (let tries = 0; tries < 4; tries++) {
      const before = [without.written, with_.written];
      [without, with_] = await both();
      if (new Set([...before, without.written, with_.written]).size === 1) break;
    }
    expect(
      [with_.written, with_.alarms],
      `Without the login:\n${without.writes}\nWith it:\n${with_.writes}`,
    ).toEqual([without.written, without.alarms]);
    return with_.read - without.read;
  };
  const small = await more();
  for (let i = 0; i < 200; i++) putCard(f.sql, card("more" + i, { roomId: "garden" }));
  f.changed();
  expect([small, await more()]).toEqual([small, small]);
  expect(small).toBeLessThan(25);
});
