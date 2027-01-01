import { vi } from "vitest";
import type { DomainList, StorageCheck } from "@kitshn/edge/reads";

type Result = object | (() => object);
export const domainList = (more: Partial<DomainList> = {}): object => ({
  ok: true,
  data: { domains: [], available: [], problem: null, needs: null, ...more },
});
export const storageCheck = (more: Partial<StorageCheck> = {}): object => ({
  ok: true,
  data: {
    storage: "unbound",
    bucket: "present",
    worker: "readable",
    verifiedAt: null,
    bindingVersion: "v1",
    affected: [],
    needs: null,
    ...more,
  },
});
export const failed = (code: string, message = code, needs?: object) => ({
  ok: false,
  error: { code, message, ...(needs ? { needs } : {}) },
});

/** Answers each operation with what stands in `answers` at that moment, and notes the calls. */
export function fakeOps(answers: Record<string, Result>) {
  const calls: { op: string; passkey: boolean; noAsk: boolean; input: unknown }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = url as string;
    const op = path.slice(path.lastIndexOf("/") + 1);
    calls.push({
      op,
      passkey: path.startsWith("/op/passkey/"),
      noAsk: new Headers(init?.headers).get("x-kitshn-no-ask") === "1",
      input: JSON.parse((init?.body as string | undefined) ?? "null"),
    });
    const answer = answers[op];
    if (answer === undefined) throw new Error("Unexpected " + path);
    const body = (typeof answer === "function" ? answer() : answer) as { ok: boolean };
    return Response.json(body, { status: body.ok ? 200 : 403 });
  });
  /** The changes that went out, without the reads of the page. */
  const sent = () => calls.filter(({ op }) => op !== "domains.list" && op !== "storage.check");
  return { answers, calls, sent };
}
