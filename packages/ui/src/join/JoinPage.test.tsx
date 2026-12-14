import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DEMO_INVITE_CODE, JoinPage, inviteCode } from "./JoinPage.tsx";

const CODE = "0123456789abcdef0123456789abcdef";

describe("the device invite page", () => {
  it("shows the link, the code and a QR code from the fragment", () => {
    render(<JoinPage origin="https://kit.example.com" hash={`#code=${CODE}`} />);
    expect(screen.getByLabelText("Invite link").textContent).toBe(
      `https://kit.example.com/join/device#code=${CODE}`,
    );
    expect(screen.getByLabelText("Invite code").textContent).toBe(CODE);
    expect(screen.getByRole("img", { name: "QR code of the invite link" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy the invite link" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy the invite code" })).toBeTruthy();
  });

  it("asks for a new invite when the fragment has no valid code", () => {
    render(<JoinPage origin="https://kit.example.com" hash="" />);
    expect(screen.getByRole("alert").textContent).toContain("no invite code");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("shows a sample invite in ?demo=1 when the fragment has no code", () => {
    render(<JoinPage origin="https://kit.example.com" hash="" demo />);
    expect(screen.getByLabelText("Invite code").textContent).toBe(DEMO_INVITE_CODE);
    expect(screen.getByText("Demo")).toBeTruthy();
    expect(inviteCode(`#code=${DEMO_INVITE_CODE}`)).toBe(DEMO_INVITE_CODE);
  });

  it("takes only the 32 hex digits of the Worker's code shape", () => {
    expect(inviteCode(`#code=${CODE.toUpperCase()}`)).toBe(CODE);
    expect(inviteCode(`code=${CODE}&client=x`)).toBe(CODE);
    expect(inviteCode("#code=abc")).toBeNull();
    expect(inviteCode(`#code=${CODE.slice(1)}z`)).toBeNull();
  });
});
