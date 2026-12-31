// Every kind of join code against everything that ends one: before it is made, after it, and while a computer uses it.
import { newMachineKey } from "@kitshn/core/machine";
import { describe, expect } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { getPluginKv, putMeta, putPluginKv } from "../src/v3/db/store.ts";
import { JOIN_KIND } from "../src/v3/kernel/join.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Fixture, HOUR, approval, both, machineOf, scenario } from "./two-approvals.ts";

const cloudflare = (f: Fixture, during?: () => unknown) => {
  let made = 0;
  let done = false;
  f.sites.cloudflare = (async (method: string, path: string) => {
    const id = "cf-" + ++made;
    if (path.endsWith("/token")) {
      if (!done) await during?.();
      done = true;
      return "tunnel-token";
    }
    return method === "GET" ? [] : { id, client_id: id + ".access", client_secret: "THE-SECRET" };
  }) as never;
};
const trade = async (f: Fixture, code: string) => {
  const { x: publicKey } = await newMachineKey();
  const body = JSON.stringify({ code, publicKey });
  const response = await f
    .site()
    .publicJoin(new Request("https://home.example.com/join/exchange", { method: "POST", body }));
  return { status: response.status, text: await response.text() };
};
const clientOf = (f: Fixture) =>
  (loadGraph(f.sql).cards.get("box")!.capabilities.place!.config["machine"] as { clientId: string }).clientId;
const AGAIN = { placeId: "box" };
const joins = (f: Fixture, input: object = AGAIN) => f.op("bot", "machine.join", input);
const yes = (f: Fixture, askId: string | undefined, more: object = {}) =>
  f.op("jo", "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...more,
  });

type Kind = "one, off" | "one, on" | "several" | "none";
const give = (f: Fixture, kind: Kind) =>
  kind === "several"
    ? void f.share([approval("jo"), approval("owner")])
    : f.grant("garden", "bot", kind === "none" ? {} : { asks: "jo" });
const setUp = (f: Fixture, kind: Kind) => {
  machineOf(f);
  cloudflare(f);
  if (kind !== "several") f.unshare();
  if (kind === "one, off") {
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
  }
  give(f, kind);
  f.changed();
};
const approve = async (f: Fixture, kind: Kind, askId: string | undefined) => {
  if (kind === "several") await both(f, askId);
  else expect(await yes(f, askId)).toMatchObject({ ok: true });
};
const take = (f: Fixture, kind: Kind) =>
  kind === "several" ? f.unshare() : f.sql.exec("DELETE FROM wires WHERE id='garden-bot'").toArray();

const EVENTS: Record<string, (f: Fixture, kind: Kind, askId: string | undefined) => unknown> = {
  "Pause and Resume": async (f) => {
    expect((await f.op("owner", "pause.set", { paused: true })).ok).toBe(true);
    expect((await f.op("owner", "pause.set", { paused: false })).ok).toBe(true);
  },
  "another approver": (f, kind) =>
    kind === "several"
      ? f.share([approval("owner")])
      : kind === "none"
        ? undefined
        : f.grant("garden", "bot", { asks: "owner" }),
  "the approver loses control": (f) => void f.sql.exec("DELETE FROM wires WHERE id='jo'").toArray(),
  "the share goes and comes back": async (f, kind) => {
    take(f, kind);
    f.changed();
    give(f, kind);
  },
  "taken back": async (f, _kind, askId) => (askId ? await f.op("bot", "ask.cancel", { askId }) : undefined),
  "asked again": async (f) => {
    f.advance(1000);
    await joins(f);
  },
};

