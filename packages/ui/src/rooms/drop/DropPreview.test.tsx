import type { RoomId } from "@kitshn/core/client";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DropPreview, previewDocument } from "./DropPreview.tsx";
import { matchDropPayload } from "./matchers.ts";
import { droppedFile, payloadOf } from "./normalize.ts";

it("keeps passive markup with no navigation, embeds, handlers or scripts", () => {
  const html = previewDocument(`<!doctype html><html><head><style>h1{color:red}</style>
    <meta http-equiv="refresh" content="0;url=/next"><base href="/"><link rel="preload" href="/x">
    <script>bad()</script></head><body><h1 onclick="bad()">Local</h1><a href="/next">Read</a>
    <img src="/x"><iframe srcdoc="bad"></iframe><svg><script>bad()</script></svg></body></html>`);
  expect(html).toContain("<h1>Local</h1>");
  expect(html).toContain("h1{color:red}");
  expect(html).toContain("default-src 'none'");
  expect(html).not.toMatch(/bad|refresh|href|src=|<svg|<iframe|<script|<link|onclick/);
  expect(previewDocument("<script>only()</script>")).toBeNull();
});

it.each([
  [null, ["page.html"], "page.html"],
  ["blog", ["dist/index.html"], "dist/index.html"],
  ["blog", ["dist/index.html", "index.html"], "index.html"],
  [null, ["page.md"], "page.md"],
] as const)("previews the actual front page for %s %j", async (folderName, paths, expected) => {
  const files = paths.map((path) => ({ path, file: new File([path], path) }));
  const choices = await matchDropPayload(payloadOf({ folderName, files }), {
    roomId: "team" as RoomId,
    machines: [],
    zones: [],
    edgePlugins: null,
  });
  const preview = choices[0]!.preview!;
  expect(preview.source.path).toBe(expected);
  render(<DropPreview preview={preview} />);
  const frame = await screen.findByLabelText("Local site preview");
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.getAttribute("srcdoc")).toContain(expected);
  expect(frame.tabIndex).toBe(-1);
});

it("skips oversized reads and recovers from read failures", async () => {
  const readTextHead = vi.fn().mockRejectedValue(new Error("read failed"));
  const source = { ...droppedFile("page.html", new File(["x".repeat(150000)], "page.html")), readTextHead };
  const { rerender } = render(<DropPreview preview={{ source }} />);
  await screen.findByText(/Local preview unavailable/);
  expect(readTextHead).not.toHaveBeenCalled();
  rerender(<DropPreview preview={{ source: { ...source, file: new File(["x"], "page.html") } }} />);
  await screen.findByText(/Local preview unavailable/);
  expect(readTextHead).toHaveBeenCalledTimes(1);
  expect(document.querySelector("iframe, .site-page")).toBeNull();
});

it("keeps a local preview when storage is off and refuses both upload choices", async () => {
  const file = new File(["hello"], "index.html");
  const choices = await matchDropPayload(
    payloadOf({ folderName: "blog", files: [{ path: file.name, file }] }),
    {
      roomId: "team" as RoomId,
      machines: [],
      zones: [],
      edgePlugins: new Set(),
    },
  );
  expect(choices.map((choice) => choice.id)).toEqual(["files:site", "files:folder"]);
  expect(choices[0]?.preview?.source.file).toBe(file);
  expect(choices.every((choice) => choice.unavailable?.includes("enable R2"))).toBe(true);
});
