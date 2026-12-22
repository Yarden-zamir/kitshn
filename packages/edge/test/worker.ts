import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { putMeta } from "../src/v3/db/store.ts";
import { legacyOpInput } from "../src/v3/db/testkit.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, devEnv } from "./access.ts";

/** Calls of the production Worker with its own config. A test file stubs the Access certs itself (`stubAccessCerts`). */

export const v3Env = env as unknown as V3Env;
export const DEV_ENV = devEnv(v3Env);

export type OpBody = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};

/** A call of the localhost dev identity (owner@example.com), which seeds the demo map on its first request. */
export const dev = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`http://localhost${path}`, init), DEV_ENV);

/** An op as the owner (`email` null), or as a person with an Access token. */
export async function op(name: string, input: unknown, email: string | null = null): Promise<OpBody> {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(legacyOpInput(name, input)),
  };
  const response =
    email === null
      ? await dev(`/op/${name}`, init)
      : await worker.fetch(
          new Request(`https://kit.example.com/op/${name}`, {
            ...init,
            headers: {
              ...init.headers,
              "cf-access-jwt-assertion": await accessToken("admin-aud", { email }),
            },
          }),
          v3Env,
        );
  return (await response.json()) as OpBody;
}

/** The id that a create op answers in `field`. */
export async function made(
  name: string,
  input: unknown,
  field: string,
  email: string | null = null,
): Promise<string> {
  const answer = await op(name, input, email);
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  const id = answer.data?.[field];
  if (typeof id !== "string") throw new Error(`${name} returned no ${field}`);
  return id;
}

export const person = (email: string) =>
  made(
    "member.set",
    { memberId: null, name: email.split("@")[0], kind: "leaf", verifier: "person", externalId: email },
    "memberId",
  );

export const wire = (
  cardId: string,
  who: string,
  level: "view" | "use" | "control",
  ops: string[] | null = null,
) =>
  made(
    "wire.set",
    {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who,
      level,
      ops,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    },
    "wireId",
  );

export const kernel = () => v3Env.KITSHN.getByName("kitshn");
export const setPause = (mode: "pause" | "lockdown" | "off") =>
  runInDurableObject(kernel(), (_, state) => putMeta(state.storage.sql, PAUSE_MODE_KEY, mode));

/**
 * Every outbound fetch other than the Access certs goes to `answer`; the returned list records each request. So no
 * call reaches a real network.
 */
export function upstream(answer: (request: Request) => Response | Promise<Response>) {
  const spy = vi.mocked(globalThis.fetch);
  const certs = spy.getMockImplementation()!;
  const seen: Request[] = [];
  spy.mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://team.example.com/")) return certs(input, init);
    const request = new Request(input, init);
    seen.push(request.clone());
    return answer(request);
  });
  return seen;
}

/** A call of `/proxy/<path>` on the admin host, as a person (`email`), a service token (`token`) or no one. */
export async function callProxy(
  path: string,
  who: { email: string } | { token: string } | null,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (who !== null)
    headers.set(
      "cf-access-jwt-assertion",
      await accessToken("admin-aud", "email" in who ? { email: who.email } : { common_name: who.token }),
    );
  return worker.fetch(new Request(`https://kit.example.com/proxy/${path}`, { ...init, headers }), v3Env);
}
