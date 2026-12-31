import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Infrastructure } from "./Infrastructure.tsx";
import { domainList, failed, fakeOps, storageCheck } from "./infrastructure.testkit.ts";

// A `fetch` spy must not reach the next test.
afterEach(() => {
  vi.restoreAllMocks();
});

const NEEDS = {
  what: "Cloudflare waits for the name servers of garden.example.",
  where: "https://dash.cloudflare.com/?to=/:account/garden.example",
  next: "Then make the same call again.",
};
/** A primary domain as a live installation has it: dozens of addresses and the reasons without one. */
const busyZone = {
  name: "yarden-zamir.com",
  installed: true,
  observed: true,
  dependents: [
    ...Array.from({ length: 54 }, (_, index) => `app-${String(index).padStart(2, "0")}.yarden-zamir.com`),
    "yarden-zamir.com",
    "Shares or changes of its Zone Card",
    "Cloudflare records",
    "Site release",
  ],
};

it("asks nobody and prompts nobody by itself, and reads again on focus", async () => {
  const ops = fakeOps({ "domains.list": failed("approval"), "storage.check": failed("passkey") });
  render(<Infrastructure />);
  expect(await screen.findByRole("button", { name: "Ask" })).toBeTruthy();
  expect(await screen.findByRole("button", { name: /Unlock/ })).toBeTruthy();
  expect(ops.calls.every(({ noAsk }) => noAsk)).toBe(true);
  ops.answers["domains.list"] = domainList({
    domains: [{ name: "a.example", installed: true, observed: true, dependents: [] }],
  });
  ops.answers["storage.check"] = storageCheck({ storage: "readable" });
  fireEvent.focus(window);
  await screen.findByText("a.example");
  await screen.findByText("Test upload");
});

it("adds a domain on the plain login, and with the passkey only where the share needs it", async () => {
  const user = userEvent.setup();
  const garden = { name: "garden.example", active: true };
  const ops = fakeOps({
    "domains.list": domainList({ available: [garden, { name: "slow.example", active: false }] }),
    "storage.check": storageCheck(),
    "domains.add": () => {
      ops.answers["domains.list"] = domainList({
        domains: [{ name: garden.name, installed: false, observed: true, dependents: [] }],
      });
      return { ok: true, data: { name: garden.name, state: "added", until: null } };
    },
  });
  render(<Infrastructure />);
  const list = await screen.findByRole("list", { name: "Available in Cloudflare" });
  expect(within(list).getByText("Waits for its name servers")).toBeTruthy();
  await user.click(within(list).getByRole("button", { name: "Add garden.example" }));
  expect(await screen.findByRole("button", { name: "Remove garden.example" })).toBeTruthy();
  expect(screen.getByText("The domain is added.")).toBeTruthy();
  expect(ops.sent()).toEqual([
    { op: "domains.add", passkey: false, noAsk: false, input: { name: garden.name } },
  ]);
});

it("lets somebody who sees no list ask for a domain by an address in it", async () => {
  const user = userEvent.setup();
  const ops = fakeOps({
    "domains.list": failed("approval"),
    "storage.check": failed("approval"),
    "domains.add": { ok: false, askId: "one" },
  });
  render(<Infrastructure />);
  const add = screen.getByRole<HTMLButtonElement>("button", { name: "Add domain" });
  expect(add.disabled).toBe(true);
  await user.type(screen.getByRole("textbox", { name: "Domain or address" }), "Shop.Garden.example");
  await user.click(add);
  const link = await screen.findByRole("link", { name: /See the request/ });
  expect(link.getAttribute("href")).toBe("/ask/one?request=1");
  expect(ops.sent()[0]!.input).toEqual({ hostname: "shop.garden.example" });
});

it("says what a person has to do and where, and keeps the text that they typed", async () => {
  const user = userEvent.setup();
  fakeOps({
    "domains.list": domainList(),
    "storage.check": storageCheck(),
    "domains.add": failed("refused", NEEDS.what, NEEDS),
  });
  render(<Infrastructure />);
  const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Domain or address" });
  await user.type(field, "garden.example{Enter}");
  await screen.findByText(NEEDS.what);
  expect(screen.getByRole("link", { name: /Open dash.cloudflare.com/ }).getAttribute("href")).toBe(
    NEEDS.where,
  );
  expect(screen.getByText(NEEDS.next)).toBeTruthy();
  expect(field.value).toBe("garden.example");
});

