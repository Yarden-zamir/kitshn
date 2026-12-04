import type { CardId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { previewCardId } from "./deploy.ts";
import { DEPLOY_OP_PREFIX, isKernelPath, routeKernel } from "./router.ts";

describe("previewCardId", () => {
  it("replaces a -prod suffix or appends -pr-<n>", () => {
    expect(previewCardId("app-tick3d-1404333575-prod" as CardId, 42)).toBe("app-tick3d-1404333575-pr-42");
    expect(previewCardId("web" as CardId, 7)).toBe("web-pr-7");
  });

  it("refuses preview ids longer than 63 characters", () => {
    const longId = ("a".repeat(60) + "-x") as CardId;
    expect(() => previewCardId(longId, 12345)).toThrow("exceeds 63 characters");
  });
});

describe("/deploy/op routing", () => {
  it("recognizes /deploy/op/* as a kernel path and forwards oidcPr", async () => {
    expect(isKernelPath(`${DEPLOY_OP_PREFIX}compose.deploy`)).toBe(true);
    let capturedHeader: string | null = null;
    const response = await routeKernel(
      new Request("https://kit.example.com/deploy/op/deploy.preview_ensure", { method: "POST" }),
      {
        async fetch(request) {
          capturedHeader = request.headers.get("x-kitshn-v3-caller");
          return Response.json({ ok: true });
        },
      },
      async () => ({
        verifier: "repo",
        externalId: "yarden-zamir/tick3d",
        passkeyApp: false,
        preview: true,
        oidcPr: 42,
      }),
    );
    expect(response?.status).toBe(200);
    expect(JSON.parse(capturedHeader!)).toEqual({
      verifier: "repo",
      externalId: "yarden-zamir/tick3d",
      passkey: false,
      preview: true,
      oidcPr: 42,
    });
  });

  it("refuses /deploy/op/passkey/*", async () => {
    const response = await routeKernel(
      new Request("https://kit.example.com/deploy/op/passkey/card.delete", { method: "POST" }),
      {
        async fetch() {
          throw new Error("should not forward");
        },
      },
      async () => ({
        verifier: "repo",
        externalId: "yarden-zamir/tick3d",
        passkeyApp: false,
        preview: false,
      }),
    );
    expect(response?.status).toBe(403);
  });
});

describe("/op/passkey/start handshake", () => {
  const noForward = {
    async fetch() {
      throw new Error("should not forward /op/passkey/start to DO");
    },
  };

  it("refuses callers without a passkey Access app session", async () => {
    const response = await routeKernel(
      new Request("https://kit.example.com/op/passkey/start?popup=1", { method: "GET" }),
      noForward,
      async () => ({
        verifier: "person",
        externalId: "ana@example.com",
        passkeyApp: false,
        preview: false,
      }),
    );
    expect(response?.status).toBe(403);
  });

  it("returns popup HTML posting kitshn:passkey-ready when passkeyApp is verified", async () => {
    const response = await routeKernel(
      new Request("https://kit.example.com/op/passkey/start?popup=1", { method: "GET" }),
      noForward,
      async () => ({
        verifier: "person",
        externalId: "ana@example.com",
        passkeyApp: true,
        preview: false,
      }),
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/html");
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("x-frame-options")).toBe("DENY");
    expect(await response?.text()).toContain("kitshn:passkey-ready");
  });

  it("redirects strictly to origin root for non-popup GET (ignoring next) and rejects non-GET methods", async () => {
    const okVerify = async () => ({
      verifier: "person" as const,
      externalId: "ana@example.com",
      passkeyApp: true,
      preview: false,
    });
    const safe = await routeKernel(
      new Request("https://kit.example.com/op/passkey/start", { method: "GET" }),
      noForward,
      okVerify,
    );
    expect(safe?.status).toBe(302);
    expect(safe?.headers.get("location")).toBe("https://kit.example.com/");

    const tabRedirect = await routeKernel(
      new Request("https://kit.example.com/op/passkey/start?next=%2F%09%2Fevil.com", { method: "GET" }),
      noForward,
      okVerify,
    );
    expect(tabRedirect?.status).toBe(302);
    expect(tabRedirect?.headers.get("location")).toBe("https://kit.example.com/");

    const post = await routeKernel(
      new Request("https://kit.example.com/op/passkey/start", { method: "POST" }),
      noForward,
      okVerify,
    );
    expect(post?.status).toBe(405);
  });
});
