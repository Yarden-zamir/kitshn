import { act, fireEvent, render, screen, within } from "@testing-library/react";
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

  it("Escape in a Dialog over an OverlayPanel closes the Dialog only, and focus goes back to its trigger", async () => {
    const onPanelClose = vi.fn();
    function Host() {
      const [confirming, setConfirming] = useState(false);
      return (
        <OverlayPanel heading="Card" onClose={onPanelClose}>
          <button type="button" onClick={() => setConfirming(true)}>
            Delete…
          </button>
          {confirming && (
            <Dialog open onClose={() => setConfirming(false)} heading="Delete card?">
              <button type="button">Delete</button>
            </Dialog>
          )}
        </OverlayPanel>
      );
    }
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "Delete…" });
    trigger.focus();
    await userEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Delete card?" });
    fireEvent.keyDown(within(dialog).getByRole("button", { name: "Delete" }), { key: "Escape" });
    fireEvent(dialog, new Event("close"));
    expect(screen.queryByRole("dialog", { name: "Delete card?" })).toBeNull();
    expect(onPanelClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  describe("OverlayPanel resize", () => {
    const KEY = "kitshn.panel.width";
    const DEFAULT_RENDERED = 429;
    // happy-dom has no layout: mimic `.overlay:not(.enlarged)` (`min(var(--overlay-width, 26rem), calc(100% - 24px))`).
    const renderPanel = (viewport = 1024) => {
      Object.defineProperty(window, "innerWidth", { value: viewport, configurable: true, writable: true });
      const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.getAttribute("role") !== "dialog") return { width: 0 } as DOMRect;
        const raw = Number.parseFloat(this.style.getPropertyValue("--overlay-width"));
        const target = Number.isFinite(raw) ? raw : DEFAULT_RENDERED;
        return { width: Math.min(target, window.innerWidth - 24) } as DOMRect;
      });
      const view = render(
        <OverlayPanel heading="Logs" onClose={() => {}}>
          lines
        </OverlayPanel>,
      );
      const panel = screen.getByRole("dialog", { name: "Logs" });
      return {
        ...view,
        panel,
        handle: screen.getByRole("separator", { name: "Resize panel" }),
        restore: () => rectSpy.mockRestore(),
      };
    };
    const width = (panel: HTMLElement) => panel.style.getPropertyValue("--overlay-width");
    const dragBy = (handle: HTMLElement, dx: number) => {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 500 + dx });
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 500 + dx });
    };

    beforeEach(() => localStorage.clear());

    it("measures the rendered default width and clamps drag to min/max", () => {
      const { panel, handle, restore } = renderPanel();
      try {
        expect(width(panel)).toBe("");
        expect(handle.getAttribute("aria-valuenow")).toBe("429");
        expect(handle.getAttribute("aria-valuemin")).toBe("320");
        expect(handle.getAttribute("aria-valuemax")).toBe("1000");

        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
        expect(panel.dataset["resizing"]).toBe("true");
        fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
        expect(width(panel)).toBe("529px");
        fireEvent.pointerUp(handle, { pointerId: 1, clientX: 400 });
        expect(panel.dataset["resizing"]).toBeUndefined();
        expect(localStorage.getItem(KEY)).toBe("529");

        dragBy(handle, 50);
        expect(width(panel)).toBe("479px");
        dragBy(handle, 400);
        expect(width(panel)).toBe("320px");
        dragBy(handle, -2000);
        expect(width(panel)).toBe("1000px");
        expect(handle.getAttribute("aria-valuenow")).toBe("1000");
      } finally {
        restore();
      }
    });

    it("does not commit on a plain click and reverts on pointercancel", () => {
      const { panel, handle, restore } = renderPanel();
      try {
        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
        fireEvent.pointerUp(handle, { pointerId: 1, clientX: 500 });
        expect(width(panel)).toBe("");
        expect(localStorage.getItem(KEY)).toBeNull();

        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
        fireEvent.pointerMove(handle, { pointerId: 1, clientX: 440 });
        expect(width(panel)).toBe("489px");
        fireEvent.pointerCancel(handle, { pointerId: 1, clientX: 440 });
        expect(panel.dataset["resizing"]).toBeUndefined();
        expect(width(panel)).toBe("");
        expect(localStorage.getItem(KEY)).toBeNull();
      } finally {
        restore();
      }
    });

    it("ignores non-primary pointer buttons and bad stored values", () => {
      for (const bad of ["abc", "-50", "0", "", "NaN", "Infinity"]) {
        localStorage.setItem(KEY, bad);
        const { panel, handle, unmount, restore } = renderPanel();
        try {
          expect(width(panel)).toBe("");
          fireEvent.pointerDown(handle, { button: 2, pointerId: 1, clientX: 500 });
          fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
          expect(width(panel)).toBe("");
          expect(panel.dataset["resizing"]).toBeUndefined();
        } finally {
          unmount();
          restore();
        }
      }
    });

    it("clamps ARIA and narrows on the first ArrowRight when stored width exceeds viewport", () => {
      localStorage.setItem(KEY, "900.4");
      const { panel, handle, restore } = renderPanel(800);
      try {
        expect(width(panel)).toBe("900px");
        expect(handle.getAttribute("aria-valuemax")).toBe("776");
        expect(handle.getAttribute("aria-valuenow")).toBe("776");

        // A plain click does not overwrite the stored 900 preference with the clamped 776.
        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
        fireEvent.pointerUp(handle, { pointerId: 1, clientX: 500 });
        expect(localStorage.getItem(KEY)).toBe("900.4");

        // First ArrowRight narrows immediately from the rendered 776px.
        fireEvent.keyDown(handle, { key: "ArrowRight" });
        expect(width(panel)).toBe("752px");
        expect(localStorage.getItem(KEY)).toBe("752");
      } finally {
        restore();
      }
    });

    it("restores the stored width on remount and resets on double click or Home", () => {
      const first = renderPanel();
      try {
        dragBy(first.handle, -71);
        expect(width(first.panel)).toBe("500px");
      } finally {
        first.unmount();
        first.restore();
      }

      const second = renderPanel();
      try {
        expect(width(second.panel)).toBe("500px");
        fireEvent.doubleClick(second.handle);
        expect(width(second.panel)).toBe("");
        expect(localStorage.getItem(KEY)).toBeNull();

        fireEvent.keyDown(second.handle, { key: "ArrowLeft" });
        expect(width(second.panel)).toBe("453px");
        fireEvent.keyDown(second.handle, { key: "ArrowLeft", shiftKey: true });
        expect(width(second.panel)).toBe("533px");
        fireEvent.keyDown(second.handle, { key: "ArrowRight", shiftKey: true });
        expect(width(second.panel)).toBe("453px");
        fireEvent.keyDown(second.handle, { key: "Home" });
        expect(width(second.panel)).toBe("");
        expect(localStorage.getItem(KEY)).toBeNull();
      } finally {
        second.restore();
      }
    });

    it("hides the handle while enlarged and places it after header controls in Tab order", async () => {
      const { panel, handle, restore } = renderPanel();
      try {
        const focusables = [...panel.querySelectorAll("button, [role='separator']")];
        expect(focusables.at(-1)).toBe(handle);
        await userEvent.click(screen.getByRole("button", { name: "Enlarge" }));
        expect(screen.queryByRole("separator")).toBeNull();
      } finally {
        restore();
      }
    });
  });

  it("Tooltip of a dialog shows in it, because a modal lies above the rest of the page", () => {
    render(
      <Dialog open onClose={() => {}} heading="Here">
        <Tooltip content="Copies the address">
          <button>Copy</button>
        </Tooltip>
      </Dialog>,
    );
    fireEvent.focus(screen.getByRole("button", { name: "Copy" }));
    expect(screen.getByRole("dialog").contains(screen.getByText("Copies the address"))).toBe(true);
  });

  it("Tooltip shows 300 ms after hover, at once on focus, from a portal", async () => {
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
    await act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS - 1));
    expect(tip().hidden).toBe(true);
    await act(() => vi.advanceTimersByTime(1));
    expect(tip().hidden).toBe(false);
    expect(container.contains(tip())).toBe(false);
    fireEvent.pointerLeave(button.parentElement!);
    expect(tip().hidden).toBe(true);

    fireEvent.focus(button);
    expect(tip().hidden).toBe(false);
    expect(container.contains(tip())).toBe(false);
  });
});
