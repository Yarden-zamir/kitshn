import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "./demo.ts";
import { PUBLIC_TIP, RESIZE_TIP } from "./RoomCard.tsx";

beforeEach(() => localStorage.clear());

const tile = (name: RegExp) => screen.getByRole("button", { name });
/** The text of the tooltip that describes `element`. */
const tipOf = (element: Element | null) =>
  document.getElementById(element?.getAttribute("aria-describedby") ?? "")?.textContent;

describe("card tile tooltips", () => {
  it("explains the icon, the status LED, PUBLIC, the Wire count and the resize knob, with no native title", async () => {
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    await screen.findByRole("region", { name: "Room Sites" });
    const trek = tile(/^trek-site/);
    expect(tipOf(trek.querySelector(".tile-icon"))).toBe("Static site");
    expect(tipOf(within(trek).getByRole("img", { name: /trek-site is online/ }))).toBe("Online");
    expect(tipOf(within(trek).getByText("PUBLIC"))).toBe(PUBLIC_TIP);
    expect(tipOf(trek.querySelector(".knob"))).toBe(RESIZE_TIP);
    expect(tipOf(within(tile(/^pi,/)).getByRole("img", { name: /pi is offline/ }))).toBe("Offline");
    expect(tipOf(within(tile(/^config/)).getByRole("img", { name: /config is unknown/ }))).toBe(
      "Status unknown",
    );
    expect(tipOf(within(tile(/^minecraft/)).getByLabelText("1 direct Wire"))).toBe(
      "1 direct Wire on this card",
    );

    await userEvent.hover(within(trek).getByText("PUBLIC"));
    expect((await screen.findByRole("tooltip")).textContent).toBe(PUBLIC_TIP);
    expect(document.querySelectorAll(".map [title], .map select")).toHaveLength(0);
  });
});
