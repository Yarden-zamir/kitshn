// `kitshn access` of a person, against the real Worker with combined approvals on: what the command prints as the way on
// has to work, and the change has to be there afterwards.
import { expect } from "vitest";
import { access } from "../../kitshn/src/v3/access-cli.ts";
import type { AccessFlags } from "../../kitshn/src/v3/access.ts";
import { opClient, type Fetch } from "../../kitshn/src/v3/client.ts";
import { connectIdentity, identityClient } from "../../kitshn/src/v3/identity.ts";
import { ACCESS_TOKEN_HEADER, type LoginStore, type LoginTokens } from "../../kitshn/src/v3/login.ts";
import { putMember } from "../src/v3/db/store.ts";
import worker from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import { origin, scenario, type Fixture } from "./identity-login.ts";

/** `kitshn login` of a person, and then each command as its own run. Only the reading of the flags is not here. */
async function terminal(f: Fixture, who: string) {
  const token = await accessToken("admin", { email: `${who}@example.com` });
  /** Cloudflare Access takes the token of a command line and hands the Worker what it proved. */
  const fetch: Fetch = (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("cf-access-jwt-assertion", headers.get(ACCESS_TOKEN_HEADER) ?? "");
    headers.delete(ACCESS_TOKEN_HEADER);
    const { method = "GET", body = null } = init;
    return worker.fetch(new Request(url, { method, body: body as string | null, headers }), f.bindings);
  };
  let saved: LoginTokens = { kitshn: token, sessions: null, passkey: null };
  const store: LoginStore = {
    read: async () => saved,
    write: async (_, tokens) => ((saved = tokens), "the test"),
  };
  const identity = await connectIdentity(origin, token, fetch, store);
  saved = { ...saved, identity: identity! };
  return async (args: string, flags: AccessFlags = {}) => {
    const said: string[] = [];
    const say = (text: string) => void said.push(text);
    const io = { env: {}, cwd: "/", out: say, err: say, write: () => {} };
    const login = identityClient(origin, store, fetch, io);
    const mcp = { server: origin, credentials: login.credentials, fetch };
    const client = opClient(origin, login.credentials, fetch);
    const code = await access(client, mcp, io, args.split(" "), flags, null, login).catch((error: Error) => {
      say(error.message);
      return 1;
    });
    return { code, said: said.join("\n") };
  };
}

scenario("a grant, an edit and a revoke go through with the value that their review prints", async (f) => {
  putMember(f.sql, {
    kind: "leaf",
    id: "kim",
    verifier: "person",
    externalId: "kim@example.com",
    body: {},
  });
  const run = await terminal(f, "owner");
  const kim = await f.login("kim");
  const sees = async () => {
    const map = await (await kim.state()).json<{ cards: { id: string }[] }>();
    return map.cards.map(({ id }) => id);
  };
  const wires = () => f.sql.exec<{ id: string }>("SELECT * FROM wires WHERE who='kim'").toArray();
  /** Reads the review, changes nothing yet, and then runs the command that it names. */
  const change = async (args: string, flags: AccessFlags) => {
    const before = wires();
    const review = await run(args, { ...flags, preview: true });
    expect(review.code, review.said).toBe(0);
    expect(wires()).toEqual(before);
    const [, confirm] = /--confirm (\S+)/.exec(review.said)!;
    const done = await run(args, { ...flags, confirm: confirm! });
    expect(done.code, done.said).toBe(0);
    expect(done.said).toContain(args.startsWith("revoke") ? "The share is gone." : "Verified the Wire.");
    // The same command again reads that, and changes nothing.
    const made = wires();
    const again = await run(args, { ...flags, confirm: confirm! });
    expect(again.code, again.said).toBe(0);
    expect(again.said).toContain("Wire change committed.");
    expect(wires()).toEqual(made);
  };
  expect(await sees()).toEqual([]);
  await change("grant app kim", { level: "view", permanent: true });
  expect(await sees()).toEqual(["app"]);
  const [{ id }] = wires() as [{ id: string }];
  await change(`edit ${id}`, { "require-passkey": true });
  expect((await run("app")).said).toMatch(new RegExp(`^${id} .* verify via access-passkey`, "m"));
  await change(`revoke ${id}`, {});
  expect(wires()).toEqual([]);
  expect(await sees()).toEqual([]);
});