it("says that the domain of the Cloudflare account is only for pages", async () => {
  const included = { name: "studio.workers.dev", installed: true, observed: true, dependents: [] };
  fakeOps({
    "domains.list": domainList({ domains: [included, { ...included, name: "a.example" }] }),
    "storage.check": storageCheck(),
  });
  render(<Infrastructure />);
  const item = within(await screen.findByRole("listitem", { name: "studio.workers.dev" }));
  expect(item.getByText("Included")).toBeTruthy();
  expect(item.getByText(/It is only for pages/)).toBeTruthy();
  expect(item.queryByRole("button")).toBeNull();
  const own = within(screen.getByRole("listitem", { name: "a.example" }));
  expect([own.queryByText("Installed") !== null, own.queryByText(/only for pages/)]).toEqual([true, null]);
});

it("collapses a domain with dozens of addresses and filters them on demand", async () => {
  const user = userEvent.setup();
  fakeOps({ "domains.list": domainList({ domains: [busyZone] }), "storage.check": storageCheck() });
  render(<Infrastructure />);
  const card = await screen.findByRole("listitem", { name: "yarden-zamir.com" });
  expect(within(card).getByText("Installed")).toBeTruthy();
  expect(within(card).getByText("55 addresses")).toBeTruthy();
  expect(
    within(card).getByText(
      "Active references: Shares or changes of its Zone Card · Cloudflare records · Site release",
    ),
  ).toBeTruthy();
  // No comma-separated wall: the hostnames and the lock reasons never share a line.
  expect(card.textContent).not.toContain("In use ·");
  expect(card.textContent).not.toMatch(/yarden-zamir\.com, /);
  const disclosure = card.querySelector("details.infra-hosts");
  expect(disclosure?.hasAttribute("open")).toBe(false);
  expect(within(card).getByText("Show 55 addresses")).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "Remove yarden-zamir.com" })).toBeNull();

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

