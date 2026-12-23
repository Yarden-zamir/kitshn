import type { AskId, CardId, RoomId } from "@kitshn/core/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DropDialog } from "./DropDialog.tsx";
import { deployActiveSite, deployLocalhost, deployRepo, DropPaused, DropFailed } from "./deploy.ts";
import { demoDropOps, DEMO_DROP } from "./pipeline.ts";
import { PluginOpRefused } from "../../lib/plugin-op.ts";
import type { DropOps } from "./types.ts";

const cardId = "test-card" as CardId;
const askId = "test-ask" as AskId;
const hostname = "app.example.com";
const input = { roomId: "team" as RoomId, machineId: "Laptop" as CardId, title: "Dev", hostname, port: 5173 };
const repo = "ann/site";
const ask = { ok: false, askId } as const;
const refused = { ok: false, error: { code: "refused", message: "No access" } } as const;
const ok = (data: unknown) => ({ ok: true, data }) as const;
const approval = (op: string) => ({
  askId,
  op,
  state: "approved",
  job: null,
  used: false,
  answer: { duration: "once" },
  expiresAt: Date.now() + 60000,
  nextAction: { kind: "retryExact" },
});

function fixture() {
  const calls: string[] = [];
  const kernel = vi.fn(async (name: string): Promise<unknown> => {
    calls.push(name);
    return ok({ cardId });
  });
  const plugin = vi.fn<DropOps["plugin"]>(async (name) => {
    calls.push(name);
    return ok(name === "github.resolve_repo" ? { repoId: "42" } : {});
  });
  const ops: DropOps = { kernel: kernel as unknown as DropOps["kernel"], plugin, deployBundle: vi.fn() };
  return { ops, kernel, plugin, calls };
}

