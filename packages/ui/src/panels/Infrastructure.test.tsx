import { jsonBody } from "../lib/kernel-fixture.ts";
import { render, screen, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Infrastructure } from "./Infrastructure.tsx";

// A `fetch` spy and its unused `mockResolvedValueOnce` answers must not reach the next test.
afterEach(() => {
  vi.restoreAllMocks();
});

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
/** A primary domain as a live installation has it: dozens of addresses and the reasons without one. */
const busyZone = {
  name: "yarden-zamir.com",
  installed: true,
  observed: true,
  dependents: [
    ...Array.from({ length: 54 }, (_, index) => `app-${String(index).padStart(2, "0")}.yarden-zamir.com`),
    "yarden-zamir.com",
    "Zone Card edits or Wires",
    "Cloudflare records",
    "Site release",
  ],
};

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

it("says that the domain of the Cloudflare account is only for pages", async () => {
  const included = { name: "studio.workers.dev", installed: true, observed: true, dependents: [] };
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    inventory({ zones: [included, { ...included, name: "a.example" }] }),
  );
  render(<Infrastructure />);
  const item = within(await screen.findByRole("listitem", { name: "studio.workers.dev" }));
  expect(item.getByText("Included")).toBeTruthy();
  expect(item.getByText(/It is only for pages/)).toBeTruthy();
  expect(item.queryByRole("button")).toBeNull();
  const own = within(screen.getByRole("listitem", { name: "a.example" }));
  expect([own.queryByText("Installed") !== null, own.queryByText(/only for pages/)]).toEqual([true, null]);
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
  await user.click(screen.getByRole("button", { name: "Check garden.example" }));
  await screen.findByText(/Choose a zone without/);
  expect(send.mock.calls[1]?.[0]).toBe("/op/infrastructure?zone=" + zone.id);
  expect(screen.queryByRole("button", { name: "Add garden.example" })).toBeNull();
  expect(screen.getByRole("button", { name: "Check garden.example" }).hasAttribute("disabled")).toBe(false);
});

it("lists available zones as rows that turn from Check to Add once eligible", async () => {
  const user = userEvent.setup();
  const other = { name: "orchard.example", id: "c".repeat(32) };
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(inventory({ available: [zone, other] }))
    .mockResolvedValueOnce(inventory({ available: [zone, other], zoneCheck: { id: zone.id, problem: null } }))
    .mockResolvedValueOnce(
      inventory({
        available: [other],
        zones: [{ ...zone, installed: false, observed: true, dependents: [] }],
      }),
    );
  render(<Infrastructure />);
  const list = await screen.findByRole("list", { name: "Available in Cloudflare" });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((row) => row.getAttribute("aria-label")),
  ).toEqual(["garden.example", "orchard.example"]);
  await user.click(within(list).getByRole("button", { name: "Check garden.example" }));
  const row = await within(list).findByRole("listitem", { name: "garden.example" });
  expect(within(row).getByText("Ready to add")).toBeTruthy();
  const add = within(row).getByRole("button", { name: "Add garden.example" });
  expect(add.textContent).toBe("Add");
  expect(within(list).getByRole("listitem", { name: "orchard.example" }).textContent).not.toContain(
    "Ready to add",
  );
  await user.click(add);
  await screen.findByRole("button", { name: "Detach garden.example" });
  const [path, init] = send.mock.calls[2] ?? [];
  expect(path).toBe("/op/passkey/infrastructure");
  expect(jsonBody(init?.body)).toMatchObject({ action: "attach", name: zone.name, id: zone.id });
});

