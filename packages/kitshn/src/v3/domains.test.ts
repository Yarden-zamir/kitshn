// `kitshn domains`, and the commands that ask for a missing domain by themselves, against a fake kitshn.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { withDomains } from "./domains.ts";
import type { Remote } from "./remote.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Reply } from "./testkit.ts";

const NEEDS = {
  what: "The Cloudflare account of this kitshn has no domain for app.garden.example. Buy one.",
  where: "https://dash.cloudflare.com/?to=/:account/domains",
  next: "Wait until it is active. Then make the same call again.",
};
const missing = (hostname: string): Reply => ({
  status: 403,
  json: {
    ok: false,
    error: {
      code: "refused",
      message: `kitshn does not publish at the domain of ${hostname} yet.`,
      needs: {
        what: `kitshn does not publish at the domain of ${hostname} yet.`,
        where: "https://home.example.com/",
        next: "Once the domain is there, make the same call again.",
        call: { op: "domains.add", input: { hostname } },
      },
    },
  },
});
const UNTIL = Date.UTC(2099, 0, 2, 10, 30);
let server: FakeKitshn;
let out: string[];
let err: string[];
/** The domains that kitshn has. */
let has: string[];
let add: () => Reply;

beforeEach(async () => {
  [out, err, has] = [[], [], ["example.com"]];
  add = () => {
    has.push("garden.example");
    return run({ name: "garden.example", state: "added", until: UNTIL });
  };
  server = await fakeKitshn(({ path, input }) => {
    const { hostname } = (input ?? {}) as { hostname?: string };
    switch (path) {
      case "/op/domains.list":
        return run({
          domains: [{ name: "example.com", installed: true, observed: true, dependents: ["a.example.com"] }],
          available: [
            { name: "garden.example", active: true },
            { name: "slow.example", active: false },
          ],
          problem: null,
          needs: null,
        });
      case "/op/domains.check":
        return run({ name: "app.garden.example", state: "blocked", needs: NEEDS });
      case "/op/domains.add":
        return add();
      case "/op/domains.remove":
        return run({ name: "garden.example" });
      case "/op/localhost.share":
        return has.some((name) => hostname!.endsWith("." + name)) ? run({}) : missing(hostname!);
      default:
        return refuse(`unexpected ${path}`);
    }
  });
});
afterEach(() => server.close());

const cli = (...args: string[]) =>
  runCli(args, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: "/",
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
  });
const paths = () => server.calls.map(({ path }) => path);

describe("kitshn domains", () => {
  it("lists what kitshn has and what it could add", async () => {
    expect(await cli("domains")).toBe(EXIT.ok);
    expect(out).toEqual([
      "example.com  used by 1",
      "garden.example  can be added",
      "slow.example  waits for its name servers",
    ]);
  });

  it("says what a person has to do and where, and fails", async () => {
    expect(await cli("domains", "check", "app.garden.example")).toBe(EXIT.failed);
    expect(out).toEqual([NEEDS.what, `Where: ${NEEDS.where}`, `Then: ${NEEDS.next}`]);
    add = () => ({
      status: 404,
      json: { ok: false, error: { code: "not-found", message: NEEDS.what, needs: NEEDS } },
    });
    expect(await cli("domains", "add", "app.garden.example")).toBe(EXIT.failed);
    expect(err.join("\n")).toContain(`Where: ${NEEDS.where}\nThen: ${NEEDS.next}`);
  });

  it("adds a domain by an address in it, says until when it may be used, and removes it", async () => {
    expect(await cli("domains", "add", "App.garden.example")).toBe(EXIT.ok);
    expect(server.calls[0]!.input).toEqual({ hostname: "app.garden.example" });
    expect(out).toEqual([
      "Added garden.example. You may use any address in garden.example until 2099-01-02T10:30Z.",
    ]);
    expect(await cli("domains", "remove", "garden.example")).toBe(EXIT.ok);
    expect(await cli("domains", "drop", "garden.example")).toBe(EXIT.usage);
  });

  it("ends with the link of the request, as every command does", async () => {
    add = () => ask("ask-1");
    expect(await cli("domains", "add", "app.garden.example")).toBe(EXIT.asked);
    expect(err.join("\n")).toContain("ask-1");
  });
});

describe("a command that needs a new domain", () => {
  const share = () => cli("share", "3000", "--card", "app", "--hostname", "app.garden.example");

  it("adds it and sends the same call again", async () => {
    expect(await share()).toBe(EXIT.ok);
    expect(paths()).toEqual(["/op/localhost.share", "/op/domains.add", "/op/localhost.share"]);
    expect(server.calls[2]!.input).toEqual(server.calls[0]!.input);
    expect(out).toEqual(["https://app.garden.example"]);
    expect(err.join("\n")).toContain("added the domain garden.example.");
  });

  it("ends with the link where an owner is asked, and goes on when it runs again after the yes", async () => {
    const yes = add;
    add = () => ask("ask-1");
    expect(await share()).toBe(EXIT.asked);
    expect(err.join("\n")).toContain("ask-1");
    expect(paths()).toEqual(["/op/localhost.share", "/op/domains.add"]);
    add = yes;
    expect(await share()).toBe(EXIT.ok);
  });

  it("asks once, and not again when the domain does not help", async () => {
    add = () => run({ name: "garden.example", state: "already", until: null });
    expect(await share()).toBe(EXIT.failed);
    expect(paths()).toEqual(["/op/localhost.share", "/op/domains.add", "/op/localhost.share"]);
  });
});

describe("a call with several addresses", () => {
  const HOSTS = ["www.first.example", "www.second.example"];
  const send = async (add: (hostname: string, done: Set<string>) => object) => {
    const done = new Set<string>();
    const calls: string[] = [];
    const call = async (name: string, input: { hostname: string }) => {
      calls.push(name === "domains.add" ? input.hostname : name);
      if (name === "domains.add") return add(input.hostname, done);
      const hostname = HOSTS.find((host) => !done.has(host));
      return hostname === undefined
        ? { ok: true, data: {} }
        : (missing(hostname) as unknown as { json: object }).json;
    };
    const { client } = withDomains<Remote>({
      approvalMs: null,
      io: { err: () => {} },
      client: { call },
    } as never);
    const result = await client.call("cf-app.deploy", { hostnames: HOSTS }).catch(() => "stopped");
    return { ok: typeof result === "object" && result.ok, calls };
  };
  const added = (name: string, done: Set<string>) => {
    done.add(name);
    return { ok: true, data: { state: "added", name } };
  };
  const [one, two] = HOSTS as [string, string];

  it("asks for each domain that is missing, one after another", async () => {
    expect(await send(added)).toEqual({
      ok: true,
      calls: ["cf-app.deploy", one, "cf-app.deploy", two, "cf-app.deploy"],
    });
  });
  it("stops where an addition does not help, and where one waits for an approval", async () => {
    const helpless = () => ({ ok: true, data: { state: "already", name: "first.example" } });
    expect(await send(helpless)).toEqual({ ok: false, calls: ["cf-app.deploy", one, "cf-app.deploy"] });
    const waits = (name: string, done: Set<string>) =>
      name === one ? added(name, done) : { ok: false, askId: "ask-1" };
    expect(await send(waits)).toEqual({ ok: false, calls: ["cf-app.deploy", one, "cf-app.deploy", two] });
  });
});