describe("permanent map drops", () => {
  it("keeps the Active Site through review and a lost release reply", async () => {
    const { ops, kernel, plugin } = fixture();
    kernel.mockResolvedValueOnce(ok({ cardId })).mockResolvedValueOnce(ok(approval("site.configure")));
    plugin
      .mockResolvedValueOnce(ask)
      .mockResolvedValueOnce(ok({}))
      .mockRejectedValueOnce(new Error("offline"));
    const page = { path: "index.html", type: "text/html", data: new Blob(["lunch"]) };
    const pending = await deployActiveSite([page], input, ops).catch((error: unknown) => error);
    if (!(pending instanceof DropPaused)) throw new Error("Missing configuration Ask");
    expect(pending.leftCardIds).toEqual([cardId]);
    expect(plugin).toHaveBeenCalledTimes(1);
    await expect(pending.check()).rejects.toMatchObject({ leftCardIds: [cardId] });
    expect(plugin.mock.calls[0]).toEqual(plugin.mock.calls[1]);
    expect(plugin.mock.calls[2]?.[0]).toBe("release.deploy");
    expect(kernel.mock.calls.map(([name]) => name)).toEqual(["card.create", "ask.read"]);
  });
  it("leaves failed lookups and demo drops retryable without claiming an uncertain write", async () => {
    const { ops, kernel, plugin } = fixture();
    plugin
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ok: false, error: { code: "internal", message: "try again" } });
    for (let i = 0; i < 2; i++)
      await expect(deployRepo(repo, input, ops)).rejects.toBeInstanceOf(PluginOpRefused);
    expect(kernel).not.toHaveBeenCalled();
    for (const run of [
      () => deployRepo(repo, input, demoDropOps),
      () => deployLocalhost(input, demoDropOps),
    ]) {
      const result = await run().catch((err: unknown) => err);
      expect(result).toBeInstanceOf(PluginOpRefused);
      expect(result).toMatchObject({ message: DEMO_DROP });
    }
  });
  it.each([true, false])(
    "keeps the review link and resumes only an unused approval (used %s)",
    async (used) => {
      const { ops, kernel, plugin } = fixture();
      kernel
        .mockResolvedValueOnce(ok({ cardId }))
        .mockResolvedValueOnce(ok({ askId, op: "localhost.share", state: "pending" }))
        .mockResolvedValueOnce(ok({ ...approval("localhost.share"), used }));
      plugin.mockResolvedValueOnce(ask).mockResolvedValueOnce(ok({ online: false }));
      const onDone = vi.fn();
      const user = userEvent.setup();
      render(
        <DropDialog
          roomId={input.roomId}
          candidates={[
            {
              plugin: "localhost",
              id: "localhost:share",
              cardLook: "local-port",
              label: "Share",
              description: "Share local server",
              priority: 100,
              needsInput: ["hostname"],
              defaultHostname: hostname,
              defaultPort: 5173,
              defaultTitle: input.title,
              machines: [{ id: input.machineId, name: "Laptop", online: true, plugins: null, accepts: [] }],
              run: deployLocalhost,
            },
          ]}
          ops={ops}
          onDone={onDone}
          onClose={vi.fn()}
        />,
      );
      const address = screen.getByLabelText("Address");
      await user.clear(address);
      await user.type(address, "bad.example.a1");
      await user.click(screen.getByRole("button", { name: "Deploy Share" }));
      expect(kernel).not.toHaveBeenCalled();
      expect(screen.getByText(/Use a lower-case name/)).toBeTruthy();
      await user.clear(address);
      await user.type(address, hostname);
      await user.click(screen.getByRole("button", { name: "Deploy Share" }));
      expect(screen.getByRole("status").textContent).toContain(cardId);
      expect(screen.getByRole("link").getAttribute("href")).toBe("/ask/test-ask");
      expect((screen.getByLabelText("Address") as HTMLInputElement).disabled).toBe(true);
      const check = screen.getByRole("button", { name: "Check approval" });
      await user.click(check);
      expect(plugin).toHaveBeenCalledTimes(1);
      await user.click(check);
      if (used) {
        expect(screen.getByRole("alert").textContent).not.toContain("Keep this dialog open");
        expect(screen.getByRole("link").getAttribute("href")).toBe("/ask/test-ask");
        expect(screen.queryByRole("button", { name: "Check approval" })).toBeNull();
        expect(plugin).toHaveBeenCalledTimes(1);
        return;
      }
      expect(kernel.mock.calls.map(([name]) => name)).toEqual(["card.create", "ask.read", "ask.read"]);
      expect(kernel).toHaveBeenNthCalledWith(1, "card.create", {
        name: "Dev",
        roomId: "team",
        placeId: "Laptop",
        capabilities: { workload: { driver: "local-port", hostname } },
      });
      const expected = ["localhost.share", { cardId, hostname, port: 5173 }, null];
      expect(plugin.mock.calls).toEqual([expected, expected]);
      expect(onDone.mock.calls[0]?.[0]).toEqual({
        cardIds: [cardId],
        notice: expect.stringMatching(/offline.*5173.*stays/),
      });
    },
  );
  it("resolves before creating, then links the created card", async () => {
    const { ops, calls, plugin } = fixture();
    await deployRepo(repo, input, ops);
    expect(calls).toEqual(["github.resolve_repo", "card.create", "github.link_repo"]);
    expect(plugin.mock.calls).toEqual([
      ["github.resolve_repo", { repo }, null],
      ["github.link_repo", { cardId, repo, expectedRepoId: "42" }, null],
    ]);
  });
  it("does not create a card on lookup refusal", async () => {
    const { ops, plugin, kernel } = fixture();
    plugin.mockResolvedValueOnce(refused);
    await expect(deployRepo(repo, input, ops)).rejects.toThrow("No access");
    expect(kernel).not.toHaveBeenCalled();
  });
  for (const op of ["localhost.share", "github.link_repo"]) {
    const run = (ops: DropOps) =>
      op === "localhost.share" ? deployLocalhost(input, ops) : deployRepo(repo, input, ops);
    const setup = () => {
      const f = fixture();
      if (op === "github.link_repo") f.plugin.mockResolvedValueOnce(ok({ repoId: "42" }));
      return f;
    };
    it(`${op} retries only the approved step once`, async () => {
      const { ops, kernel, plugin } = setup();
      plugin.mockResolvedValueOnce(ask);
      const pending = await run(ops).catch((e: unknown) => e);
      if (!(pending instanceof DropPaused)) throw new Error("Missing Ask");
      expect(pending.leftCardIds).toEqual([cardId]);
      kernel.mockResolvedValueOnce(ok(approval(op)));
      await expect(pending.check()).resolves.toMatchObject({ cardIds: [cardId] });
      await expect(pending.check()).rejects.toThrow("already checked");
      expect(kernel.mock.calls.map(([name]) => name)).toEqual(["card.create", "ask.read"]);
      expect(plugin.mock.calls.at(-1)).toEqual(plugin.mock.calls.at(-2));
      expect(plugin).toHaveBeenCalledTimes(op === "localhost.share" ? 2 : 3);
    });
    it(`${op} compensates denial`, async () => {
      const { ops, kernel, plugin } = setup();
      plugin.mockResolvedValueOnce(ask);
      const pending = await run(ops).catch((e: unknown) => e);
      if (!(pending instanceof DropPaused)) throw new Error("Missing Ask");
      kernel.mockResolvedValueOnce(ok({ ...approval(op), state: "denied", nextAction: { kind: "stop" } }));
      await expect(pending.check()).rejects.toThrow("denied");
      expect(kernel.mock.calls.map(([name]) => name)).toEqual(["card.create", "ask.read", "card.delete"]);
      expect(plugin).toHaveBeenCalledTimes(op === "localhost.share" ? 1 : 2);
    });
    it(`${op} identifies a refused rollback`, async () => {
      const { ops, kernel, plugin } = setup();
      plugin.mockResolvedValueOnce(refused);
      kernel.mockResolvedValueOnce(ok({ cardId })).mockResolvedValueOnce(refused);
      await expect(run(ops)).rejects.toMatchObject({
        leftCardIds: [cardId],
        message: expect.stringContaining(cardId),
      });
      expect(kernel).toHaveBeenLastCalledWith("card.delete", { cardId });
    });
    it(`${op} retains evidence after a lost reply`, async () => {
      const { ops, kernel, plugin } = setup();
      plugin.mockRejectedValueOnce(new Error("Lost reply"));
      await expect(run(ops)).rejects.toMatchObject({
        leftCardIds: [cardId],
        message: expect.stringMatching(/unconfirmed.*test-card.*Lost reply/),
      });
      expect(kernel).toHaveBeenCalledTimes(1);
      expect(plugin).toHaveBeenCalledTimes(op === "localhost.share" ? 1 : 2);
    });
  }
  it("blocks a new deploy when creation is unconfirmed", async () => {
    const { ops, kernel, plugin } = fixture();
    kernel.mockRejectedValueOnce(new Error("lost"));
    await expect(deployLocalhost(input, ops)).rejects.toBeInstanceOf(DropFailed);
    expect(kernel).toHaveBeenCalledTimes(1);
    expect(plugin).not.toHaveBeenCalled();
  });
});

