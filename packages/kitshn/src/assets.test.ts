import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { workerFiles } from "./assets.ts";

function folder(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-assets-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return { dir, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("the files of a Worker (K-805)", () => {
  it("lists what the folder serves, in one order, without hidden files and links", () => {
    using at = folder({ "z.txt": "z", "a/index.html": "hi", ".git/config": "token", ".env": "KEY=1" });
    symlinkSync("/etc/hosts", join(at.dir, "hosts"));
    expect(workerFiles(at.dir)).toEqual({
      files: [
        { path: "/a/index.html", sha256: expect.stringMatching(/^8f434346/), size: 2 },
        { path: "/z.txt", sha256: expect.stringMatching(/^594e519a/), size: 1 },
      ],
    });
  });

  it("keeps _headers and _redirects of the top folder apart from the files that visitors get", () => {
    using log = vi.spyOn(console, "log").mockImplementation(() => {});
    using at = folder({
      "index.html": "hi",
      _headers: "/*\n  X-A: b\n",
      _redirects: "/a /b 302\n",
      "sub/_headers": "x",
    });
    expect(workerFiles(at.dir)).toMatchObject({
      files: [{ path: "/index.html" }, { path: "/sub/_headers" }],
      headers: "/*\n  X-A: b\n",
      redirects: "/a /b 302\n",
    });
    expect(log).toHaveBeenCalledWith("kitshn: the site sets its own headers with _headers.");
  });

  it("refuses an empty folder", () => {
    using at = folder({ _headers: "" });
    using _log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(() => workerFiles(at.dir)).toThrow("is empty");
  });
});
