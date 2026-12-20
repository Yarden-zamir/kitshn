import { expect, it, vi } from "vitest";
import { CliError } from "../cli-error.ts";
import { siteTypes } from "./site-types.ts";

const apps = {
  board: { site: { output: "dist", active: { queries: { latest: { sql: "SELECT absent FROM rows" } } } } },
};
it("names the app and query on invalid SQLite without printing SQL", async () => {
  const error = await siteTypes(apps).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(CliError);
  expect(error).toMatchObject({ message: expect.stringMatching(/board.*latest/) });
  expect(String(error)).not.toContain("absent");
});

it("explains how to get node:sqlite when it is unavailable", async () => {
  vi.doMock("node:sqlite", () => {
    throw new Error("unavailable");
  });
  try {
    const error = await siteTypes(apps).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(CliError);
    expect(error).toMatchObject({ message: expect.stringMatching(/node:sqlite.*Node 22\.16/) });
  } finally {
    vi.doUnmock("node:sqlite");
  }
});
