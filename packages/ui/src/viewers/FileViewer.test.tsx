import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { CardId } from "@kitshn/core/client";
import { httpRoomsSource } from "../rooms/source.ts";
import { FileViewer } from "./FileViewer.tsx";

it("previews a replacement and requires an explicit click for each edit to the same page", async () => {
  const upload = vi.fn(async (_file: File) => {});
  const { container } = render(<FileViewer frontPage onUpload={upload} />);
  const input = container.querySelector("input")!;
  const user = userEvent.setup();
  for (const title of ["Falafel", "Tacos"]) {
    const file = new File([title], "lunch.html", { type: "text/html" });
    await user.upload(input, file);
    await screen.findByText(title);
    expect(upload).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Replace index.html" }));
    expect(upload).toHaveBeenCalledExactlyOnceWith(file);
    await screen.findByText("UPLOADED");
    upload.mockClear();
  }
});

it("links a legacy Ask and waits for a new upload with direct access", async () => {
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ ok: false, askId: "file/1" }, { status: 202 }));
  try {
    const { container } = render(
      <FileViewer
        frontPage
        onUpload={(file) => httpRoomsSource.upload("lunch" as CardId, file, "index.html")}
      />,
    );
    const user = userEvent.setup();
    await user.upload(container.querySelector("input")!, new File(["test"], "a.html", { type: "text/html" }));
    await user.click(screen.getByRole("button", { name: "Replace index.html" }));
    const link = await screen.findByRole("link", { name: /Open the request/ });
    expect(link.getAttribute("href")).toBe("/ask/file%2F1");
    expect(screen.getByRole("alert").textContent).toContain("upload again with direct access");
    expect(screen.queryByText("UPLOADED")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    send.mockRestore();
  }
});

it("clears a pending selection on a non-HTML drop without uploading either file", async () => {
  const upload = vi.fn();
  render(<FileViewer frontPage onUpload={upload} />);
  const zone = screen.getByText("Drop an HTML file here");
  for (const name of ["a.html", "a.txt"])
    fireEvent.drop(zone, { dataTransfer: { files: [new File(["test"], name)] } });
  expect(screen.getByRole("alert").textContent).toContain("Choose an HTML file");
  expect(screen.queryByRole("button", { name: "Replace index.html" })).toBeNull();
  expect(upload).not.toHaveBeenCalled();
});

it("keeps arbitrary files available on a file card and reports failures", async () => {
  const upload = vi.fn().mockRejectedValue(new Error("Storage unavailable"));
  const { container } = render(<FileViewer onUpload={upload} />);
  const user = userEvent.setup();
  await user.upload(container.querySelector("input")!, new File(["test"], "a.bin"));
  await user.click(screen.getByRole("button", { name: "Upload" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Storage unavailable");
  expect(upload).toHaveBeenCalledTimes(1);
});
