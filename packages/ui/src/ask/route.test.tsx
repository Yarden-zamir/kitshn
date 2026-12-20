// The mobile `/ask/<askId>` route over the Worker source: one screen from the Ask routes alone.
import type { AskId } from "@kitshn/core/client";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { requestUrl, askBody, routeFetch } from "../lib/kernel-fixture.ts";
import { AskApp } from "./AskApp.tsx";
import { httpSource } from "./source.ts";

afterEach(() => vi.unstubAllGlobals());

/** A socket that never opens: the route must render from HTTP alone. */
class IdleSocket extends EventTarget {
  close() {}
}

it("renders the caller, target, Room, approver and reason with no read of /api/state, and checks the passkey login", async () => {
  const fetch = vi.fn(
    routeFetch({ "/api/asks/pending": { asks: [askBody()] }, "/api/asks/ask-1": askBody() }),
  );
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("WebSocket", IdleSocket);
  render(<AskApp askId={"ask-1" as AskId} source={httpSource} />);
  expect(await screen.findByText("claude-laptop")).toBeTruthy();
  expect(screen.getByText("Riffle")).toBeTruthy();
  expect(screen.getByText("Home lab · Approver · Family")).toBeTruthy();
  expect(screen.getByText("“Ship the feed fix.”")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Approve · 1h/ })).toBeTruthy();
  // The Ask needs a passkey, so the page also checks the passkey login before the click.
  await waitFor(() => {
    const paths = fetch.mock.calls.map(([url]) => requestUrl(url));
    expect(paths).not.toContain("/api/state");
    expect(new Set(paths)).toEqual(
      new Set(["/api/asks/pending", "/api/asks/ask-1", "/op/passkey/start?popup=1"]),
    );
  });
});