describe("codes", () => {
  for (const kind of ["one, off", "one, on", "several", "none"] as const)
    for (const [why, event] of Object.entries(EVENTS))
      scenario(`${kind}: ${why}`, async (f) => {
        setUp(f, kind);
        const asked = await joins(f);
        if (kind !== "none") await approve(f, kind, asked.askId);
        const got = kind === "none" ? asked : await joins(f);
        expect(got.ok, JSON.stringify(got)).toBe(true);
        const token = got.data.token as string;
        const old = clientOf(f);
        await event(f, kind, asked.askId);
        f.changed();
        const after = await trade(f, token);
        // The code of somebody who needs nobody rests only on their own share.
        const goesOn = kind === "none" && why !== "asked again";
        expect(after.status, after.text).toBe(goesOn ? 200 : 404);
        expect(clientOf(f) === old).toBe(!goesOn);
      });

  for (const kind of ["one, off", "one, on", "several"] as const)
    for (const [why, event] of Object.entries(EVENTS)) {
      scenario(`${kind}: ${why}, while Cloudflare answers`, async (f) => {
        setUp(f, kind);
        const { askId } = await joins(f);
        await approve(f, kind, askId);
        const { token } = (await joins(f)).data as { token: string };
        const old = clientOf(f);
        // With no push of the change, so only the check in the transaction can see it.
        cloudflare(f, () => event(f, kind, askId));
        const during = await trade(f, token);
        expect(during.status).toBe(403);
        expect(clientOf(f)).toBe(old);
        expect((await trade(f, token)).status).toBe(404);
      });
      if (why !== "asked again")
        scenario(`${kind}: ${why}, before the code`, async (f) => {
          setUp(f, kind);
          const { askId } = await joins(f);
          await approve(f, kind, askId);
          await event(f, kind, askId);
          f.changed();
          const next = await joins(f);
          // As for every other call: an approval that nobody used yet waits only through this one.
          expect(next.ok).toBe(why === "the share goes and comes back");
        });
    }

  for (const approved of [true, false])
    scenario(`a code from before the update, approved: ${approved}`, async (f) => {
      setUp(f, "one, off");
      const { token } = await (async () => {
        const { askId } = await joins(f);
        await approve(f, "one, off", askId);
        return (await joins(f)).data as { token: string };
      })();
      const [row] = f.sql
        .exec<{ k: string }>("SELECT scope_key AS k FROM plugin_kv WHERE plugin_kind=?", JOIN_KIND)
        .toArray();
      const record = JSON.parse(new TextDecoder().decode(getPluginKv(f.sql, JOIN_KIND, row!.k)!)) as Record<
        string,
        unknown
      >;
      for (const key of ["request", "login", "signIn"]) delete record[key];
      record["approved"] = approved;
      putPluginKv(
        f.sql,
        JOIN_KIND,
        row!.k,
        new TextEncoder().encode(JSON.stringify(record)).buffer as ArrayBuffer,
      );
      f.changed();
      // A new request does not see it.
      f.advance(1000);
      await joins(f);
      const { status } = await trade(f, token);
      expect(status).toBe(approved ? 200 : 403);
    });

  for (const kind of ["one, off", "one, on"] as const)
    scenario(`${kind}: a cut off on one approval, and the owner gets the machine back`, async (f) => {
      setUp(f, kind);
      const input = { placeId: "box", cutOff: true };
      const { askId } = await joins(f, input);
      await approve(f, kind, askId);
      const got = await joins(f, input);
      await f.op("owner", "pause.set", { paused: true });
      await f.op("owner", "pause.set", { paused: false });
      expect((await trade(f, got.data.token)).status).toBe(404);
      const own = await f.op("owner", "machine.join", AGAIN);
      expect((await trade(f, own.data.token)).status).toBe(200);
    });

  scenario("Sign out everywhere: who can", async (f) => {
    setUp(f, "one, off");
    for (const who of ["bot", "jo", "kim"]) {
      const response = await f.post(who, "/api/sessions/sign-out-all", "{}");
      expect(response.status).toBe(403);
    }
    // An agent whose share of everything asks somebody.
    f.grant("kitshn", "bot", { asks: "owner" });
    f.changed();
    expect((await f.post("bot", "/api/sessions/sign-out-all", "{}")).status).toBe(403);
    // One that may do only this.
    f.grant("kitshn", "bot", { ops: ["session.sign_out_all"] });
    f.changed();
    const { token } = (await f.op("owner", "machine.join", AGAIN)).data as { token: string };
    expect((await f.post("bot", "/api/sessions/sign-out-all", "{}")).status).toBe(200);
    expect((await trade(f, token)).status).toBe(404);
  });
  scenario("Sign out everywhere while Cloudflare answers", async (f) => {
    setUp(f, "one, off");
    const { token } = (await f.op("owner", "machine.join", AGAIN)).data as { token: string };
    const old = clientOf(f);
    cloudflare(f, () => f.post("owner", "/api/sessions/sign-out-all", "{}"));
    const late = await trade(f, token);
    expect(late.status).toBe(403);
    expect(clientOf(f)).toBe(old);
  });

  scenario("an error cannot keep an ended code for longer than its hour, and lets nobody in", async (f) => {
    setUp(f, "several");
    const { askId } = await joins(f);
    await both(f, askId);
    const { token } = (await joins(f)).data as { token: string };
    const old = clientOf(f);
    const kernel = f.site() as unknown as { deployRequests(any?: "any"): object | null };
    const real = kernel.deployRequests.bind(kernel);
    kernel.deployRequests = (any) => {
      const holds = () => {
        throw new Error("not now");
      };
      return { ...real(any), holds };
    };
    f.unshare();
    f.changed();
    const seen = [];
    for (let at = 0; at < 5; at += 1) seen.push((await trade(f, token)).status);
    // The sweep prepares, and looks once more.
    await new Promise((resolve) => setTimeout(resolve, 50));
    f.changed();
    seen.push((await trade(f, token)).status);
    kernel.deployRequests = real;
    seen.push((await trade(f, token)).status);
    expect(seen).not.toContain(200);
    expect(clientOf(f)).toBe(old);
    f.advance(HOUR);
    expect([404, 410]).toContain((await trade(f, token)).status);
  });
});

