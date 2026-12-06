import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  describe("OverlayPanel resize", () => {
    const KEY = "kitshn.panel.width";
    // happy-dom has no layout: the panel measures 416px and the window is 1024px, so the widest panel is 1000px.
    const renderPanel = (props: Partial<Parameters<typeof OverlayPanel>[0]> = {}) => {
      const view = render(
        <OverlayPanel heading="Logs" onClose={() => {}} {...props}>
          lines
        </OverlayPanel>,
      );
      const panel = screen.getByRole("dialog", { name: "Logs" });
      vi.spyOn(panel, "getBoundingClientRect").mockReturnValue({ width: 416 } as DOMRect);
      return { ...view, panel, handle: screen.getByRole("separator", { name: "Resize panel" }) };
    };
    const width = (panel: HTMLElement) => panel.style.getPropertyValue("--overlay-width");
    const dragBy = (handle: HTMLElement, dx: number) => {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 500 + dx });
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 500 + dx });
    };

    beforeEach(() => localStorage.clear());

    it("widens on a drag to the left, narrows on a drag to the right, and clamps", () => {
      const { panel, handle } = renderPanel();
      expect(width(panel)).toBe("");
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
      expect(panel.dataset["resizing"]).toBe("true");
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
      expect(width(panel)).toBe("516px");
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 400 });
      expect(panel.dataset["resizing"]).toBeUndefined();
      expect(localStorage.getItem(KEY)).toBe("516");

      dragBy(handle, 50);
      expect(width(panel)).toBe("366px");
      dragBy(handle, 400);
      expect(width(panel)).toBe("320px");
      dragBy(handle, -2000);
      expect(width(panel)).toBe("1000px");
      expect(handle.getAttribute("aria-valuenow")).toBe("1000");
      expect(handle.getAttribute("aria-valuemin")).toBe("320");
      expect(handle.getAttribute("aria-valuemax")).toBe("1000");
    });

    it("ignores a drag with another button than the primary one", () => {
      const { panel, handle } = renderPanel();
      fireEvent.pointerDown(handle, { button: 2, pointerId: 1, clientX: 500 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
      expect(width(panel)).toBe("");
      expect(panel.dataset["resizing"]).toBeUndefined();
    });

    it("restores the stored width on the next mount", () => {
      const first = renderPanel();
      dragBy(first.handle, -84);
      first.unmount();
      const { panel } = renderPanel();
      expect(width(panel)).toBe("500px");
    });

    it("resets to the default width on a double click and on Home", () => {
      const { panel, handle } = renderPanel({ defaultWidth: 360 });
      expect(width(panel)).toBe("360px");
      dragBy(handle, -100);
      expect(width(panel)).toBe("516px");
      fireEvent.doubleClick(handle);
      expect(width(panel)).toBe("360px");
      expect(localStorage.getItem(KEY)).toBeNull();

      fireEvent.keyDown(handle, { key: "ArrowLeft" });
      expect(localStorage.getItem(KEY)).toBe("384");
      fireEvent.keyDown(handle, { key: "Home" });
      expect(width(panel)).toBe("360px");
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it("resizes with the arrow keys, in bigger steps with Shift", () => {
      const { panel, handle } = renderPanel({ storageKey: "test.width" });
      fireEvent.keyDown(handle, { key: "ArrowLeft" });
      expect(width(panel)).toBe("440px");
      fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
      expect(width(panel)).toBe("520px");
      fireEvent.keyDown(handle, { key: "ArrowRight" });
      expect(width(panel)).toBe("496px");
      fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
      expect(width(panel)).toBe("416px");
      expect(localStorage.getItem("test.width")).toBe("416");
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it("hides the handle while enlarged", async () => {
      renderPanel();
      await userEvent.click(screen.getByRole("button", { name: "Enlarge" }));
      expect(screen.queryByRole("separator")).toBeNull();
    });

    it("renders headerActions before Enlarge and adds className", () => {
      const { panel } = renderPanel({ className: "wide", headerActions: <Button size="sm">Pin</Button> });
      expect(panel.classList.contains("overlay")).toBe(true);
      expect(panel.classList.contains("wide")).toBe(true);
      const names = screen.getAllByRole("button").map((button) => button.textContent);
      expect(names).toEqual(["Pin", "Enlarge", "✕"]);
    });
  });

  it("Tooltip shows 300 ms after hover, at once on focus, from a portal", () => {
    vi.useFakeTimers();
    const { container } = render(
      <Tooltip content="Copies the address">
        <button>Copy</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button", { name: "Copy" });
    const tip = () => document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(tip().getAttribute("role")).toBe("tooltip");
    expect(tip().hidden).toBe(true);

    fireEvent.pointerEnter(button.parentElement!);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS - 1));
    expect(tip().hidden).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(tip().hidden).toBe(false);
    expect(container.contains(tip())).toBe(false);
    fireEvent.pointerLeave(button.parentElement!);
    expect(tip().hidden).toBe(true);

    fireEvent.focus(button);
    expect(tip().hidden).toBe(false);
    expect(container.contains(tip())).toBe(false);
  });
});