it("collapses a domain with dozens of addresses and filters them on demand", async () => {
  const user = userEvent.setup();
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(inventory({ zones: [busyZone], available: [] }));
  render(<Infrastructure />);
  const card = await screen.findByRole("listitem", { name: "yarden-zamir.com" });
  expect(within(card).getByText("Installed")).toBeTruthy();
  expect(within(card).getByText("55 addresses")).toBeTruthy();
  expect(
    within(card).getByText("Active references: Zone Card edits or Wires · Cloudflare records · Site release"),
  ).toBeTruthy();
  // No comma-separated wall: the hostnames and the lock reasons never share a line.
  expect(card.textContent).not.toContain("In use ·");
  expect(card.textContent).not.toMatch(/yarden-zamir\.com, /);
  const disclosure = card.querySelector("details.infra-hosts");
  expect(disclosure?.hasAttribute("open")).toBe(false);
  expect(within(card).getByText("Show 55 addresses")).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "Detach yarden-zamir.com" })).toBeNull();

  await user.click(within(card).getByText("Show 55 addresses"));
  expect(disclosure?.hasAttribute("open")).toBe(true);
  const hosts = within(card).getByRole("list", { name: "Addresses on yarden-zamir.com" });
  const shown = within(hosts)
    .getAllByRole("listitem")
    .map((each) => each.textContent);
  expect(shown).toHaveLength(55);
  expect(shown.slice(0, 3)).toEqual([
    "yarden-zamir.com",
    "app-00.yarden-zamir.com",
    "app-01.yarden-zamir.com",
  ]);
  expect(shown).not.toContain("Site release");

  await user.type(
    within(card).getByRole("textbox", { name: "Filter addresses for yarden-zamir.com" }),
    "APP-1",
  );
  expect(
    within(hosts)
      .getAllByRole("listitem")
      .map((each) => each.textContent),
  ).toEqual(Array.from({ length: 10 }, (_, index) => `app-1${index}.yarden-zamir.com`));
  expect(within(card).getByText("Showing 10 of 55")).toBeTruthy();
  await user.type(
    within(card).getByRole("textbox", { name: "Filter addresses for yarden-zamir.com" }),
    "zzz",
  );
  expect(within(card).getByText("No addresses match.")).toBeTruthy();
});

it("shows a few addresses as chips and detaches an unused domain", async () => {
  const user = userEvent.setup();
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      inventory({
        available: [],
        zones: [
          {
            name: "small.example",
            installed: false,
            observed: null,
            dependents: ["www.small.example", "small.example", "api.small.example"],
          },
          { name: "spare.example", installed: false, observed: false, dependents: [] },
          { name: "home.example", installed: true, observed: true, dependents: [] },
        ],
      }),
    )
    .mockResolvedValueOnce(inventory({ available: [], zones: [] }));
  render(<Infrastructure />);
  const small = await screen.findByRole("listitem", { name: "small.example" });
  expect(small.querySelector("details")).toBeNull();
  expect(
    within(within(small).getByRole("list", { name: "Addresses on small.example" }))
      .getAllByRole("listitem")
      .map((each) => each.textContent),
  ).toEqual(["small.example", "api.small.example", "www.small.example"]);
  expect(within(small).getByText("3 addresses")).toBeTruthy();
  expect(within(small).getByText("Unconfirmed")).toBeTruthy();
  expect(within(small).getByText("Active status unconfirmed.")).toBeTruthy();
  expect(within(small).queryByRole("button")).toBeNull();

  const home = screen.getByRole("listitem", { name: "home.example" });
  expect(within(home).getByText("Unused")).toBeTruthy();
  expect(home.textContent).not.toContain("No addresses claimed");
  expect(within(home).queryByRole("button")).toBeNull();

  const spare = screen.getByRole("listitem", { name: "spare.example" });
  expect(within(spare).getByText("Not active")).toBeTruthy();
  expect(within(spare).getByText(/Check Zone Read access/)).toBeTruthy();
  await user.click(within(spare).getByRole("button", { name: "Detach spare.example" }));
  await screen.findByText(/No domains attached/);
  const [path, init] = send.mock.calls[1] ?? [];
  expect(path).toBe("/op/passkey/infrastructure");
  expect(init?.method).toBe("POST");
  expect(jsonBody(init?.body)).toMatchObject({ action: "detach", name: "spare.example" });
});