it("shows a few addresses as chips and removes an unused domain", async () => {
  const user = userEvent.setup();
  const ops = fakeOps({
    "storage.check": storageCheck(),
    "domains.list": domainList({
      domains: [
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
    "domains.remove": () => {
      ops.answers["domains.list"] = domainList();
      return { ok: true, data: { name: "spare.example" } };
    },
  });
  render(<Infrastructure />);
  const small = await screen.findByRole("listitem", { name: "small.example" });
  expect(small.querySelector("details")).toBeNull();
  expect(
    within(within(small).getByRole("list", { name: "Addresses on small.example" }))
      .getAllByRole("listitem")
      .map((each) => each.textContent),
  ).toEqual(["small.example", "api.small.example", "www.small.example"]);
  expect(within(small).getByText("Unconfirmed")).toBeTruthy();
  expect(within(small).queryByRole("button")).toBeNull();
  const home = screen.getByRole("listitem", { name: "home.example" });
  expect(within(home).getByText("Unused")).toBeTruthy();
  expect(within(home).queryByRole("button")).toBeNull();
  const spare = screen.getByRole("listitem", { name: "spare.example" });
  expect(within(spare).getByText("Not active")).toBeTruthy();
  await user.click(within(spare).getByRole("button", { name: "Remove spare.example" }));
  await screen.findByText(/No domains yet/);
  expect(ops.sent()).toMatchObject([{ op: "domains.remove", input: { name: "spare.example" } }]);
});

it("creates the bucket, says what it can cost, and offers no deployment step under drift", async () => {
  const user = userEvent.setup();
  const ops = fakeOps({
    "domains.list": domainList(),
    "storage.check": storageCheck({ storage: "missing", bucket: "missing", affected: ["notes", "blog"] }),
    "storage.create_bucket": () => {
      ops.answers["storage.check"] = storageCheck({ bindingVersion: null });
      return { ok: true, data: { state: "created", costs: "", needs: null } };
    },
  });
  render(<Infrastructure focus="storage" />);
  expect(await screen.findByText(/R2 can cost money. Free each month: 10 GB/)).toBeTruthy();
  expect(screen.getByText(/An empty bucket cannot restore lost files/)).toBeTruthy();
  // Storage comes first when the draft asked for it.
  expect(screen.getAllByRole("region").map((each) => each.getAttribute("aria-label"))).toEqual([
    "Site storage",
    "Publishing domains",
    "Cloudflare permissions",
  ]);
  await user.click(screen.getByRole("button", { name: "Create kitshn bucket" }));
  await screen.findByText(/Could not confirm a single/);
  expect(screen.queryByText(/Open Worker bindings/)).toBeNull();
  ops.answers["storage.check"] = storageCheck();
  fireEvent.focus(window);
  expect(await screen.findByText(/Open Worker bindings/)).toBeTruthy();
});

it("tells the draft once the storage works, and once only", async () => {
  const user = userEvent.setup();
  const [ready, back] = [vi.fn(), vi.fn()];
  const ops = fakeOps({
    "domains.list": domainList(),
    "storage.check": storageCheck({ storage: "readable" }),
    "storage.test": () => {
      ops.answers["storage.check"] = storageCheck({ storage: "verified", verifiedAt: 1 });
      return { ok: true, data: { verifiedAt: 1 } };
    },
  });
  render(<Infrastructure focus="storage" onReturn={back} onStorageReady={ready} />);
  await user.click(await screen.findByText("Test upload"));
  await screen.findByText("Verified");
  fireEvent.focus(window);
  await waitFor(() => expect(ready).toHaveBeenCalledOnce());
  await user.click(screen.getByRole("button", { name: "Return to draft" }));
  expect(back).toHaveBeenCalledOnce();
});

it("shows permission checks as status rows and many affected apps behind a disclosure", async () => {
  fakeOps({
    "domains.list": domainList({ problem: "permission", needs: NEEDS }),
    "storage.check": storageCheck({
      storage: "missing",
      worker: "permission",
      bucket: "unavailable",
      affected: Array.from({ length: 8 }, (_, index) => "site-" + index),
    }),
  });
  render(<Infrastructure />);
  const checks = await screen.findByRole("list", { name: "Permission checks" });
  const worker = within(checks).getByRole("listitem", { name: "Worker settings" });
  expect(within(worker).getByText("Needs attention")).toBeTruthy();
  const bucket = within(checks).getByRole("listitem", { name: "R2 bucket" });
  expect(within(bucket).getByText(/did not confirm the check/)).toBeTruthy();
  // A denied permission opens the token guide.
  expect(screen.getByText("Review token permissions").closest("details")?.hasAttribute("open")).toBe(true);
  expect(screen.getByText(/CLOUDFLARE_API_TOKEN/)).toBeTruthy();
  expect(screen.getByText("Show 8 affected apps")).toBeTruthy();
});

it("drops a filter that disappears when a recheck leaves too few addresses to filter", async () => {
  const user = userEvent.setup();
  const many = (count: number) =>
    domainList({
      domains: [
        {
          name: "garden.example",
          installed: true,
          observed: true,
          dependents: Array.from({ length: count }, (_, index) => `host-${index}.garden.example`),
        },
      ],
    });
  const ops = fakeOps({ "domains.list": many(9), "storage.check": storageCheck() });
  render(<Infrastructure />);
  const card = await screen.findByRole("listitem", { name: "garden.example" });
  await user.click(within(card).getByText("Show 9 addresses"));
  await user.type(
    within(card).getByRole("textbox", { name: "Filter addresses for garden.example" }),
    "host-3",
  );
  expect(within(card).getByText("Showing 1 of 9")).toBeTruthy();
  ops.answers["domains.list"] = many(8);
  fireEvent.focus(window);
  await within(card).findByText("Show 8 addresses");
  expect(within(card).queryByRole("textbox")).toBeNull();
});
