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