it("shows permission checks as status rows and many affected apps behind a disclosure", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    inventory({
      worker: "permission",
      bucket: "unavailable",
      affected: Array.from({ length: 8 }, (_, index) => "site-" + index),
    }),
  );
  render(<Infrastructure />);
  const checks = await screen.findByRole("list", { name: "Permission checks" });
  const worker = within(checks).getByRole("listitem", { name: "Worker settings" });
  expect(within(worker).getByText("Needs attention")).toBeTruthy();
  expect(within(worker).getByText(/Cloudflare denied access/)).toBeTruthy();
  const bucket = within(checks).getByRole("listitem", { name: "R2 bucket" });
  expect(within(bucket).getByText("Needs attention")).toBeTruthy();
  expect(within(bucket).getByText(/did not confirm the check/)).toBeTruthy();
  // A denied permission opens the token guide.
  expect(screen.getByText("Review token permissions").closest("details")?.hasAttribute("open")).toBe(true);
  expect(screen.getByText("Workers R2 Storage Edit")).toBeTruthy();
  expect(screen.getByText(/CLOUDFLARE_API_TOKEN/)).toBeTruthy();
  expect(screen.getByText("Show 8 affected apps")).toBeTruthy();
});

it("reports confirmed permissions and puts Settings and the draft in one toolbar", async () => {
  const user = userEvent.setup();
  const back = vi.fn();
  const done = vi.fn();
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    inventory({ storage: "missing", bucket: "missing", affected: ["notes", "blog"] }),
  );
  render(<Infrastructure onBack={back} onReturn={done} focus="storage" />);
  const checks = await screen.findByRole("list", { name: "Permission checks" });
  expect(
    within(within(checks).getByRole("listitem", { name: "Worker settings" })).getByText("Read confirmed"),
  ).toBeTruthy();
  expect(
    within(within(checks).getByRole("listitem", { name: "R2 bucket" })).getByText("Missing"),
  ).toBeTruthy();
  expect(screen.getByText("Review token permissions").closest("details")?.hasAttribute("open")).toBe(false);
  expect(
    within(screen.getByRole("list", { name: "Affected apps" }))
      .getAllByRole("listitem")
      .map((each) => each.textContent),
  ).toEqual(["notes", "blog"]);
  expect(screen.getByText(/An empty bucket cannot restore lost files/)).toBeTruthy();
  // Storage comes first when the draft asked for it.
  const sections = screen.getAllByRole("region").map((each) => each.getAttribute("aria-label"));
  expect(sections).toEqual(["Site storage", "Publishing domains", "Cloudflare permissions"]);
  const toolbar = screen.getByRole("button", { name: "← Settings" }).parentElement;
  expect(within(toolbar!).getByRole("button", { name: "Check again" })).toBeTruthy();
  expect(within(toolbar!).getByRole("button", { name: "Keep draft" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "← Settings" }));
  expect(back).toHaveBeenCalledOnce();
});

it("drops a filter that disappears when a recheck leaves too few addresses to filter", async () => {
  const user = userEvent.setup();
  const many = (count: number) => ({
    name: "garden.example",
    installed: true,
    observed: true,
    dependents: Array.from({ length: count }, (_, index) => `host-${index}.garden.example`),
  });
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(inventory({ zones: [many(9)], available: [] }))
    .mockResolvedValueOnce(inventory({ zones: [many(8)], available: [] }));
  render(<Infrastructure />);
  const card = await screen.findByRole("listitem", { name: "garden.example" });
  await user.click(within(card).getByText("Show 9 addresses"));
  await user.type(
    within(card).getByRole("textbox", { name: "Filter addresses for garden.example" }),
    "host-3",
  );
  expect(within(card).getByText("Showing 1 of 9")).toBeTruthy();
  fireEvent.focus(window);
  await within(card).findByText("Show 8 addresses");
  expect(within(card).queryByRole("textbox")).toBeNull();
  expect(
    within(within(card).getByRole("list", { name: "Addresses on garden.example" })).getAllByRole("listitem"),
  ).toHaveLength(8);
});