it("continues from a card.create Ask without repeating repository lookup", async () => {
  const { ops, kernel, plugin } = fixture();
  kernel
    .mockResolvedValueOnce(ask)
    .mockResolvedValueOnce(ok(approval("card.create")))
    .mockResolvedValueOnce(ok({ cardId }));
  const pending = await deployRepo(repo, input, ops).catch((e: unknown) => e);
  if (!(pending instanceof DropPaused)) throw new Error("Missing Ask");
  expect(pending.leftCardIds).toEqual([]);
  await expect(pending.check()).resolves.toEqual({ cardIds: [cardId] });
  expect(kernel.mock.calls.map(([name]) => name)).toEqual(["card.create", "ask.read", "card.create"]);
  expect(kernel.mock.calls[0]).toEqual(kernel.mock.calls[2]);
  expect(plugin.mock.calls).toEqual([
    ["github.resolve_repo", { repo }, null],
    ["github.link_repo", { cardId, repo, expectedRepoId: "42" }, null],
  ]);
});

it("keeps the Ask through an interrupted read and a consumed approval", async () => {
  const { ops, kernel, plugin } = fixture();
  kernel
    .mockResolvedValueOnce(ok({ cardId }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(ok({ ...approval("localhost.share"), used: true }));
  plugin.mockResolvedValueOnce(ask);
  let pending: unknown = await deployLocalhost(input, ops).catch((e: unknown) => e);
  for (let i = 0; i < 2; i++) {
    if (!(pending instanceof DropPaused)) throw new Error("Missing Ask");
    pending = await pending.check().catch((e: unknown) => e);
    expect(pending).toMatchObject({ askId, leftCardIds: [cardId] });
  }
  expect(plugin).toHaveBeenCalledTimes(1);
  expect(kernel.mock.calls.map(([name]) => name)).toEqual(["card.create", "ask.read", "ask.read"]);
});
