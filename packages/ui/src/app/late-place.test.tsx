// A card can land long after its drop, when the network or an approval is slow. Its place belongs to the Screen where
// somebody dropped it, also when they look at another one by then.
import type { CardId, RoomId } from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { chooseScreen } from "../lib/screens.ts";
import { DEMO_SCREEN, demoRoomsSource } from "../rooms/demo.ts";
import { App } from "./App.tsx";

it("a card that lands late keeps its place on the Screen where somebody dropped it", async () => {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const made = await source.call("card.create", {
    name: "Kitchen",
    roomId: "games" as RoomId,
    placeId: null,
    capabilities: { screen: {} },
  });
  if (!made.ok) throw new Error("no second Screen");
  const save = vi.spyOn(source, "saveTiles");
  const landing = Promise.withResolvers<void>();
  const call = source.call.bind(source);
  const sent = vi.spyOn(source, "call").mockImplementation((async (...args: Parameters<typeof call>) => {
    if (args[0] === "card.move") await landing.promise;
    return call(...args);
  }) as typeof source.call);
  render(<App demo source={source} />);
  const machines = await screen.findByRole("region", { name: "Room Machines" });
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [machines] });
  try {
    fireEvent.pointerDown(screen.getByRole("button", { name: /^minecraft/ }), {
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 400 });
    fireEvent.pointerUp(window, { clientX: 400, clientY: 400 });
  } finally {
    Reflect.deleteProperty(document, "elementsFromPoint");
  }
  await waitFor(() => expect(sent.mock.calls.some(([name]) => name === "card.move")).toBe(true));
  act(() => chooseScreen(made.data.cardId as CardId));
  await screen.findByRole("button", { name: /Map · Kitchen/ });
  await act(async () => landing.resolve());
  await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 2500 });
  const places = save.mock.calls.filter(([patch]) => patch.slots?.["card:minecraft"] !== undefined);
  expect(places.map(([, on]) => on)).toEqual([DEMO_SCREEN]);
});
