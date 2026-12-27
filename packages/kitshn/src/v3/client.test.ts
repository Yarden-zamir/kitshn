import { afterEach, describe, expect, it } from "vitest";
import { dataOf } from "./common.ts";
import { CliError } from "../cli-error.ts";
import { askLink, credentials, opClient } from "./client.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Reply } from "./testkit.ts";

const TOKEN = { KITSHN_TOKEN: "id:secret" };
let server: FakeKitshn;
afterEach(() => server.close());

async function clientFor(answer: Reply) {
  server = await fakeKitshn(() => answer);
  return opClient(server.url, credentials(server.url, TOKEN));
}

describe("opClient", () => {
  it("goes on with an answer that comes slowly, and ends a call when nothing comes", async () => {
    const body = JSON.stringify({ ok: true, data: { out: "all of it" } });
    let pieces = 4;
    server = await fakeKitshn(() => run({}));
    const client = opClient(server.url, credentials(server.url, TOKEN), async (_, init) => {
      const size = Math.ceil(body.length / 4);
      let sent = 0;
      const answer = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent === pieces)
            return new Promise((_, reject) =>
              init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error)),
            );
          await new Promise((resolve) => setTimeout(resolve, 120));
          controller.enqueue(new TextEncoder().encode(body.slice(sent * size, ++sent * size)));
          if (sent === 4) controller.close();
        },
      });
      return new Response(answer, { headers: { "content-type": "application/json" } });
    });
    const read = () => client.call("jobs.output", {}, { limitMs: 300 });
    // All of it takes longer than the limit.
    expect(await read()).toEqual({ ok: true, data: { out: "all of it" } });
    pieces = 2;
    await expect(read()).rejects.toThrow();
  }, 3000);

  it("stops waiting for credentials on abort and never sends a late Ask read", async () => {
    server = await fakeKitshn(() => run({}));
    const lookup = Promise.withResolvers<Record<string, string>>();
    const controller = new AbortController();
    const client = opClient(server.url, () => lookup.promise);
    const call = client.call("ask.read", { askId: "pending" }, { signal: controller.signal });
    controller.abort();
    try {
      await expect(call).rejects.toBe(controller.signal.reason);
    } finally {
      lookup.resolve({});
    }
    expect(server.calls).toHaveLength(0);
  }, 1000);

  it.each(["confirmed", "unknown"])("reports a %s receipt with no recoverable result", async (outcome) => {
    server = await fakeKitshn(() => run({ op: "machine.join", outcome, result: null }));
    const paths: string[] = [];
    const client = opClient(server.url, credentials(server.url, TOKEN), async (url, init) => {
      paths.push(url.pathname);
      if (url.pathname === "/op/machine.join") throw new TypeError("disconnected");
      return fetch(url, init);
    });
    await expect(client.call("machine.join", {}, { requestId: "join-once" })).rejects.toThrow(
      outcome === "confirmed"
        ? /machine.join was confirmed.*Do not repeat.*join-once/
        : /No reply for machine.join/,
    );
    expect(paths).toEqual(["/op/machine.join", "/op/command.status"]);
  });

  it("checks a receipt once without sending a second mutation", async () => {
    server = await fakeKitshn(() =>
      run({ op: "room.create", outcome: "confirmed", result: { roomId: "r", changeId: "c" } }),
    );
    const client = opClient(server.url, credentials(server.url, TOKEN), async (url, init) => {
      if (url.pathname === "/op/room.create") throw new TypeError("disconnected");
      return fetch(url, init);
    });
    expect(await client.call("room.create", {}, { requestId: "create-room" })).toEqual({
      ok: true,
      data: { roomId: "r", changeId: "c" },
    });
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.input).toEqual({ requestId: "create-room" });
  });
  it("Run: posts JSON to /op/<name> with the service token and returns the data", async () => {
    const client = await clientFor(run({ changeId: "c1" }));
    const answer = await client.call("card.move", { cardId: "a", toRoomId: "r" });
    expect(answer).toEqual({ ok: true, data: { changeId: "c1" } });
    const [call] = server.calls;
    expect(call?.path).toBe("/op/card.move");
    expect(call?.input).toEqual({ cardId: "a", toRoomId: "r" });
    expect(call?.headers["cf-access-client-id"]).toBe("id");
    expect(call?.headers["cf-access-client-secret"]).toBe("secret");
    // What program calls, and nothing about the computer.
    expect(call?.headers["kitshn-client"]).toMatch(/^cli\/\d+$/);
  });

  it("routes a passkey call through /op/passkey/<name>", async () => {
    const client = await clientFor(run({}));
    await client.call("pause.set", { paused: true }, { passkey: true });
    expect(server.calls[0]?.path).toBe("/op/passkey/pause.set");
  });

  it("Ask: returns the askId, and askLink gives its mobile Approval page", async () => {
    const client = await clientFor(ask("ask-1"));
    expect(await client.call("deploy.start", {})).toEqual({ ok: false, askId: "ask-1" });
    expect(askLink(server.url, "ask-1")).toBe(`${server.url}/ask/ask-1`);
  });

  it("keeps the Ask link and warns when the request cannot recover it", async () => {
    const client = await clientFor({
      status: 202,
      json: { ok: false, askId: "ask-1", requestRecovery: "unavailable" },
    });
    const answer = await client.call("pause.set", { paused: true });
    expect(() => dataOf(client, "pause.set", answer)).toThrow(/ask\/ask-1\nSave the Ask link/);
  });

  it("Refuse: returns the error", async () => {
    const client = await clientFor(refuse("Refused: needs control on card:a."));
    expect(await client.call("card.move", {})).toEqual({
      ok: false,
      error: { code: "refused", message: "Refused: needs control on card:a." },
    });
  });

  it("sends a byte body with its input in the x-kitshn-input header", async () => {
    const client = await clientFor(run({}));
    const input = { cardId: "f", revision: "v1", path: "café/🍲.txt" };
    await client.call("release.upload", input, { body: new Blob(["hello"]) });
    const [call] = server.calls;
    expect(call?.input).toEqual(input);
    expect(call?.body.toString()).toBe("hello");
    expect(call?.headers["content-length"]).toBe("5");
  });

  it("throws on an answer that is not an op result", async () => {
    const client = await clientFor({ json: { hello: 1 } });
    await expect(client.call("card.move", {})).rejects.toBeInstanceOf(CliError);
  });
});

describe("credentials", () => {
  it("takes the GitHub OIDC token for the server's origin and keeps it", async () => {
    server = await fakeKitshn(() => ({ json: { value: "jwt" } }));
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: `${server.url}/token?api-version=2.0`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
    };
    const headers = credentials("https://kit.example.com/x", env);
    expect(await headers()).toEqual({ authorization: "Bearer jwt" });
    await headers();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.query.get("audience")).toBe("https://kit.example.com");
    expect(server.calls[0]?.headers.authorization).toBe("bearer request");
  });

  it.each([
    ["a workflow run", { authorization: "Bearer jwt" }],
    ["an agent that calls through the daemon, which adds the credentials", {}],
  ])("gives %s the request that its deploy waits for", async (_, headers) => {
    server = await fakeKitshn(() => ({
      status: 202,
      json: { ok: false, askId: "request-1", identityRequest: true },
    }));
    const client = opClient(server.url, async () => headers as Record<string, string>);
    expect(await client.call("release.deploy", {})).toEqual({
      ok: false,
      askId: "request-1",
      identityRequest: true,
    });
  });

  it("fails with no credential", () => {
    expect(() => credentials("https://kit.example.com", {})).toThrow(CliError);
  });
});
