// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import type { AskId, CardId, ReleaseProgress, RoomId } from "@kitshn/core/client";
import { prepareSite, resumeSite, selectedPages, sendSite } from "./static-site.ts";
import type { DropOps } from "./types.ts";
import { contentType } from "@kitshn/core/media";
import { markdownPage } from "@kitshn/core/publish";
import { withStartPage } from "./deploy.ts";

const cardId = "lunch" as CardId;
const askId = "ask" as AskId;
const name = "Lunch";
const file = (path: string, text: string) =>
  Object.assign(new File([text], path), { webkitRelativePath: "lunch/" + path });
async function fixture() {
  const files = [file("index.html", "hello"), file("menu.css", "blue")];
  const siteDrop = await prepareSite(
    files.map((data) => ({ path: data.name, data, type: "text/plain" })),
    "folder",
    null,
  );
  const draft = {
    name,
    roomId: "team" as RoomId,
    placeId: null,
    capabilities: { workload: { driver: "site", name, hostname: null } },
    siteDrop,
  };
  const row: ReleaseProgress = {
    requestId: siteDrop.requestId,
    cardId,
    askId,
    revision: "v1",
    state: "staging",
    name,
    source: "folder",
    total: 2,
    routedAt: null,
    manifestDigest: "test",
    draft,
  };
  return { row, files, draft };
}
const success = (data: unknown) => ({ ok: true, data }) as const;

describe("resume the original static Site", () => {
  it("asks anew with the files that it has when a Pause ended the request", async () => {
    const { row, draft, files } = await fixture();
    const asked = { ...row, cardId: null, askId: null, revision: null, state: "create" as const };
    const plugin = vi.fn<DropOps["plugin"]>(async () => success([asked]));
    const kernel = vi.fn<DropOps["kernel"]>(async () => ({ ok: false, askId: "next" }) as never);
    const { pages } = await selectedPages(draft, files);
    const ended = { ...asked, askId: "ended" as never };
    await resumeSite({ kernel, plugin }, ended, pages).catch(() => null);
    expect(kernel.mock.calls.map(([op]) => op)).toEqual(["card.create"]);
    expect(kernel.mock.calls[0]![1]).toMatchObject({ siteDrop: { requestId: row.requestId } });
  });
  it("checks the latest release before a pending Ask and sends only verified missing bytes", async () => {
    const { row, draft, files } = await fixture();
    const kernel = vi.fn<DropOps["kernel"]>();
    let missing = draft.siteDrop.files.slice(1);
    const plugin = vi.fn<DropOps["plugin"]>(async (op, _input, bytes) => {
      if (op === "release.inspect") return success([row]);
      if (op === "release.missing") return success({ files: missing, count: missing.length });
      if (op === "release.upload") {
        expect(await bytes?.text()).toBe("blue");
        missing = [];
        return success({});
      }
      return success({ state: "routing" });
    });
    const original = await selectedPages(draft, [
      ...files,
      file(".env", "private"),
      file("node_modules/private", "skip"),
    ]);
    expect(original.changed).toEqual([]);
    await resumeSite({ kernel, plugin }, { ...row, revision: null, state: "deploy" }, original.pages);
    expect(kernel).not.toHaveBeenCalled();
    expect(plugin.mock.calls.map(([op]) => op)).toEqual([
      "release.inspect",
      "release.missing",
      "release.upload",
      "release.activate",
    ]);
    expect(plugin.mock.calls[2]?.[1]).toEqual({ cardId, revision: "v1", path: "menu.css" });
  });
  it("compares content and relative paths and reproduces the Markdown output", async () => {
    const { draft } = await fixture();
    const selection = await selectedPages(draft, [file("index.html", "changed"), file("style.css", "blue")]);
    expect(selection.changed).toEqual(["index.html", "style.css"]);
    expect(selection.removed).toEqual(["menu.css"]);
    expect(selection.updated.requestId).not.toBe(draft.siteDrop.requestId);
    const siteDrop = await prepareSite(
      [{ path: "index.html", data: new Blob([markdownPage(name, "# Lunch")]), type: "text/html" }],
      "markdown",
      null,
    );
    expect((await selectedPages({ ...draft, siteDrop }, [file("notes.md", "# Lunch")])).changed).toEqual([]);
  });
  it("never repeats creation or activation after the reply was lost", async () => {
    const { row } = await fixture();
    const plugin = vi.fn<DropOps["plugin"]>(async () => success([{ ...row, state: "confirmed" }]));
    const kernel = vi.fn<DropOps["kernel"]>();
    expect((await resumeSite({ kernel, plugin }, row)).notice).toBe("Release confirmed.");
    expect(plugin).toHaveBeenCalledTimes(1);
    expect(kernel).not.toHaveBeenCalled();
  });
  it("continues routing without local files and leaves a repository release in its workflow", async () => {
    const { row } = await fixture();
    const plugin = vi
      .fn<DropOps["plugin"]>()
      .mockResolvedValueOnce(success([{ ...row, state: "routing" }]))
      .mockResolvedValueOnce(success({ state: "confirmed" }))
      .mockResolvedValueOnce(success([{ ...row, state: "routing", source: "workflow" }]));
    const kernel = vi.fn<DropOps["kernel"]>();
    await resumeSite({ kernel, plugin }, row);
    expect(plugin.mock.calls[1]).toEqual(["release.activate", { cardId, revision: "v1" }]);
    await expect(resumeSite({ kernel, plugin }, row)).rejects.toThrow("original workflow");
    expect(plugin).toHaveBeenCalledTimes(3);
  });
  it("stores only the scoped request reference before the first write", async () => {
    const { draft } = await fixture();
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem, removeItem: vi.fn() });
    try {
      const kernel = vi.fn<DropOps["kernel"]>(async () => {
        expect(setItem.mock.calls[0]?.[0]).toBe("kitshn.site.viewer/" + draft.siteDrop.requestId);
        expect(JSON.stringify(setItem.mock.calls)).not.toContain("index.html");
        throw new Error("offline");
      });
      await expect(sendSite({ kernel, plugin: vi.fn(), viewer: "viewer" }, draft)).rejects.toThrow("offline");
      expect(kernel).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("accepts the build directory itself or its parent without including parent sources", async () => {
  const { draft, files } = await fixture();
  const dist = { ...draft, siteDrop: { ...draft.siteDrop, source: "dist" as const } };
  for (const prefix of ["dist/", "lunch/dist/"]) {
    const selected = files.map((f) => Object.assign(f, { webkitRelativePath: prefix + f.name }));
    if (prefix.startsWith("lunch")) selected.push(file("source.ts", "private"));
    const result = await selectedPages(dist, selected);
    expect([result.changed, result.removed]).toEqual([[], []]);
  }
});

it("continues a folder without a start page, whose list of files the drop had added", async () => {
  const { draft, files } = await fixture();
  const folder = [files[1]!, file("menu.pdf", "lunch")].map((each) =>
    Object.assign(each, { webkitRelativePath: "lunch/" + each.name }),
  );
  const pages = withStartPage(
    draft.name,
    folder.map((each) => ({ path: each.name, data: each, type: contentType(each.name, each.type) })),
  );
  const siteDrop = await prepareSite(pages, "folder", null);
  const result = await selectedPages({ ...draft, siteDrop }, folder);
  expect([result.changed, result.removed]).toEqual([[], []]);
  expect(result.pages.has("index.html")).toBe(true);
});
