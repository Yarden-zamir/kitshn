import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, onTestFinished, vi } from "vitest";
import { DropPaused, type SitePage } from "../rooms/drop/deploy.ts";
import type { DropResult } from "../rooms/drop/types.ts";
import type { RequestView } from "@kitshn/core/client";
import { watchMapRequests } from "../lib/map-requests.ts";
import { FileViewer } from "./FileViewer.tsx";

const setup = (
  onUpload = vi.fn(async (_pages: readonly SitePage[], _live: string | null) => ({
    cardIds: [],
    notice: "Release confirmed.",
  })),
) => {
  render(<FileViewer title="Lunch" live="v1" onUpload={onUpload} />);
  return {
    onUpload,
    user: userEvent.setup(),
    file: screen.getByLabelText<HTMLInputElement>("New version from a file"),
    folder: screen.getByLabelText<HTMLInputElement>("New version from a folder"),
  };
};
const html = (text: string) => new File([text], "lunch.html", { type: "text/html" });
const publish = () => screen.findByRole("button", { name: "Publish new version" });

it("previews a new version and needs a click for each one", async () => {
  const { onUpload, user, file } = setup();
  for (const title of ["Falafel", "Tacos"]) {
    await user.upload(file, html(title));
    await screen.findByText(title);
    expect(onUpload).not.toHaveBeenCalled();
    await user.click(await publish());
    await screen.findByText("PUBLISHED");
    expect(screen.getByText("Release confirmed.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Publish new version" })).toBeNull();
    const [pages] = onUpload.mock.calls[0]!;
    expect(pages.map(({ path }) => path)).toEqual(["lunch.html"]);
    expect(await pages[0]!.data.text()).toBe(title);
    onUpload.mockClear();
  }
});

it("lists the files of a folder, and says that files that are left out go offline", async () => {
  const { onUpload, user, folder } = setup();
  expect(screen.getByText(/Files that you leave out go offline/)).toBeTruthy();
  const names = ["index.html", ".env", ...Array.from({ length: 9 }, (_, i) => `photo-${i}.png`)];
  const files = names.map((name) =>
    Object.defineProperty(new File([name], name), "webkitRelativePath", { value: `lunch/${name}` }),
  );
  fireEvent.change(folder, { target: { files } });
  expect(await screen.findByText("10 files")).toBeTruthy();
  const list = screen.getByRole("list", { name: "Files of this version" });
  expect(list.textContent).toContain("index.html");
  expect(list.textContent).not.toContain(".env");
  expect(list.textContent).toContain("and 2 more");
  await user.click(await publish());
  expect(onUpload.mock.calls[0]![0]).toHaveLength(10);
});

it("links the request of a new version, and goes on only through its check", async () => {
  const check = vi
    .fn()
    .mockRejectedValueOnce(new DropPaused("offline", [], async () => ({ cardIds: [] })))
    .mockResolvedValueOnce({ cardIds: [] });
  const { onUpload, user, file } = setup(
    vi.fn().mockRejectedValue(new DropPaused("Waiting for approval.", [], check, "file/1")),
  );
  await user.upload(file, html("Falafel"));
  await user.click(await publish());
  const link = await screen.findByRole("link", { name: /Open the request/ });
  expect(link.getAttribute("href")).toBe("/ask/file%2F1");
  await user.click(screen.getByRole("button", { name: "Check approval" }));
  await user.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByText("PUBLISHED");
  expect(onUpload).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(1);
});

it.each(["ready", "denied"])("goes on by itself once its request is %s", async (state) => {
  const watcher = watchMapRequests("lee", vi.fn(), vi.fn());
  onTestFinished(() => watcher.close());
  const check = vi.fn(async (): Promise<DropResult> => ({ cardIds: [] }));
  const { user, file } = setup(
    vi.fn().mockRejectedValue(new DropPaused("Waiting for approval.", [], check, "one")),
  );
  await user.upload(file, html("Falafel"));
  await user.click(await publish());
  await screen.findByRole("button", { name: "Check approval" });
  const view = { id: "one", op: "release.deploy", caller: "lee", state, expiresAt: Date.now() + 60_000 };
  await act(async () => watcher.update([{ ...view, state: "pending", rows: [] } as unknown as RequestView]));
  expect(check).not.toHaveBeenCalled();
  await act(async () => watcher.update([view as unknown as RequestView]));
  if (state === "ready") await screen.findByText("PUBLISHED");
  else await screen.findByText(/ended without all approvals/);
  expect(check).toHaveBeenCalledTimes(state === "ready" ? 1 : 0);
});

it("keeps the last choice, and shows why a file cannot be a page", async () => {
  const { onUpload } = setup();
  const zone = screen.getByText("Drop a file or folder here");
  for (const name of ["a.html", "b.html"])
    fireEvent.drop(zone, { dataTransfer: { items: [], files: [new File(["x"], name)], getData: () => "" } });
  expect(await screen.findByText("b.html")).toBeTruthy();
  expect(screen.queryByText("a.html")).toBeNull();
  fireEvent.drop(zone, { dataTransfer: { items: [], files: [], getData: () => "some text" } });
  expect((await screen.findByRole("alert")).textContent).toContain("no files");
  expect(screen.queryByRole("button", { name: "Publish new version" })).toBeNull();
  expect(onUpload).not.toHaveBeenCalled();
});

it("reports a failure and lets the person publish again", async () => {
  const { onUpload, user, file } = setup(vi.fn().mockRejectedValue(new Error("Storage unavailable")));
  await user.upload(file, new File(["test"], "a.bin"));
  await user.click(await publish());
  expect((await screen.findByRole("alert")).textContent).toContain("Storage unavailable");
  await user.click(await publish());
  expect(onUpload).toHaveBeenCalledTimes(2);
});

it("replaces the version that was live when the person chose the files", async () => {
  const onUpload = vi.fn().mockRejectedValueOnce(new Error("Newer")).mockResolvedValue({ cardIds: [] });
  const view = (live: string) => <FileViewer title="Lunch" live={live} onUpload={onUpload} />;
  const { rerender } = render(view("v1"));
  const user = userEvent.setup();
  const file = screen.getByLabelText<HTMLInputElement>("New version from a file");
  await user.upload(file, html("Falafel"));
  await publish();
  rerender(view("v2"));
  await user.click(await publish());
  await screen.findByText("Newer");
  await user.upload(file, html("Falafel"));
  await user.click(await publish());
  await screen.findByText("PUBLISHED");
  expect(onUpload.mock.calls.map(([, live]) => live)).toEqual(["v1", "v2"]);
});