describe("one approver, as several", () => {
  for (const kind of ["one, off", "one, on"] as const)
    scenario(`${kind}: an approval that somebody takes back before the code gives none`, async (f) => {
      setUp(f, kind);
      const { askId } = await joins(f);
      await approve(f, kind, askId);
      const back = await f.op("bot", "ask.cancel", { askId });
      const next = await joins(f);
      expect([back.ok, next.ok]).toEqual([true, false]);
    });
  for (const kind of ["one, off", "one, on"] as const)
    scenario(`${kind}: an approval for a new machine gives one code, which ends with a Pause`, async (f) => {
      setUp(f, kind);
      const input = { name: "x", roomId: "garden" };
      const { askId } = await joins(f, input);
      if (!(await yes(f, askId, { duration: "1h", targetScope: "room" })).ok) await yes(f, askId);
      const { token } = (await joins(f, input)).data as { token: string };
      const second = await joins(f, input);
      await f.op("owner", "pause.set", { paused: true });
      await f.op("owner", "pause.set", { paused: false });
      expect([second.ok, (await trade(f, token)).status]).toEqual([false, 404]);
    });
  for (const kind of ["one, off", "one, on"] as const)
    scenario(
      `${kind}: an approval from before a Pause cuts nothing off, and whoever needs nobody still does`,
      async (f) => {
        setUp(f, kind);
        const input = { placeId: "box", cutOff: true };
        const { askId } = await joins(f, input);
        await approve(f, kind, askId);
        await f.op("owner", "pause.set", { paused: true });
        const old = clientOf(f);
        expect(await joins(f, input)).toMatchObject({ ok: false, error: { code: "paused" } });
        expect([old, clientOf(f)]).toEqual([expect.any(String), old]);
        // Whoever needs nobody gets a code, and it waits.
        const own = await f.op("owner", "machine.join", input);
        expect(clientOf(f)).toBeUndefined();
        expect((await trade(f, own.data.token)).status).toBe(423);
        await f.op("owner", "pause.set", { paused: false });
        expect((await trade(f, own.data.token)).status).toBe(200);
      },
    );
});
