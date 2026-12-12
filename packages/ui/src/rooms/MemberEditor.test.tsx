import { buildGraph, type GraphInput, type MemberId, type OpName, type OpResult } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoGraph } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { MemberEditor, type MemberEditorProps } from "./MemberEditor.tsx";

const NOW = Date.UTC(2026, 11, 1, 12);
const M = (id: string) => id as MemberId;

describe("MemberEditor of an account", () => {
  it("lists only leaves as sign-ins, keeps a leaf of another account out, and saves leafIds", async () => {
    const demo = demoGraph(NOW);
    const input: GraphInput = {
      ...demo,
      members: [
        ...demo.members,
        { kind: "identity", id: M("sam-account"), name: "Sam", leafIds: [M("sam")] },
      ],
    };
    const graph = buildGraph(input);
    const member = graph.members.get(M("dana-account"));
    if (member === undefined) throw new Error("no account");
    const runCall = vi.fn(async () => ({ ok: true, data: { changeId: "c1" } }) as OpResult<OpName>);
    render(
      <MemberEditor
        graph={graph}
        snapshot={{
          graph: input,
          pauseMode: "off",
          viewer: M("you"),
          admin: true,
          layout: EMPTY_LAYOUT,
          recipeNeeds: {},
          cardHealth: {},
          cardAlerts: {},
          siteReleases: {},
        }}
        member={member}
        runCall={runCall as unknown as MemberEditorProps["runCall"]}
        devices={{ invite: vi.fn(), revoke: vi.fn() }}
        onNotice={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const picks = within(screen.getByRole("group", { name: "Sign-ins of this account" }));
    expect((picks.getByRole("checkbox", { name: "dana" }) as HTMLInputElement).checked).toBe(true);
    expect((picks.getByRole("checkbox", { name: "sam · in Sam" }) as HTMLInputElement).disabled).toBe(true);
    expect(picks.queryByRole("checkbox", { name: /family|Everyone/ })).toBeNull();
    await userEvent.click(picks.getByRole("checkbox", { name: "dana" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(runCall).toHaveBeenCalledWith({
      name: "member.set",
      input: { memberId: "dana-account", name: "Dana", kind: "identity", leafIds: ["dana-phone"] },
    });
  });
});
