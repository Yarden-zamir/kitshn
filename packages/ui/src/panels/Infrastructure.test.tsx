import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Infrastructure } from "./Infrastructure.tsx";

const zone = { name: "garden.example", id: "b".repeat(32) };
const inventory = (extra: Record<string, unknown> = {}) =>
  Response.json({
    checked: 1,
    storage: "unbound",
    bindingVersion: "v1",
    zones: [],
    available: [zone],
    affected: [],
    bucket: "present",
    worker: "readable",
    ...extra,
  });

it("rereads protected inventory on focus and offers renewal for either passkey refusal", async () => {
  const user = userEvent.setup();
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ problem: "passkey" }, { status: 403 }))
    .mockResolvedValueOnce(inventory())
    .mockResolvedValueOnce(inventory({ storage: "readable" }))
    .mockResolvedValueOnce(Response.json({ error: { code: "passkey" } }, { status: 403 }));
  render(<Infrastructure />);
  await user.click(await screen.findByText("Review with passkey"));
  expect(await screen.findByText(/Open Worker bindings/)).toBeTruthy();
  expect(screen.queryByText(/Download repair/)).toBeNull();
  fireEvent.focus(window);
  await screen.findByText("Test upload");
  expect(send.mock.calls[2]?.[0]).toBe("/op/passkey/infrastructure");
  fireEvent.focus(window);
  await screen.findByText("Review with passkey");
  expect(screen.queryByText(/Ask an owner/)).toBeNull();
  expect(screen.getByText("Test upload").hasAttribute("disabled")).toBe(true);
});

it("offers no deployment step under drift and checks a zone before passkey consent", async () => {
  const user = userEvent.setup();
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(inventory({ bindingVersion: null }))
    .mockResolvedValueOnce(inventory({ zoneCheck: { id: zone.id, problem: "conflict" } }));
  render(<Infrastructure />);
  await screen.findByText(/Could not confirm a single/);
  expect(screen.queryByText(/Open Worker bindings/)).toBeNull();
  await user.click(screen.getByText("Check garden.example"));
  await screen.findByText(/Choose a zone without/);
  expect(send.mock.calls[1]?.[0]).toBe("/op/infrastructure?zone=" + zone.id);
  expect(screen.queryByText("Add garden.example")).toBeNull();
  expect(screen.getByText("Check garden.example").hasAttribute("disabled")).toBe(false);
});
