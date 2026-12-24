// A machine that takes every deploy, for the CLI tests that look at what a deploy sends.
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, vi } from "vitest";
import * as remote from "./remote.ts";
import { run } from "./testkit.ts";

/** What `deploy.start` and `release.bundle` answer. */
export const GRANT = run({ kind: "session", jobId: "j", placeId: "box", pass: "p", direct: "d", relay: "r" });

/** The bundles that arrived in the running test: the header, and the files of the archive with their text. */
export function machine() {
  const got: { env: Record<string, string>; secretKeys: string[]; files: Record<string, string> }[] = [];
  beforeEach(() => {
    got.length = 0;
    vi.spyOn(remote, "openSession").mockResolvedValue({} as never);
    vi.spyOn(remote, "runJobSession").mockImplementation(async (_io, _session, stdin) => {
      if (typeof stdin === "boolean") throw new Error("expected a bundle");
      const chunks: Uint8Array[] = [];
      for await (const chunk of stdin) chunks.push(chunk);
      const [header, ...archive] = chunks;
      const input = Buffer.concat(archive);
      const tar = (...args: string[]) => execFileSync("tar", args, { input, encoding: "utf8" });
      const names = tar("-tzf", "-")
        .trim()
        .split("\n")
        .filter((name) => !name.endsWith("/"));
      got.push({
        ...JSON.parse(Buffer.from(header!).toString()),
        files: Object.fromEntries(names.map((name) => [name, tar("-xzOf", "-", name)])),
      });
      return 0;
    });
  });
  afterEach(() => void vi.restoreAllMocks());
  return got;
}
