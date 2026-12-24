import { runInDurableObject } from "cloudflare:test";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import { expect } from "vitest";
import { putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import worker from "../src/v3/worker.ts";
import { accessToken } from "./access.ts";
import { dev, kernel, type OpBody, v3Env } from "./worker.ts";

/** Machines that call the production Worker with their own service token, and their daemons on `/connect`. */

const HOST = "kit.example.com";

type Message = { type: string; [key: string]: unknown };

/** An op through `send`, which adds who calls. */
export async function opThrough(
  send: (path: string, init: RequestInit) => Promise<Response>,
  name: string,
  input: unknown,
  headers: Record<string, string> = {},
) {
  const response = await send(`/op/${name}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await response.json()) as OpBody;
}

/** A machine with a key and the Access service token `<id>.access`, as a join leaves it. */
export async function machine(id: string) {
  await dev("/api/state");
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  await runInDurableObject(kernel(), (_, state) => {
    const sql = state.storage.sql;
    putCard(
      sql,
      card(id, {
        capabilities: {
          place: {
            machine: { clientId: `${id}.access`, key: { kind: "public", publicKey: key.x, fingerprint } },
          },
        },
      }),
    );
    putMember(sql, { id, kind: "leaf", verifier: "place", externalId: id, body: { name: id } });
  });
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-access-jwt-assertion", await accessToken("connect-aud", { common_name: `${id}.access` }));
    return worker.fetch(new Request(`https://${HOST}${path}`, { ...init, headers }), v3Env);
  };
  /** A daemon of this machine that speaks `protocol`. */
  const daemon = async (protocol: string, headers: Record<string, string> = {}) => {
    const response = await send("/connect", { headers: { ...headers, upgrade: "websocket" } });
    const socket = response.webSocket!;
    socket.accept();
    const messages: Message[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") messages.push(JSON.parse(event.data) as Message);
    });
    /** The `count`th message of `type`, once it came. */
    const until = async (type: string, count = 1) => {
      const of = () => messages.filter((message) => message.type === type);
      for (let i = 0; i < 300 && of().length < count; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return of()[count - 1];
    };
    const challenge = await until("challenge");
    const signature = await signText(key, connectText(HOST, id, String(challenge?.["challenge"])));
    socket.send(JSON.stringify({ type: "answer", signature, protocol }));
    expect(await until("accepted")).toBeDefined();
    return { socket, messages, until };
  };
  return {
    id,
    send,
    op: (name: string, input: unknown, headers?: Record<string, string>) =>
      opThrough(send, name, input, headers),
    daemon,
  };
}
