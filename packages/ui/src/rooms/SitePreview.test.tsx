import { capabilityCard } from "./capability-card.ts";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Card } from "@kitshn/core/client";
import { CardSitePreview } from "./CardSite.tsx";
import { SiteFrame, SitePage, SiteSummary } from "./SitePreview.tsx";
import { createSiteMetaStore, type SiteMeta } from "./site-meta.ts";

const meta = (patch: Partial<SiteMeta> = {}): SiteMeta => ({
  cardId: "docs",
  url: "https://docs.example.com/",
  title: "Docs",
  description: "The handbook.",
  ogImage: "https://docs.example.com/og.png",
  faviconUrl: null,
  frameable: true,
  frameReason: null,
  checkedAt: 1,
  ...patch,
});
const queryFrame = () =>
  document.querySelector(".site-page")?.shadowRoot!.querySelector<HTMLIFrameElement>("iframe") ?? null;
const frame = () => queryFrame()!;
const shield = () => screen.queryByTestId("site-shield");

describe("live site frame", () => {
  it("lets a click and a press reach the tile under the shield, and unlocks on a double-click", () => {
    const onPointerDown = vi.fn();
    const onDoubleClick = vi.fn();
    render(
      // The tile and the map around the frame.
      <div onPointerDown={onPointerDown} onDoubleClick={onDoubleClick}>
        <SiteFrame src="https://docs.example.com/" title="docs" variant="tile" />
      </div>,
    );
    expect(frame().tabIndex).toBe(-1);
    fireEvent.pointerDown(shield()!);
    expect(onPointerDown).toHaveBeenCalledTimes(1);

    fireEvent.doubleClick(shield()!);
    expect(onDoubleClick).not.toHaveBeenCalled();
    expect(shield()).toBeNull();
    expect(frame().tabIndex).toBe(0);
    const done = screen.getByRole("button", { name: "Esc · Done" });
    fireEvent.pointerDown(done);
    expect(onPointerDown).toHaveBeenCalledTimes(1);
    fireEvent.click(done);
    expect(shield()).not.toBeNull();
  });

  it("locks again on Escape and on a press outside the preview", () => {
    render(
      <>
        <button type="button">outside</button>
        <SiteFrame src="https://docs.example.com/" title="docs" variant="tile" />
      </>,
    );
    fireEvent.doubleClick(shield()!);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(shield()).not.toBeNull();

    fireEvent.doubleClick(shield()!);
    fireEvent.pointerDown(screen.getByRole("button", { name: "outside" }));
    expect(shield()).not.toBeNull();
  });

  it("allows downloads only while unlocked", async () => {
    render(<SiteFrame src="https://docs.example.com/" title="docs" variant="detail" />);
    const allows = () => frame().getAttribute("sandbox")!.split(" ").includes("allow-downloads");
    expect(allows()).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Interact" }));
    expect(allows()).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(allows()).toBe(false);
  });

  it("toggles with Interact in the card panel, and a press on its own toolbar does not lock it", async () => {
    render(<SiteFrame src="https://docs.example.com/" title="docs" variant="detail" />);
    await userEvent.click(screen.getByRole("button", { name: "Interact" }));
    expect(shield()).toBeNull();
    expect(screen.getByRole("button", { name: "Esc · Done" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(shield()).not.toBeNull();
  });
});

describe("social preview", () => {
  it("names why a site does not frame and links to it", () => {
    render(
      <SiteSummary
        meta={meta({ frameable: false, frameReason: "It sends X-Frame-Options: DENY." })}
        title="docs"
        openHref="https://docs.example.com"
      />,
    );
    expect(screen.getByText("No frames")).toBeTruthy();
    expect(screen.getAllByText("It sends X-Frame-Options: DENY.").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Open site ↗" }).getAttribute("href")).toBe(
      "https://docs.example.com",
    );
    expect(screen.getByText("The handbook.")).toBeTruthy();
  });
});

/** A site card; `file` makes it a site in single-file mode. */
const card = (id: string, address: string, file?: string): Card =>
  capabilityCard({
    id,
    roomId: "sites",
    capabilities: { workload: { driver: "site", address, ...(file === undefined ? {} : { file }) } },
  });

it("ends a locked website that takes the focus, gives the focus back, and starts it again for whoever unlocks it", async () => {
  const both = (unlocked: boolean) => (
    <>
      <input aria-label="Search" />
      <SitePage src="https://app.example.com/" title="App" unlocked={unlocked} />
    </>
  );
  const { rerender } = render(both(false));
  const field = screen.getByLabelText("Search");
  field.focus();
  const host = document.querySelector<HTMLElement>(".site-page")!;
  const active = vi.spyOn(document, "activeElement", "get").mockReturnValue(host);
  await waitFor(() => expect(queryFrame()).toBeNull());
  active.mockRestore();
  expect(host.shadowRoot!.textContent).toMatch(/took the keyboard/);
  expect(document.activeElement).toBe(field);
  rerender(both(true));
  expect(queryFrame()).not.toBeNull();
});

describe("card panel site preview", () => {
  it("shows the social preview, not a frame, when the site refuses frames", async () => {
    const store = createSiteMetaStore(async () =>
      meta({
        frameable: false,
        frameReason: "Its Content-Security-Policy frame-ancestors does not allow kitshn.",
      }),
    );
    render(
      <CardSitePreview
        card={card("docs", "docs.example.com")}
        address="docs.example.com"
        siteMeta={store}
        display={undefined}
        onNotice={() => {}}
      />,
    );
    expect(await screen.findByRole("link", { name: "Open site ↗" })).toBeTruthy();
    expect(queryFrame()).toBeNull();
  });

  it("frames a viewable file card, and shows a binary file card as a summary with its link", async () => {
    const panel = (id: string, patch: Partial<SiteMeta>, livePreview: "auto" | "on") =>
      render(
        <CardSitePreview
          card={card(id, `${id}.example.com`, `${id}.html`)}
          address={`${id}.example.com`}
          siteMeta={createSiteMetaStore(async () => meta({ url: `https://${id}.example.com/`, ...patch }))}
          display={{ livePreview }}
          onNotice={() => {}}
        />,
      );
    const pdf = panel("guide", {}, "auto");
    await waitFor(() => expect(queryFrame()).not.toBeNull());
    pdf.unmount();

    const reason =
      "It serves application/vnd.android.package-archive, which downloads instead of previewing.";
    for (const livePreview of ["auto", "on"] as const) {
      const apk = panel("apk", { frameable: false, frameReason: reason }, livePreview);
      expect((await screen.findByRole("link", { name: "Open site ↗" })).getAttribute("href")).toBe(
        "https://apk.example.com",
      );
      expect(screen.getByText("No preview")).toBeTruthy();
      expect(queryFrame()).toBeNull();
      expect(screen.queryByRole("button", { name: "Try live" })).toBeNull();
      apk.unmount();
    }
  });

  it("tries the frame behind Access, and offers the summary when it stays blank", async () => {
    const store = createSiteMetaStore(async () =>
      meta({
        frameable: false,
        frameReason: "It asks for a Cloudflare Access login, so kitshn cannot read it.",
      }),
    );
    render(
      <CardSitePreview
        card={card("app", "app.example.com")}
        address="app.example.com"
        siteMeta={store}
        display={undefined}
        onNotice={() => {}}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Blocked? Show summary" }));
    expect(queryFrame()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try live" }));
    expect(frame()).toBeTruthy();
    fireEvent.load(frame());
    expect(screen.getByText(/App route unknown · Preview attempted at/)).toBeTruthy();
  });

  it("loads no frame and offers no link for an address that is no web URL", async () => {
    for (const address of [
      "data:text/html,<script>alert(1)</script><!--://-->",
      "//evil.example",
      "\\\\evil.example",
      "https:///evil.example",
    ]) {
      const store = createSiteMetaStore(async () => meta({ url: address }));
      const view = render(
        <CardSitePreview
          card={card("evil", address)}
          address={address}
          siteMeta={store}
          display={{ livePreview: "on" }}
          onNotice={() => {}}
        />,
      );
      expect(await screen.findByText("The handbook.")).toBeTruthy();
      expect(queryFrame()).toBeNull();
      expect(screen.queryByRole("link")).toBeNull();
      view.unmount();
    }
  });

  it("loads the social image with no referrer", () => {
    const { container } = render(<SiteSummary meta={meta()} title="docs" openHref={null} />);
    expect(container.querySelector("img.site-og")?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("reports a refused refresh and keeps the preview", async () => {
    let calls = 0;
    const store = createSiteMetaStore(async () => {
      calls += 1;
      if (calls > 1) throw new Error("Only a member who controls the card refreshes its metadata.");
      return meta({ frameable: false, frameReason: "It sends X-Frame-Options: DENY." });
    });
    const onNotice = vi.fn();
    render(
      <CardSitePreview
        card={card("docs", "docs.example.com")}
        address="docs.example.com"
        siteMeta={store}
        display={undefined}
        onNotice={onNotice}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Refresh site preview" }));
    await vi.waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("controls the card")),
    );
    expect(screen.getByRole("link", { name: "Open site ↗" })).toBeTruthy();
  });
});
