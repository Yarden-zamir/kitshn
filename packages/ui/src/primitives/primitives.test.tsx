import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Gallery } from "../app/Gallery.tsx";
import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";
import { Field } from "./Field.tsx";
import { Menu } from "./Menu.tsx";
import { OverlayPanel } from "./OverlayPanel.tsx";
import { Segmented } from "./Segmented.tsx";
import { Checkbox, Switch } from "./Toggle.tsx";
import { TOOLTIP_DELAY_MS, Tooltip } from "./Tooltip.tsx";

afterEach(() => vi.useRealTimers());

function Level() {
  const [value, setValue] = useState<"view" | "use" | "control">("view");
  return (
    <Segmented
      label="Level"
      options={[
        { value: "view", label: "view" },
        { value: "use", label: "use" },
        { value: "control", label: "control" },
      ]}
      value={value}
      onChange={setValue}
    />
  );
}

describe("primitives", () => {
  it("Button sets aria-pressed and activates from the keyboard", async () => {
    const onClick = vi.fn();
    render(
      <Button pressed onClick={onClick}>
        Pin
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Pin" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.getAttribute("type")).toBe("button");
    button.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("Segmented marks one option pressed and moves it with arrow keys", async () => {
    render(<Level />);
    const pressed = () =>
      screen.getAllByRole("button").filter((b) => b.getAttribute("aria-pressed") === "true");
    expect(pressed().map((b) => b.textContent)).toEqual(["view"]);
    screen.getByRole("button", { name: "view" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(pressed().map((b) => b.textContent)).toEqual(["use"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "use" }));
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(pressed().map((b) => b.textContent)).toEqual(["control"]);
  });

  it("Switch and Checkbox toggle from the label and from Space", async () => {
    render(
      <>
        <Switch label="Public" defaultChecked={false} />
        <Checkbox label="Passkey" defaultChecked={false} />
      </>,
    );
    const toggle = screen.getByRole("switch", { name: "Public" }) as HTMLInputElement;
    await userEvent.click(screen.getByText("Public"));
    expect(toggle.checked).toBe(true);
    const check = screen.getByRole("checkbox", { name: "Passkey" }) as HTMLInputElement;
    check.focus();
    await userEvent.keyboard(" ");
    expect(check.checked).toBe(true);
  });

  it("Field links its label and describes its error", () => {
    const { rerender } = render(<Field label="Name" defaultValue="" />);
    const input = screen.getByLabelText("Name");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    rerender(<Field label="Name" defaultValue="" error="Too long" />);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("Too long");
  });

  it("Menu opens from ⋯, moves with arrows, selects with Enter and closes on Escape", async () => {
    const onMove = vi.fn();
    render(
      <Menu
        label="Card actions"
        items={[
          { id: "open", label: "Open", onSelect: () => {} },
          { id: "off", label: "Off", disabled: true, onSelect: () => {} },
          { id: "move", label: "Move", onSelect: onMove },
        ]}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Card actions" });
    await userEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Open");
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Move");
    await userEvent.keyboard("{Enter}");
    expect(onMove).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await userEvent.click(trigger);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("Menu opens on right-click of its area", () => {
    render(
      <Menu label="Card actions" items={[{ id: "open", label: "Open", onSelect: () => {} }]}>
        <span>riffle</span>
      </Menu>,
    );
    fireEvent.contextMenu(screen.getByText("riffle"), { clientX: 20, clientY: 30 });
    expect(screen.getByRole("menu", { name: "Card actions" })).toBeTruthy();
  });

  it("Dialog opens modal, names itself by its heading and closes on Escape", () => {
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <Dialog open={open} onClose={() => setOpen(false)} heading="Clear Wires?">
          body
        </Dialog>
      );
    }
    render(<Host />);
    const dialog = screen.getByRole("dialog", { name: "Clear Wires?" }) as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    fireEvent(dialog, new Event("close"));
    expect(dialog.open).toBe(false);
  });

  it("OverlayPanel toggles Enlarge and closes on Escape and on Close", async () => {
    const onClose = vi.fn();
    render(
      <OverlayPanel heading="Logs" onClose={onClose}>
        lines
      </OverlayPanel>,
    );
    const panel = screen.getByRole("dialog", { name: "Logs" });
    const enlarge = screen.getByRole("button", { name: "Enlarge" });
    await userEvent.click(enlarge);
    expect(enlarge.getAttribute("aria-pressed")).toBe("true");
    expect(panel.classList.contains("enlarged")).toBe(true);
    fireEvent.keyDown(panel, { key: "Escape" });
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("Tooltip shows 300 ms after hover, at once on focus, from a portal", () => {
    vi.useFakeTimers();
    const { container } = render(
      <Tooltip content="Copies the address">
        <button>Copy</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button", { name: "Copy" });
    const tip = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(tip.getAttribute("role")).toBe("tooltip");
    expect(container.contains(tip)).toBe(false);
    expect(tip.hidden).toBe(true);

    fireEvent.pointerEnter(button.parentElement!);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS - 1));
    expect(tip.hidden).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(tip.hidden).toBe(false);
    fireEvent.pointerLeave(button.parentElement!);
    expect(tip.hidden).toBe(true);

    fireEvent.focus(button);
    expect(tip.hidden).toBe(false);
  });

  it("the gallery of every primitive renders no native title and no <select>", async () => {
    render(<Gallery onClose={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Card actions" }));
    expect(document.body.querySelectorAll("[title], select")).toHaveLength(0);
  });
});
