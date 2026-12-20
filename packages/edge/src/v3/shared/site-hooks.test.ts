import { describe, expect, it } from "vitest";
import { TURNSTILE_VERIFY_URL, type HookDispatch } from "@kitshn/core/active-site";
import { deliver, verifyTurnstile, type Fetch } from "./site-hooks.ts";

const dispatch: HookDispatch = { url: "https://app.example.com/in", method: "PUT", headers: { "x-a": "1" } };

/** A fetch that answers `response` and records what it got. */
function answering(response: () => Response) {
  const seen: Request[] = [];
  const fetcher: Fetch = async (input, init) => {
    seen.push(new Request(input, init));
    return response();
  };
  return { seen, fetcher };
}

describe("deliver", () => {
  it("distinguishes an exact fit from a clipped reply and preserves complete Unicode characters", async () => {
    const read = (body: BodyInit) =>
      deliver(dispatch, "{}", 0, answering(() => new Response(body)).fetcher, null);
    const full = "x".repeat(2048);
    expect(await read(full)).not.toHaveProperty("truncated");
    expect(await read(full + "y")).toMatchObject({ body: full, truncated: true });
    const prefix = full.slice(1);
    expect(await read(prefix + "🌊")).toMatchObject({ body: prefix, truncated: true });
    const split = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(full));
        controller.enqueue(new Uint8Array([65]));
        controller.close();
      },
    });
    expect(await read(split)).toMatchObject({ body: full, truncated: true });
  });

  it("keeps the acknowledgment if the body breaks after the headers", async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error("lost reply"));
      },
    });
    const result = await deliver(dispatch, "{}", 0, answering(() => new Response(broken)).fetcher, null);
    expect(result).toMatchObject({ ok: true, retryable: false, status: 200, truncated: true });
  });

  it("sends the body with the next hop count, never follows a redirect, and returns the answer", async () => {
    const { seen, fetcher } = answering(() => new Response("thanks", { status: 201 }));
    expect(await deliver(dispatch, '{"a":1}', 1, fetcher, null)).toEqual({
      ok: true,
      retryable: false,
      status: 201,
      error: null,
      body: "thanks",
    });
    const [request] = seen;
    expect(request?.method).toBe("PUT");
    expect(request?.redirect).toBe("manual");
    expect(request?.headers.get("x-kitshn-hop")).toBe("2");
    expect(request?.headers.get("x-a")).toBe("1");
    expect(await request?.text()).toBe('{"a":1}');
  });

  it("retries only network errors, 408, 425, 429 and 5xx; a redirect fails for good", async () => {
    const outcome = async (status: number) =>
      deliver(dispatch, "{}", 0, answering(() => new Response(null, { status })).fetcher, null);
    expect(await outcome(302)).toMatchObject({ ok: false, retryable: false, status: 302 });
    expect(await outcome(404)).toMatchObject({ ok: false, retryable: false, status: 404 });
    for (const status of [408, 425, 429, 500, 503])
      expect(await outcome(status), String(status)).toMatchObject({ ok: false, retryable: true });
    const down: Fetch = async () => {
      throw new Error("connection refused https://secret.example.com");
    };
    expect(await deliver(dispatch, "{}", 0, down, null)).toMatchObject({
      ok: false,
      retryable: true,
      status: null,
      error: "The target could not be reached.",
    });

    // A private card dispatch carrying a hook Access token retries 302/403 while Access applies the policy.
    const cardDispatch: HookDispatch = {
      url: "https://app.example.com/in",
      method: "POST",
      headers: { "cf-access-client-id": "cid", "cf-access-client-secret": "sec" },
    };
    expect(
      await deliver(
        cardDispatch,
        "{}",
        0,
        answering(() => new Response(null, { status: 302 })).fetcher,
        null,
      ),
    ).toMatchObject({ ok: false, retryable: true, status: 302 });
    expect(
      await deliver(
        cardDispatch,
        "{}",
        0,
        answering(() => new Response(null, { status: 403 })).fetcher,
        null,
      ),
    ).toMatchObject({ ok: false, retryable: true, status: 403 });
    expect(await outcome(403)).toMatchObject({ ok: false, retryable: false, status: 403 });
  });

  it("names the kind of the body it sends on a token call only, and an unknown kind as raw (K-414)", async () => {
    const card: HookDispatch = {
      url: "https://app.example.com/in",
      method: "POST",
      headers: { "cf-access-client-id": "cid", "cf-access-client-secret": "sec" },
    };
    const sent = async (target: HookDispatch, kind: "kitshn" | "raw" | null) => {
      const seen: Request[] = [];
      await deliver(
        target,
        "{}",
        0,
        async (input, init) => {
          seen.push(new Request(input, init));
          return new Response("ok");
        },
        kind,
      );
      return seen[0]!.headers.get("x-kitshn-envelope");
    };
    expect(await sent(card, "kitshn")).toBe("kitshn");
    expect(await sent(card, "raw")).toBe("raw");
    expect(await sent(card, null)).toBe("raw");
    expect(await sent(dispatch, "kitshn")).toBeNull();
  });
});

describe("verifyTurnstile", () => {
  it("asks siteverify with the secret and the token, and treats any failure as no", async () => {
    const { seen, fetcher } = answering(() => Response.json({ success: true }));
    expect(await verifyTurnstile("sk", "tok", "203.0.113.9", fetcher)).toBe(true);
    expect(seen[0]?.url).toBe(TURNSTILE_VERIFY_URL);
    const form = await seen[0]!.formData();
    expect([form.get("secret"), form.get("response"), form.get("remoteip")]).toEqual([
      "sk",
      "tok",
      "203.0.113.9",
    ]);
    expect(
      await verifyTurnstile("sk", "tok", null, answering(() => Response.json({ success: false })).fetcher),
    ).toBe(false);
    expect(
      await verifyTurnstile("sk", "tok", null, answering(() => new Response("x", { status: 500 })).fetcher),
    ).toBe(false);
  });
});
